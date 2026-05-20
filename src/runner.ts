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
  depth: number;
  config: Config;
  store: JobStore;
  logDir: string;
  onComplete: (projectName: string) => void;
  projectName: string;
};

// Server-maximum allowed tool list — callers cannot exceed this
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
].join(' ');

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

export function intersectTools(requested: string[], defaultTools: string[]): string {
  if (requested.length === 0) return defaultTools.join(' ');
  // Caller can only request tools that are in the server max set
  const maxSet = SERVER_MAX_TOOLS.split(' ');
  const allowed = requested.filter((t) => {
    // Check exact match or wildcard match from server max
    return maxSet.some((m) => {
      if (m === t) return true;
      if (m.endsWith('*') && t.startsWith(m.slice(0, -1))) return true;
      if (t.endsWith('*') && m.startsWith(t.slice(0, -1))) return true;
      return false;
    });
  });
  return allowed.length > 0 ? allowed.join(' ') : defaultTools.join(' ');
}

export function runJob(params: RunJobParams): void {
  const {
    jobId, projectPath, prompt, sessionId, allowedTools, timeoutMs,
    depth, config, store, logDir, onComplete, projectName,
  } = params;

  const args: string[] = [
    '-p',
    '--output-format=json',
    '--permission-mode', 'default',
    '--allowed-tools', allowedTools.join(' '),
  ];

  if (sessionId) {
    args.push('--resume', sessionId);
  } else {
    args.push('--session-id', randomUUID());
  }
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
