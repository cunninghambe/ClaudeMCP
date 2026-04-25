export type JobState =
  | 'queued'
  | 'running'
  | 'done'
  | 'failed'
  | 'interrupted'
  | 'cancelled';

export type JobKind = 'run' | 'build';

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
