import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueue } from './queue.js';
import { JobStore } from './jobs.js';
import { DEFAULT_RUN_TOOLS } from './runner.js';
import type { Config, Job } from './types.js';

const { runJobMock } = vi.hoisted(() => ({ runJobMock: vi.fn() }));

// Mock only runJob (no real claude spawns); keep intersectTools + defaults real.
vi.mock('./runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runner.js')>();
  return { ...actual, runJob: runJobMock };
});

vi.mock('./config.js', () => ({
  getProject: () => ({ path: '/tmp/fake-project', defaultBranch: 'main' }),
  getProjects: () => ({}),
}));

const config: Config = {
  oauthToken: 'test-token',
  claudeBin: '/bin/true',
  port: 0,
  dbPath: ':memory:',
  maxDepth: 2,
  logLevel: 'silent',
};

function enqueueJob(store: JobStore, job: Job, allowedTools: string[]): void {
  enqueue({
    jobId: job.id,
    projectName: job.projectName,
    projectPath: '/tmp/fake-project',
    prompt: job.prompt,
    sessionId: null,
    allowedTools,
    timeoutMs: 1_800_000,
    depth: 0,
    config,
    store,
  });
}

// Waits between createJob calls so enqueued_at ordering (FIFO) is deterministic.
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

/**
 * Starts job1 for `project` (occupies the slot; runJob is mocked so nothing
 * spawns), then completes it via the onComplete callback the queue handed to
 * runJob — which triggers the dequeue path under test.
 */
function completeFirstJob(store: JobStore, project: string): void {
  const firstCall = runJobMock.mock.calls.find((c) => c[0].projectName === project);
  const { jobId, onComplete } = firstCall![0];
  store.markDone(jobId, 'done', null);
  onComplete(project);
}

describe('queue dequeue re-applies the persisted allowlist (fail closed)', () => {
  let store: JobStore;

  beforeEach(() => {
    store = new JobStore(':memory:');
    runJobMock.mockClear();
  });

  afterEach(() => {
    store.close();
  });

  it('dequeues a queued job with exactly its intersected explicit allowlist', async () => {
    const project = 'proj-explicit';
    const job1 = store.createJob({ kind: 'run', projectName: project, prompt: 'first', depth: 0 });
    enqueueJob(store, job1, [...DEFAULT_RUN_TOOLS]);
    await tick();

    const job2 = store.createJob({
      kind: 'run',
      projectName: project,
      prompt: 'second',
      depth: 0,
      allowedTools: ['mcp__spoonworks__accounting_chart_of_accounts'],
      timeoutMs: 1_800_000,
    });
    enqueueJob(store, job2, ['mcp__spoonworks__accounting_chart_of_accounts']);

    // Slot busy → job2 queued, runJob called once so far
    expect(runJobMock).toHaveBeenCalledTimes(1);

    completeFirstJob(store, project);

    expect(runJobMock).toHaveBeenCalledTimes(2);
    const dequeued = runJobMock.mock.calls[1][0];
    expect(dequeued.jobId).toBe(job2.id);
    expect(dequeued.allowedTools).toEqual(['mcp__spoonworks__accounting_chart_of_accounts']);
    // The fail-open symptom: defaults padded in
    expect(dequeued.allowedTools).not.toContain('Bash');
    expect(dequeued.allowedTools).not.toContain('Edit');
    expect(dequeued.allowedTools).not.toContain('Write');
  });

  it('fails a queued job at dequeue when its explicit allowlist has empty intersection — and moves on to the next job', async () => {
    const project = 'proj-empty';
    const job1 = store.createJob({ kind: 'run', projectName: project, prompt: 'first', depth: 0 });
    enqueueJob(store, job1, [...DEFAULT_RUN_TOOLS]);
    await tick();

    // Written directly to the store with a list nothing in server max permits
    // (simulates SERVER_MAX_TOOLS shrinking between enqueue and dequeue).
    const job2 = store.createJob({
      kind: 'run',
      projectName: project,
      prompt: 'second',
      depth: 0,
      allowedTools: ['TotallyFakeTool'],
    });
    await tick();
    const job3 = store.createJob({ kind: 'run', projectName: project, prompt: 'third', depth: 0 });

    completeFirstJob(store, project);

    // job2 failed closed — never spawned, no defaults substituted
    const failed = store.getJob(job2.id)!;
    expect(failed.state).toBe('failed');
    expect(failed.error).toContain('TotallyFakeTool');
    expect(runJobMock.mock.calls.map((c) => c[0].jobId)).not.toContain(job2.id);

    // Queue advanced past the failed job: job3 started with defaults
    expect(runJobMock).toHaveBeenCalledTimes(2);
    const dequeued = runJobMock.mock.calls[1][0];
    expect(dequeued.jobId).toBe(job3.id);
    expect(dequeued.allowedTools).toEqual(DEFAULT_RUN_TOOLS);
  });

  it('dequeues a queued job with omitted allowlist using DEFAULT_RUN_TOOLS as before', async () => {
    const project = 'proj-omitted';
    const job1 = store.createJob({ kind: 'run', projectName: project, prompt: 'first', depth: 0 });
    enqueueJob(store, job1, [...DEFAULT_RUN_TOOLS]);
    await tick();

    const job2 = store.createJob({ kind: 'run', projectName: project, prompt: 'second', depth: 0 });
    enqueueJob(store, job2, [...DEFAULT_RUN_TOOLS]);

    completeFirstJob(store, project);

    expect(runJobMock).toHaveBeenCalledTimes(2);
    const dequeued = runJobMock.mock.calls[1][0];
    expect(dequeued.jobId).toBe(job2.id);
    expect(dequeued.allowedTools).toEqual(DEFAULT_RUN_TOOLS);
  });

  it('preserves the requested timeoutMs across the queue', async () => {
    const project = 'proj-timeout';
    const job1 = store.createJob({ kind: 'run', projectName: project, prompt: 'first', depth: 0 });
    enqueueJob(store, job1, [...DEFAULT_RUN_TOOLS]);
    await tick();

    const job2 = store.createJob({
      kind: 'run',
      projectName: project,
      prompt: 'second',
      depth: 0,
      allowedTools: ['Bash'],
      timeoutMs: 123_456,
    });
    enqueueJob(store, job2, ['Bash']);

    completeFirstJob(store, project);

    expect(runJobMock).toHaveBeenCalledTimes(2);
    const dequeued = runJobMock.mock.calls[1][0];
    expect(dequeued.jobId).toBe(job2.id);
    expect(dequeued.timeoutMs).toBe(123_456);
  });

  it('falls back to the per-kind default timeout when a queued row has none persisted', async () => {
    const project = 'proj-timeout-default';
    const job1 = store.createJob({ kind: 'run', projectName: project, prompt: 'first', depth: 0 });
    enqueueJob(store, job1, [...DEFAULT_RUN_TOOLS]);
    await tick();

    const job2 = store.createJob({ kind: 'run', projectName: project, prompt: 'second', depth: 0 });
    enqueueJob(store, job2, [...DEFAULT_RUN_TOOLS]);

    completeFirstJob(store, project);

    expect(runJobMock.mock.calls[1][0].timeoutMs).toBe(1_800_000);
  });

  it('dequeues a queued job with its OWN persisted model and effort', async () => {
    const project = 'proj-model-effort';
    const job1 = store.createJob({ kind: 'run', projectName: project, prompt: 'first', depth: 0 });
    enqueueJob(store, job1, [...DEFAULT_RUN_TOOLS]);
    await tick();

    const job2 = store.createJob({
      kind: 'run',
      projectName: project,
      prompt: 'second',
      depth: 0,
      allowedTools: ['Bash'],
      model: 'claude-fable-5',
      effort: 'low',
    });
    enqueueJob(store, job2, ['Bash']);

    completeFirstJob(store, project);

    expect(runJobMock).toHaveBeenCalledTimes(2);
    const dequeued = runJobMock.mock.calls[1][0];
    expect(dequeued.jobId).toBe(job2.id);
    expect(dequeued.model).toBe('claude-fable-5');
    expect(dequeued.effort).toBe('low');
  });

  it('dequeues a queued job without model/effort with none set (default model)', async () => {
    const project = 'proj-model-default';
    const job1 = store.createJob({ kind: 'run', projectName: project, prompt: 'first', depth: 0 });
    enqueueJob(store, job1, [...DEFAULT_RUN_TOOLS]);
    await tick();

    const job2 = store.createJob({ kind: 'run', projectName: project, prompt: 'second', depth: 0 });
    enqueueJob(store, job2, [...DEFAULT_RUN_TOOLS]);

    completeFirstJob(store, project);

    const dequeued = runJobMock.mock.calls[1][0];
    expect(dequeued.model ?? null).toBeNull();
    expect(dequeued.effort ?? null).toBeNull();
  });
});

