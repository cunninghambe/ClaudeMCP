import type { JobStore } from './jobs.js';
import { runJob, intersectTools, DEFAULT_RUN_TOOLS, DEFAULT_BUILD_TOOLS } from './runner.js';
import { getProject } from './config.js';
import type { Config } from './types.js';
import { log } from './log.js';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_DIR = resolve(__dirname, '..', 'data', 'jobs');

// Fallback timeouts for queued jobs that carry no persisted timeout_ms
// (rows created before the column existed).
const DEFAULT_TIMEOUT_BY_KIND: Record<string, number> = {
  run: 1_800_000,
  build: 14_400_000,
};

export type EnqueueParams = {
  jobId: string;
  projectName: string;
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
};

// Per-project active job tracking (in-memory; source of truth is DB)
const activeJobs = new Map<string, string>();

export function enqueue(params: EnqueueParams): void {
  if (activeJobs.has(params.projectName)) {
    log.debug({ jobId: params.jobId, project: params.projectName }, 'job queued (project busy)');
    return;
  }
  startJob(params);
}

function startJob(params: EnqueueParams): void {
  activeJobs.set(params.projectName, params.jobId);
  runJob({
    jobId: params.jobId,
    projectPath: params.projectPath,
    prompt: params.prompt,
    sessionId: params.sessionId,
    allowedTools: params.allowedTools,
    timeoutMs: params.timeoutMs,
    model: params.model ?? null,
    effort: params.effort ?? null,
    depth: params.depth,
    config: params.config,
    store: params.store,
    logDir: LOG_DIR,
    projectName: params.projectName,
    onComplete: (projectName) => onJobComplete(projectName, params.store, params.config),
  });
}

function onJobComplete(projectName: string, store: JobStore, config: Config): void {
  activeJobs.delete(projectName);

  // Loop so a queued job that fails allowlist validation at dequeue time does
  // not strand the jobs behind it.
  for (;;) {
    const next = store.getNextQueued(projectName);
    if (!next) return;

    const project = getProject(next.projectName);
    if (!project) {
      log.error({ jobId: next.id, project: next.projectName }, 'queued job references unknown project; cancelling');
      store.markCancelled(next.id);
      return;
    }

    // Re-apply the job's own persisted allowlist through the same fail-closed
    // intersection used at submission (defense in depth — the server max may
    // have changed while the job sat queued). A NULL/omitted allowlist gets
    // the per-kind defaults, as before. NEVER substitute defaults for an
    // explicit list the server rejects.
    const defaults = next.kind === 'build' ? DEFAULT_BUILD_TOOLS : DEFAULT_RUN_TOOLS;
    const intersection = intersectTools(next.allowedTools ?? [], defaults);
    if (!intersection.ok) {
      const error =
        `allowed_tools_rejected: none of the job's requested allowedTools are permitted by this server ` +
        `(rejected: ${intersection.rejected.join(', ')}). ` +
        `The queued job was failed at dequeue and no default tools were substituted.`;
      store.markFailed(next.id, error, null);
      log.warn({ jobId: next.id, project: next.projectName }, 'queued job failed allowlist validation at dequeue');
      continue;
    }

    startJob({
      jobId: next.id,
      projectName: next.projectName,
      projectPath: project.path,
      prompt: next.prompt,
      sessionId: next.sessionId,
      allowedTools: intersection.tools,
      timeoutMs: next.timeoutMs ?? DEFAULT_TIMEOUT_BY_KIND[next.kind] ?? 1_800_000,
      // Re-apply the job's OWN persisted model/effort; NULL (incl. legacy
      // rows from before these columns existed) = claude CLI defaults.
      model: next.model,
      effort: next.effort,
      depth: next.depth,
      config,
      store,
    });
    return;
  }
}
