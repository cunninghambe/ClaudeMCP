import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, createWriteStream } from 'node:fs';
import { resolve, dirname } from 'node:path';
import type { Config } from './types.js';
import type { JobStore } from './jobs.js';
import { log } from './log.js';

export type RunJobParams = {
  jobId: string;
  projectPath: string;
  prompt: string;
  sessionId: string | null;
  allowedTools: string[];
  timeoutMs: number;
  /** Pinned model for this job; omitted/null = claude CLI default. */
  model?: string | null;
  /** Effort level for this job; omitted/null = claude CLI default. */
  effort?: string | null;
  depth: number;
  config: Config;
  store: JobStore;
  logDir: string;
  onComplete: (projectName: string) => void;
  projectName: string;
};

// Server-maximum allowed tool list — callers cannot exceed this.
// Spoonworks MCP tools are listed by explicit name (read-only tools ONLY —
// the spoonworks MCP also exposes write tools which must stay excluded, so
// never replace these with a mcp__spoonworks__* wildcard).
const SERVER_MAX_TOOLS = [
  'Bash',
  'Edit',
  'Write',
  'Read',
  'Grep',
  'Glob',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'TodoWrite',
  'Agent',
  'mcp__paperclip__*',
  'mcp__spoonworks__accounting_balance_sheet',
  'mcp__spoonworks__accounting_cash_flow',
  'mcp__spoonworks__accounting_chart_of_accounts',
  'mcp__spoonworks__accounting_ledger',
  'mcp__spoonworks__accounting_profit_loss',
  'mcp__spoonworks__accounting_sales_tax',
  'mcp__spoonworks__orders_get',
  'mcp__spoonworks__orders_list',
  'mcp__spoonworks__products_get',
  'mcp__spoonworks__products_list',
  'mcp__spoonworks__ingredients_get',
  'mcp__spoonworks__ingredients_list',
  'mcp__spoonworks__inventory_low_stock',
  'mcp__spoonworks__inventory_oversell_alerts',
  'mcp__spoonworks__promo_codes_get',
  'mcp__spoonworks__promo_codes_list',
  'mcp__spoonworks__promo_codes_stats',
  'mcp__spoonworks__batches_list',
  'mcp__spoonworks__contacts_list',
  'mcp__spoonworks__recipes_get',
  'mcp__spoonworks__settings_get',
  'mcp__spoonworks__tax_deadlines_list',
  'mcp__spoonworks__tax_deadlines_upcoming',
];

export const DEFAULT_RUN_TOOLS = [
  'Bash',
  'Edit',
  'Write',
  'Read',
  'Grep',
  'Glob',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'TodoWrite',
  'mcp__paperclip__*',
];

export const DEFAULT_BUILD_TOOLS = [...DEFAULT_RUN_TOOLS, 'Agent'];

export type ToolIntersection =
  | { ok: true; tools: string[] }
  | { ok: false; rejected: string[] };

/**
 * Intersect a caller's requested tool list with SERVER_MAX_TOOLS.
 *
 * - No tools requested → the provided defaults (ok).
 * - Requested tools → only the subset the server max permits (ok). A requested
 *   wildcard (e.g. `mcp__spoonworks__*`) is expanded to the explicit server max
 *   entries it covers — the raw wildcard is never passed through, so tools
 *   outside the max set (e.g. spoonworks write tools) cannot be smuggled in.
 * - Empty intersection → fail closed ({ ok: false }); callers must fail the
 *   job. NEVER substitute defaults for an explicit request the server rejects.
 */
export function intersectTools(requested: string[], defaultTools: string[]): ToolIntersection {
  if (requested.length === 0) return { ok: true, tools: [...defaultTools] };

  const allowed = new Set<string>();
  for (const t of requested) {
    for (const m of SERVER_MAX_TOOLS) {
      if (m === t) {
        allowed.add(t);
      } else if (m.endsWith('*') && t.startsWith(m.slice(0, -1))) {
        // Requested tool is narrower than a server max wildcard → grant it
        allowed.add(t);
      } else if (t.endsWith('*') && m.startsWith(t.slice(0, -1))) {
        // Requested wildcard covers this server max entry → grant only the
        // narrower server max entry, never the requested wildcard itself
        allowed.add(m);
      }
    }
  }

  if (allowed.size === 0) return { ok: false, rejected: [...requested] };
  return { ok: true, tools: [...allowed] };
}

