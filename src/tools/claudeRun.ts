import { z } from 'zod';
import { DEFAULT_RUN_TOOLS, intersectTools } from '../runner.js';
import { enqueue } from '../queue.js';
import { getProject, getProjects } from '../config.js';
import type { JobStore } from '../jobs.js';
import type { Config } from '../types.js';
import { EFFORT_LEVELS } from '../types.js';

export const claudeRunSchema = z.object({
  project: z.string().min(1),
  prompt: z.string().min(1).max(50_000),
  sessionId: z.string().optional(),
  allowedTools: z.array(z.string()).optional(),
  timeoutMs: z.number().int().min(1).max(21_600_000).optional(),
  model: z.string().min(1).optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),
});

export type ClaudeRunInput = z.infer<typeof claudeRunSchema>;

const DEFAULT_TIMEOUT = 1_800_000;

export function handleClaudeRun(
  input: ClaudeRunInput,
  store: JobStore,
  config: Config,
  requestDepth: number
): { jobId: string; state: 'queued' | 'running' | 'failed'; error?: string } {
  if (requestDepth >= config.maxDepth) {
    throw { code: 'recursion_limit_exceeded', message: `CLAUDE_MCP_DEPTH ${requestDepth} >= maxDepth ${config.maxDepth}` };
  }

  const project = getProject(input.project);
  if (!project) {
    const registered = Object.keys(getProjects());
    throw { code: 'unknown_project', message: `Project "${input.project}" is not registered. Known: ${registered.join(', ')}` };
  }

  const intersection = intersectTools(input.allowedTools ?? [], DEFAULT_RUN_TOOLS);
  const timeoutMs = Math.min(input.timeoutMs ?? DEFAULT_TIMEOUT, 21_600_000);

  const job = store.createJob({
    kind: 'run',
    projectName: input.project,
    prompt: input.prompt,
    sessionId: input.sessionId ?? null,
    // Persist the RAW request so the queue re-applies the caller's own
    // allowlist (re-intersected fail-closed) at dequeue — never defaults.
    allowedTools: input.allowedTools ?? null,
    timeoutMs,
    model: input.model ?? null,
    effort: input.effort ?? null,
    depth: requestDepth,
  });

  if (!intersection.ok) {
    // Fail closed: an explicit allowedTools request that the server max fully
    // rejects must never silently fall back to default tools.
    const error =
      `allowed_tools_rejected: none of the requested allowedTools are permitted by this server ` +
      `(rejected: ${intersection.rejected.join(', ')}). ` +
      `The job was not started and no default tools were substituted.`;
    store.markFailed(job.id, error, null);
    return { jobId: job.id, state: 'failed', error };
  }

  enqueue({
    jobId: job.id,
    projectName: input.project,
    projectPath: project.path,
    prompt: input.prompt,
    sessionId: input.sessionId ?? null,
    allowedTools: intersection.tools,
    timeoutMs,
    model: input.model ?? null,
    effort: input.effort ?? null,
    depth: requestDepth,
    config,
    store,
  });

  return { jobId: job.id, state: job.state === 'running' ? 'running' : 'queued' };
}
