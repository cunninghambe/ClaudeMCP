import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Job, JobKind, JobState } from './types.js';
import { log } from './log.js';

export type CreateJobParams = {
  kind: JobKind;
  projectName: string;
  prompt: string;
  branch?: string | null;
  sessionId?: string | null;
  /** Raw caller-requested allowlist. Omitted/empty → stored as NULL (defaults at dequeue). */
  allowedTools?: string[] | null;
  /** Requested timeout in ms. Omitted → stored as NULL (per-kind default at dequeue). */
  timeoutMs?: number | null;
  /** Requested model. Omitted → stored as NULL (claude CLI default). */
  model?: string | null;
  /** Requested effort level. Omitted → stored as NULL (claude CLI default). */
  effort?: string | null;
  depth: number;
};

export type JobRow = {
  id: string;
  kind: string;
  project_name: string;
  prompt: string;
  branch: string | null;
  state: string;
  pid: number | null;
  exit_code: number | null;
  output: string | null;
  error: string | null;
  session_id: string | null;
  commit_sha: string | null;
  allowed_tools: string | null;
  timeout_ms: number | null;
  model: string | null;
  effort: string | null;
  depth: number;
  enqueued_at: string;
  started_at: string | null;
  finished_at: string | null;
};

const SCHEMA = `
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
  allowed_tools TEXT,
  timeout_ms INTEGER,
  model TEXT,
  effort TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  enqueued_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_project_state ON jobs(project_name, state);
CREATE INDEX IF NOT EXISTS idx_jobs_state_enqueued ON jobs(state, enqueued_at);
`;

const OUTPUT_TRUNCATE_BYTES = 50_000;
const COMMIT_SHA_RE = /FINAL COMMIT:\s*([0-9a-f]{7,40})/i;
const OLD_JOBS_DAYS = 30;

function parseAllowedTools(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.every((t): t is string => typeof t === 'string')) {
      return parsed;
    }
  } catch {
    // fall through
  }
  // Unparseable/malformed value (should not happen — we write it) is treated
  // as an omitted allowlist, i.e. the same trust level as any default job.
  return null;
}