export type BuildClaudeArgsParams = {
  sessionId: string | null;
  allowedTools: string[];
  model?: string | null;
  effort?: string | null;
};

/** Build the argv for a `claude -p` invocation (pure; prompt goes via stdin). */
export function buildClaudeArgs(params: BuildClaudeArgsParams): string[] {
  const args: string[] = [
    '-p',
    '--output-format=json',
    '--fallback-model', 'claude-sonnet-5',
    '--permission-mode', 'default',
    '--allowed-tools', params.allowedTools.join(' '),
  ];

  if (params.model) args.push('--model', params.model);
  if (params.effort) args.push('--effort', params.effort);

  if (params.sessionId) {
    args.push('--resume', params.sessionId);
  } else {
    args.push('--session-id', randomUUID());
  }
  return args;
}

export function runJob(params: RunJobParams): void {
  const {
    jobId, projectPath, prompt, sessionId, allowedTools, timeoutMs,
    model, effort, depth, config, store, logDir, onComplete, projectName,
  } = params;

  const args = buildClaudeArgs({ sessionId, allowedTools, model, effort });
  // Prompt is piped via stdin instead of passed as a positional arg.
  // Avoids cmd.exe quoting hazards on Windows (where `shell: true` is required
  // to invoke the npm `claude.cmd` shim) and is harmless on POSIX.

  const childEnv = {
    ...process.env,
    CLAUDE_CODE_OAUTH_TOKEN: config.oauthToken,
    CLAUDE_MCP_DEPTH: String(depth + 1),
  };

  log.info({ jobId, depth: depth + 1 }, 'spawning claude');

  const child = spawn(config.claudeBin, args, {
    cwd: projectPath,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });

  child.stdin.write(prompt);
  child.stdin.end();

  store.markRunning(jobId, child.pid ?? 0);

  // Set up log file for full output
  mkdirSync(resolve(logDir), { recursive: true });
  const logPath = resolve(logDir, `${jobId}.log`);
  const logStream = createWriteStream(logPath, { flags: 'a' });

  let stdout = '';
  let stderr = '';
  let settled = false;
  let timedOut = false;

  child.stdout.on('data', (chunk: Buffer) => {
    const s = chunk.toString('utf8');
    stdout += s;
    logStream.write(s);
  });

  child.stderr.on('data', (chunk: Buffer) => {
    const s = chunk.toString('utf8');
    stderr += s;
    logStream.write(s);
  });

  const softKill = setTimeout(() => {
    timedOut = true;
    log.warn({ jobId }, 'timeout: sending SIGTERM');
    child.kill('SIGTERM');
  }, timeoutMs);

  const hardKill = setTimeout(() => {
    if (!settled) {
      log.warn({ jobId }, 'timeout: sending SIGKILL');
      child.kill('SIGKILL');
    }
  }, timeoutMs + 5000);

  function settle(exitCode: number | null): void {
    if (settled) return;
    settled = true;
    clearTimeout(softKill);
    clearTimeout(hardKill);
    logStream.end();

    if (timedOut) {
      store.markFailed(jobId, 'timeout', exitCode);
      log.warn({ jobId, exitCode }, 'job timed out');
    } else if (exitCode === 0) {
      const parsed = parseClaudeOutput(stdout);
      store.markDone(jobId, parsed.result, parsed.sessionId);
      log.info({ jobId }, 'job done');
    } else {
      const detail = (stderr || stdout).slice(0, 500);
      store.markFailed(jobId, detail || `exit code ${exitCode}`, exitCode);
      log.warn({ jobId, exitCode }, 'job failed');
    }

    onComplete(projectName);
  }

  child.on('close', (code) => settle(code));
  child.on('error', (err) => {
    stderr += '\n' + err.message;
    settle(null);
  });
}

type ParsedOutput = { result: string; sessionId: string | null };

function parseClaudeOutput(raw: string): ParsedOutput {
  try {
    const data = JSON.parse(raw) as unknown;
    if (
      data !== null &&
      typeof data === 'object' &&
      'result' in data &&
      typeof (data as { result: unknown }).result === 'string'
    ) {
      const d = data as { result: string; session_id?: unknown };
      return {
        result: d.result,
        sessionId: typeof d.session_id === 'string' ? d.session_id : null,
      };
    }
  } catch {
    // non-JSON; return raw
  }
  return { result: raw, sessionId: null };
}
