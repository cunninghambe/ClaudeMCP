import { z } from 'zod';
import { DEFAULT_BUILD_TOOLS } from '../runner.js';
import { enqueue } from '../queue.js';
import { getProject, getProjects } from '../config.js';
import type { JobStore } from '../jobs.js';
import type { Config } from '../types.js';

export const claudeBuildSchema = z.object({
  project: z.string().min(1),
  spec: z.string().min(1),
  branch: z.string().min(1),
  baseBranch: z.string().optional(),
  runTests: z.boolean().optional(),
  timeoutMs: z.number().int().min(1).max(21_600_000).optional(),
});

export type ClaudeBuildInput = z.infer<typeof claudeBuildSchema>;

const DEFAULT_TIMEOUT = 14_400_000;

function buildPrompt(input: ClaudeBuildInput, projectDefaultBranch: string): string {
  const base = input.baseBranch ?? projectDefaultBranch;
  const runTests = input.runTests ?? true;
  return `You are implementing the spec below in the ${input.project} repo.
Steps:
1. Check out / create branch \`${input.branch}\` from \`${base}\`.
2. Implement the spec faithfully. Leave TODO(spec) comments for genuine ambiguity.
3. Run tests (npm test / pytest / etc. — auto-detect from package.json or pyproject.toml).${runTests ? '' : ' SKIP TESTS (runTests=false).'}
4. Commit in logical units. DO NOT push.
5. Output a final summary: branch name, last commit SHA, test result, files changed.
   On the very last line output exactly: FINAL COMMIT: <sha>

Spec:
---
${input.spec}
---`;
}

export function handleClaudeBuild(
  input: ClaudeBuildInput,
  store: JobStore,
  config: Config,
  requestDepth: number
): { jobId: string; state: 'queued' | 'running' } {
  if (requestDepth >= config.maxDepth) {
    throw { code: 'recursion_limit_exceeded', message: `CLAUDE_MCP_DEPTH ${requestDepth} >= maxDepth ${config.maxDepth}` };
  }

  const project = getProject(input.project);
  if (!project) {
    const registered = Object.keys(getProjects());
    throw { code: 'unknown_project', message: `Project "${input.project}" is not registered. Known: ${registered.join(', ')}` };
  }

  const prompt = buildPrompt(input, project.defaultBranch);
  // claude_build does not accept caller-supplied tools; always the build defaults
  const tools = [...DEFAULT_BUILD_TOOLS];
  const timeoutMs = Math.min(input.timeoutMs ?? DEFAULT_TIMEOUT, 21_600_000);

  const job = store.createJob({
    kind: 'build',
    projectName: input.project,
    prompt,
    branch: input.branch,
    // No caller allowlist for builds (NULL → build defaults at dequeue);
    // persist the timeout so queued builds keep it.
    timeoutMs,
    depth: requestDepth,
  });

  enqueue({
    jobId: job.id,
    projectName: input.project,
    projectPath: project.path,
    prompt,
    sessionId: null,
    allowedTools: tools,
    timeoutMs,
    depth: requestDepth,
    config,
    store,
  });

  return { jobId: job.id, state: job.state === 'running' ? 'running' : 'queued' };
}