function rowToJob(row: JobRow): Job {
  return {
    id: row.id,
    kind: row.kind as JobKind,
    projectName: row.project_name,
    prompt: row.prompt,
    branch: row.branch,
    state: row.state as JobState,
    pid: row.pid,
    exitCode: row.exit_code,
    output: row.output,
    error: row.error,
    sessionId: row.session_id,
    commitSha: row.commit_sha,
    allowedTools: parseAllowedTools(row.allowed_tools),
    timeoutMs: row.timeout_ms,
    model: row.model,
    effort: row.effort,
    depth: row.depth,
    enqueuedAt: row.enqueued_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function extractCommitSha(output: string): string | null {
  const match = COMMIT_SHA_RE.exec(output);
  return match?.[1] ?? null;
}

export function truncateOutput(output: string): string {
  const buf = Buffer.from(output, 'utf8');
  if (buf.length <= OUTPUT_TRUNCATE_BYTES) return output;
  return buf.slice(buf.length - OUTPUT_TRUNCATE_BYTES).toString('utf8');
}

export class JobStore {
  private db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      const abs = resolve(dbPath);
      mkdirSync(dirname(abs), { recursive: true });
      this.db = new Database(abs);
    } else {
      this.db = new Database(dbPath);
    }
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA);
    this.migrate();
    this.recoverInterrupted();
    this.scheduleCleanup();
  }

  /**
   * Idempotent column additions for DBs created before these columns existed
   * (CREATE TABLE IF NOT EXISTS does not touch an existing table).
   * Existing rows keep NULL → default behavior at dequeue.
   */
  private migrate(): void {
    const cols = this.db.prepare(`PRAGMA table_info(jobs)`).all() as { name: string }[];
    const names = new Set(cols.map((c) => c.name));
    if (!names.has('allowed_tools')) {
      this.db.exec(`ALTER TABLE jobs ADD COLUMN allowed_tools TEXT`);
      log.info('migrated jobs table: added allowed_tools column');
    }
    if (!names.has('timeout_ms')) {
      this.db.exec(`ALTER TABLE jobs ADD COLUMN timeout_ms INTEGER`);
      log.info('migrated jobs table: added timeout_ms column');
    }
    if (!names.has('model')) {
      this.db.exec(`ALTER TABLE jobs ADD COLUMN model TEXT`);
      log.info('migrated jobs table: added model column');
    }
    if (!names.has('effort')) {
      this.db.exec(`ALTER TABLE jobs ADD COLUMN effort TEXT`);
      log.info('migrated jobs table: added effort column');
    }
  }

  private recoverInterrupted(): void {
    const result = this.db
      .prepare(`UPDATE jobs SET state = 'interrupted', finished_at = ? WHERE state = 'running'`)
      .run(new Date().toISOString());
    if (result.changes > 0) {
      log.warn({ count: result.changes }, 'marked running jobs as interrupted (daemon restart)');
    }
  }

  private scheduleCleanup(): void {
    // Run once at startup, then every 24h
    this.deleteOldJobs();
    setInterval(() => this.deleteOldJobs(), 24 * 60 * 60 * 1000).unref();
  }

  private deleteOldJobs(): void {
    const cutoff = new Date(Date.now() - OLD_JOBS_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const result = this.db
      .prepare(`DELETE FROM jobs WHERE enqueued_at < ?`)
      .run(cutoff);
    if (result.changes > 0) {
      log.info({ count: result.changes }, 'deleted old jobs');
    }
  }

  createJob(params: CreateJobParams): Job {
    const id = randomUUID();
    const now = new Date().toISOString();
    // Empty allowlist means "omitted" (same as null) — defaults apply.
    const allowedTools =
      params.allowedTools && params.allowedTools.length > 0
        ? JSON.stringify(params.allowedTools)
        : null;
    this.db.prepare(`
      INSERT INTO jobs (id, kind, project_name, prompt, branch, state, session_id, allowed_tools, timeout_ms, model, effort, depth, enqueued_at)
      VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)
    `).run(id, params.kind, params.projectName, params.prompt, params.branch ?? null, params.sessionId ?? null, allowedTools, params.timeoutMs ?? null, params.model ?? null, params.effort ?? null, params.depth, now);
    return this.getJob(id)!;
  }

  getJob(id: string): Job | null {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  markRunning(id: string, pid: number): void {
    this.db.prepare(`
      UPDATE jobs SET state = 'running', pid = ?, started_at = ? WHERE id = ?
    `).run(pid, new Date().toISOString(), id);
  }

  markDone(id: string, output: string, sessionId: string | null): void {
    const truncated = truncateOutput(output);
    const commitSha = extractCommitSha(output);
    this.db.prepare(`
      UPDATE jobs SET state = 'done', output = ?, session_id = ?, commit_sha = ?, exit_code = 0, finished_at = ? WHERE id = ?
    `).run(truncated, sessionId, commitSha, new Date().toISOString(), id);
  }

  markFailed(id: string, error: string, exitCode: number | null): void {
    this.db.prepare(`
      UPDATE jobs SET state = 'failed', error = ?, exit_code = ?, finished_at = ? WHERE id = ?
    `).run(error, exitCode, new Date().toISOString(), id);
  }

  markCancelled(id: string): void {
    this.db.prepare(`
      UPDATE jobs SET state = 'cancelled', finished_at = ? WHERE id = ?
    `).run(new Date().toISOString(), id);
  }

  listJobs(filters: { project?: string; state?: string; limit?: number }): Job[] {
    const limit = Math.min(filters.limit ?? 20, 100);
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (filters.project) {
      conditions.push('project_name = ?');
      params.push(filters.project);
    }
    if (filters.state) {
      conditions.push('state = ?');
      params.push(filters.state);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM jobs ${where} ORDER BY enqueued_at DESC LIMIT ?`)
      .all(...params, limit) as JobRow[];
    return rows.map(rowToJob);
  }

  getNextQueued(projectName: string): Job | null {
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE project_name = ? AND state = 'queued' ORDER BY enqueued_at ASC LIMIT 1`)
      .get(projectName) as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  hasActiveJob(projectName: string): boolean {
    const row = this.db
      .prepare(`SELECT id FROM jobs WHERE project_name = ? AND state = 'running' LIMIT 1`)
      .get(projectName);
    return row !== undefined;
  }

  close(): void {
    this.db.close();
  }
}
