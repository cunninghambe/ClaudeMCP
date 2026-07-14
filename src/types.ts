export type JobState =
  | 'queued'
  | 'running'
  | 'done'
  | 'failed'
  | 'interrupted'
  | 'cancelled';

export type JobKind = 'run' | 'build';

/** Effort levels accepted by the claude CLI's --effort flag. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export type Job = {
  id: string;
  kind: JobKind;
  projectName: string;
  prompt: string;
  branch: string | null;
  state: JobState;
  pid: number | null;
  exitCode: number | null;
  output: string | null;
  error: string | null;
  sessionId: string | null;
  commitSha: string | null;
  /** Raw caller-requested allowlist; null = omitted (defaults apply at dequeue). */
  allowedTools: string[] | null;
  /** Requested timeout in ms; null = omitted (per-kind default applies at dequeue). */
  timeoutMs: number | null;
  /** Requested model; null = omitted (claude CLI default model). */
  model: string | null;
  /** Requested effort level; null = omitted (claude CLI default effort). */
  effort: string | null;
  depth: number;
  enqueuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type Project = {
  path: string;
  defaultBranch: string;
};

export type ProjectRegistry = Record<string, Project>;

export type Config = {
  oauthToken: string;
  claudeBin: string;
  port: number;
  dbPath: string;
  maxDepth: number;
  logLevel: string;
};
