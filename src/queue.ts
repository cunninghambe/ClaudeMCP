import type { JobStore } from './jobs.js';
import { runJob, DEFAULT_RUN_TOOLS, DEFAULT_BUILD_TOOLS } from './runner.js';
import { getProject } from './config.js';
import type { Config } from './types.js';
import { log } from './log.js';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_DIR = resolve(__dirname, '..', 'data', 'jobs');

// Default timeouts when starting a queued job (original timeout is not persisted in DB)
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

  const next = store.getNextQueued(projectName);
  if (!next) return;

  const project = getProject(next.projectName);
  if (!project) {
    log.error({ jobId: next.id, project: next.projectName }, 'queued job references unknown project; cancelling');
    store.markCancelled(next.id);
    return;
  }

  startJob({
    jobId: next.id,
    projectName: next.projectName,
    projectPath: project.path,
    prompt: next.prompt,
    sessionId: next.sessionId,
    allowedTools: next.kind === 'build' ? DEFAULT_BUILD_TOOLS : DEFAULT_RUN_TOOLS,
    timeoutMs: DEFAULT_TIMEOUT_BY_KIND[next.kind] ?? 1_800_000,
    depth: next.depth,
    config,
    store,
  });
}
