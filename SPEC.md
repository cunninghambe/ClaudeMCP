# ClaudeMCP — v0.1 spec

**Status:** Draft · **Author:** @architect (Opus) · **Date:** 2026-04-25 · **For implementation by:** @coder (Sonnet)

---

## 1. Problem Statement

Several agent systems on this server (Hermes, Paperclip, Dash) run on cheap LLMs and need to delegate real building work — multi-file code changes, test runs, git commits — to Claude Code. They have no way to invoke `claude -p` cleanly: each agent would need its own subprocess wrapper, auth handling, queueing, and recursion guards. ClaudeMCP exposes Claude Code as a **single, registered, loopback-only HTTP MCP server** that any local agent can call. The agent submits a job, polls for completion, and gets back a structured result (commit SHA, branch name, summary).

## 2. Boundaries

**In scope (v0.1)**
- HTTP MCP server (Streamable HTTP transport) on `127.0.0.1:3101`, pm2-managed.
- Loopback-only bind. **No bearer-token auth** — localhost is the access boundary.
- Project registry (server-side config) — callers reference projects by name, not arbitrary paths.
- Two long-running tools, both async (jobId + poll pattern):
  - `claude_run` — submit a free-form prompt, get a jobId
  - `claude_build` — submit a spec + project + branch, get a jobId
- Status / list / cancel tools:
  - `claude_job_status`, `claude_jobs_list`, `claude_job_cancel`, `claude_list_projects`
- Per-project serial execution (one job at a time per project; queue everything else).
- Recursion guard via `CLAUDE_MCP_DEPTH` env counter.
- SQLite-backed job log (history + crash-recovery; jobs survive restarts in "interrupted" state).
- Spawned `claude -p` children inherit the existing `CLAUDE_CODE_OAUTH_TOKEN` from env.