describe('migration safety: pre-existing DBs without the new columns', () => {
  // The schema that shipped before allowed_tools / timeout_ms existed.
  const LEGACY_SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('run', 'build')),
  project_name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  branch TEXT,
  state TEXT NOT NULL CHECK(state IN ('queued','running','done','failed','interrupted','cancelled')),
  pid INTEGER,
  exit_code INTEGER,
  output TEXT,
  error TEXT,
  session_id TEXT,
  commit_sha TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  enqueued_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
`;

  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    runJobMock.mockClear();
    dir = mkdtempSync(join(tmpdir(), 'claude-mcp-queue-test-'));
    dbPath = join(dir, 'jobs.db');
    const raw = new Database(dbPath);
    raw.exec(LEGACY_SCHEMA);
    raw
      .prepare(
        `INSERT INTO jobs (id, kind, project_name, prompt, state, depth, enqueued_at)
         VALUES ('legacy-1', 'run', 'proj-legacy', 'old prompt', 'queued', 0, ?)`
      )
      .run(new Date().toISOString());
    raw.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('migrates the legacy DB idempotently and dequeues legacy rows with defaults', async () => {
    // Opening twice proves the ALTER TABLE migration is idempotent
    const first = new JobStore(dbPath);
    first.close();
    const store = new JobStore(dbPath);

    const legacy = store.getJob('legacy-1')!;
    expect(legacy.state).toBe('queued');
    expect(legacy.allowedTools).toBeNull();
    expect(legacy.timeoutMs).toBeNull();
    expect(legacy.model).toBeNull();
    expect(legacy.effort).toBeNull();

    // Occupy the slot, then complete → legacy row dequeues with defaults
    const job1 = store.createJob({ kind: 'run', projectName: 'proj-legacy', prompt: 'first', depth: 0 });
    enqueueJob(store, job1, [...DEFAULT_RUN_TOOLS]);
    // legacy-1 was enqueued earlier, so it is next in FIFO order
    completeFirstJob(store, 'proj-legacy');

    expect(runJobMock).toHaveBeenCalledTimes(2);
    const dequeued = runJobMock.mock.calls[1][0];
    expect(dequeued.jobId).toBe('legacy-1');
    expect(dequeued.allowedTools).toEqual(DEFAULT_RUN_TOOLS);
    expect(dequeued.timeoutMs).toBe(1_800_000);
    store.close();
  });
});