**Out of scope (v0.1)**
- Bearer-token auth, TLS, multi-tenant separation. Single-host, single-user.
- WebSocket / SSE streaming of job output. Polling only.
- Job result persistence beyond ~30 days. Old rows rotate out.
- Bringing up unregistered projects on the fly.
- Discord/Slack notifications on job completion (caller polls; if they want notifications, that's their layer).
- Replacing the `claude -p` CLI itself or wrapping the Anthropic SDK directly. ClaudeMCP shells out to `claude -p`.

**External dependencies**
- Node 20+, TypeScript strict.
- `@modelcontextprotocol/sdk` — official MCP server SDK (Streamable HTTP transport).
- `express` for the HTTP layer (matches the `paperclip-mcp-http` pattern on this server).
- `better-sqlite3` for the job store.
- `zod` for input validation.
- `pino` for structured logging.
- pm2 for process supervision.
- Claude Code CLI (`claude`) installed on host.

## 3. Architecture Decisions

### 3.1 Async-everything, jobId pattern

Both `claude_run` and `claude_build` enqueue a job and return `{ jobId }` immediately. The caller polls `claude_job_status({ jobId })`. This is uniform, supports both 5-second reasoning calls and 30-minute build calls, and lets the MCP request itself complete in milliseconds (so client timeouts don't matter).

### 3.2 Per-project serial execution

`Project.activeJobId: string | null`. When `claude_run`/`claude_build` lands for a project that already has an active job, the new job goes to a queue (FIFO). When the active job ends, the next queued job starts. Caller can poll status — they'll see `state: "queued"` until they're up.

A single job CAN spawn sub-agents internally via Claude's normal `Agent` tool — that doesn't count as a separate ClaudeMCP job, it's the same `claude -p` process. Per-project serialization is at the ClaudeMCP boundary, not internal.

### 3.3 Project registry

Config file `projects.json` next to the binary:
```json
{
  "spoonworks": { "path": "/root/spoonworks", "defaultBranch": "main" },
  "dash":       { "path": "/root/dash",       "defaultBranch": "main" },
  "darksignal": { "path": "/root/darksignal", "defaultBranch": "main" }
}
```
Editable by hand. Reloaded on `SIGHUP` (and on every job submission, cheaply re-read since it's a few-KB file). Reject jobs that reference an unregistered project name.

### 3.4 Recursion guard

When ClaudeMCP spawns `claude -p`, it sets `CLAUDE_MCP_DEPTH=<current+1>` in the child env. On job submit, if the calling client's request includes a `mcp_depth` header (best-effort — we'll accept it but not require), and depth ≥ 2, reject. Always set the env so any nested ClaudeMCP call sees it. Hard cap = 2 by default, configurable via `CLAUDE_MCP_MAX_DEPTH`.

### 3.5 Spawn pattern

Mirrors the Discord bridge's `runClaude`:
```ts
spawn('claude', [
  '-p',
  '--output-format=json',
  '--permission-mode', 'default',
  '--allowed-tools', allowedToolsList.join(' '),
  '--session-id', uuid(),       // or '--resume', sessionId
  prompt
], {
  cwd: project.path,
  env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: oauth, CLAUDE_MCP_DEPTH: String(depth+1) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
```

Default `allowedTools` for `claude_run`: `Bash Edit Write Read Grep Glob ToolSearch WebFetch WebSearch TodoWrite mcp__paperclip__*`.
Default for `claude_build`: same, plus `Agent` (so the spawned Claude can fan out to sub-agents).
Caller can pass a tighter list. Caller cannot pass a broader list than the server-configured maximum (server intersects).

### 3.6 SQLite job store

```sql
CREATE TABLE jobs (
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
CREATE INDEX idx_jobs_project_state ON jobs(project_name, state);
CREATE INDEX idx_jobs_state_enqueued ON jobs(state, enqueued_at);
```

On startup, mark any `running` rows as `interrupted` (the daemon crashed mid-job). Jobs older than 30 days hard-deleted by a periodic cleaner.

## 4. Interface Contract

### 4.1 MCP tool: `claude_run`

```ts
input = {
  project: string,            // must be in registry
  prompt: string,             // 1-50_000 chars
  sessionId?: string,         // resume an existing claude session
  allowedTools?: string[],    // intersected with server max
  timeoutMs?: number,         // hard kill, default 1_800_000 (30 min), max 21_600_000 (6h)
}
output = {
  jobId: string,              // cuid
  state: "queued" | "running",
}
```

### 4.2 MCP tool: `claude_build`

```ts
input = {
  project: string,
  spec: string,               // markdown content of the spec the agent wants Claude to implement
  branch: string,             // e.g. "feat/billing-rework"
  baseBranch?: string,        // defaults to project.defaultBranch
  runTests?: boolean,         // default true
  timeoutMs?: number,         // default 14_400_000 (4h), max 21_600_000 (6h)
}
output = {
  jobId: string,
  state: "queued" | "running",
}
```

`claude_build` constructs a prompt internally:
```
You are implementing the spec below in the {{project}} repo.
Steps:
1. Check out / create branch `{{branch}}` from `{{baseBranch}}`.
2. Implement the spec faithfully. Leave TODO(spec) comments for genuine ambiguity.
3. Run tests (npm test / pytest / etc. — auto-detect from package.json or pyproject.toml). If runTests=false, skip.
4. Commit in logical units. DO NOT push.
5. Output a final summary: branch name, last commit SHA, test result, files changed.

Spec:
---
{{spec}}
---
```

### 4.3 MCP tool: `claude_job_status`

```ts
input  = { jobId: string }
output = {
  jobId, kind, project, state,
  enqueuedAt, startedAt?, finishedAt?,
  output?: string,         // truncated to last 50KB if state=done|failed
  error?: string,
  exitCode?: number,
  sessionId?: string,
  commitSha?: string,      // populated for build jobs that committed
  branch?: string,
}
```

### 4.4 MCP tool: `claude_jobs_list`

```ts
input = {
  project?: string,
  state?: string,
  limit?: number,         // default 20, max 100
}
output = {
  jobs: Array<{ jobId, kind, project, state, enqueuedAt, finishedAt? }>
}
```

### 4.5 MCP tool: `claude_job_cancel`

```ts
input  = { jobId: string }
output = { ok: boolean, state: string }   // "cancelled" if it was queued/running
```
Cancels a queued job (state→cancelled) or sends SIGTERM (then SIGKILL after 5s) to a running job.

### 4.6 MCP tool: `claude_list_projects`

```ts
input  = {}
output = {
  projects: Array<{ name: string, defaultBranch: string }>
}
```
Path is intentionally NOT exposed — callers shouldn't depend on filesystem layout.

## 5. Edge Cases

1. **Project not in registry** — reject with `unknown_project` error. List of registered names returned in error detail.
2. **Two jobs for the same project arrive simultaneously** — second one queues. Caller sees `state: "queued"` until first completes.
3. **Daemon crashes mid-job** — on next startup, `running` rows transition to `interrupted`. Caller polling will see this state, no auto-resume.
4. **Timeout fires** — child gets SIGTERM, then SIGKILL after 5s. Job state → `failed` with `error: "timeout"`.
5. **Recursion** — if the spawned Claude tries to call `claude_run` on this same MCP, `CLAUDE_MCP_DEPTH` is already 1. The MCP rejects depth ≥ 2 with `recursion_limit_exceeded`.
6. **Output too large** — store full output to disk at `data/jobs/<jobId>.log`, truncate the DB column to last 50KB. `claude_job_status` returns the truncated; a separate `claude_job_log` could fetch the full file (out of scope v0.1; just document the path).
7. **OAuth token missing or invalid** — server fails to start with a clear message; pm2 will mark the app as errored.
8. **`claude` CLI missing** — same: server fails to start.
9. **Filesystem race**: simultaneous `git checkout` from two non-ClaudeMCP users — out of scope. Per-project serial execution covers the ClaudeMCP-driven case.
10. **Job result `commit_sha` capture** — `claude_build`'s prompt asks Claude to print "FINAL COMMIT: <sha>" as the last line; we parse with a regex. If absent, leave `commitSha` null.

## 6. Acceptance Criteria

1. `npx tsc --noEmit` clean.
2. `npx vitest run` green. Unit tests for: project-registry validation, depth-counter behavior, SQLite job lifecycle (queued→running→done; queued→cancelled), output-truncation, regex commit-sha extraction.
3. End-to-end smoke test (manual, document in README):
   - `pm2 start ecosystem.config.cjs`
   - From a separate shell: register the MCP in some Claude session (or use a curl-and-parse helper to mimic what an agent would do), submit `claude_run({ project: "spoonworks", prompt: "List the top-level files." })`, poll `claude_job_status` until done, assert non-empty output.
4. `claude_build` smoke: submit a trivial spec ("touch a file named DELETE_ME, commit, summary"), assert the commit lands on the requested branch, branch exists, file exists, output contains the SHA.
5. Recursion guard: spawn a job whose prompt instructs Claude to call `claude_run` against this same MCP. Expect the nested call to fail with `recursion_limit_exceeded`.
6. Restart resilience: kill the daemon mid-job, restart, observe `state: "interrupted"`.

## 7. Files Expected to Change / Create

```
ClaudeMCP/
├── SPEC.md                       # this file (commit)
├── README.md                     # quickstart + projects.json + pm2 + tools surface
├── package.json                  # node 20+, exact pins
├── tsconfig.json                 # strict
├── ecosystem.config.cjs          # pm2 entrypoint, env from .env
├── .env.example                  # CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_BIN, CLAUDE_MCP_PORT, CLAUDE_MCP_DB_PATH
├── projects.example.json         # template
├── src/
│   ├── index.ts                  # entrypoint
│   ├── config.ts                 # zod env + projects loader
│   ├── server.ts                 # express + MCP SDK Streamable HTTP wiring
│   ├── tools/
│   │   ├── claudeRun.ts
│   │   ├── claudeBuild.ts
│   │   ├── jobStatus.ts
│   │   ├── jobsList.ts
│   │   ├── jobCancel.ts
│   │   └── listProjects.ts
│   ├── runner.ts                 # spawn claude -p; manages timeouts, signals, output capture
│   ├── jobs.ts                   # SQLite store, queue mgr, per-project serialization
│   ├── log.ts                    # pino
│   └── types.ts                  # shared
└── data/jobs.db (gitignored)
```

## 8. Definition of Done

A reviewer can:
```
cd /root/ClaudeMCP
cp .env.example .env && fill in
cp projects.example.json projects.json && fill in
npm ci
npm run build
npm test
pm2 start ecosystem.config.cjs
```
…and (a) `pm2 logs` show a clean startup with the project list and the chosen port, (b) registering this MCP in another Claude session with `command: "node", args: ["/root/ClaudeMCP/dist/index.js"]` is NOT how it'll be used — the HTTP transport means clients connect to `http://127.0.0.1:3101/mcp`, (c) the smoke tests in §6.3-§6.6 all pass.
