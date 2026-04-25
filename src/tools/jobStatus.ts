import { z } from 'zod';
import type { JobStore } from '../jobs.js';

export const jobStatusSchema = z.object({
  jobId: z.string().min(1),
});

export type JobStatusInput = z.infer<typeof jobStatusSchema>;

export type JobStatusOutput = {
  jobId: string;
  kind: string;
  project: string;
  state: string;
  enqueuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  output?: string;
  error?: string;
  exitCode?: number;
  sessionId?: string;
  commitSha?: string;
  branch?: string;
};

export function handleJobStatus(input: JobStatusInput, store: JobStore): JobStatusOutput {
  const job = store.getJob(input.jobId);
  if (!job) {
    throw { code: 'not_found', message: `Job "${input.jobId}" not found` };
  }

  const result: JobStatusOutput = {
    jobId: job.id,
    kind: job.kind,
    project: job.projectName,
    state: job.state,
    enqueuedAt: job.enqueuedAt,
  };

  if (job.startedAt) result.startedAt = job.startedAt;
  if (job.finishedAt) result.finishedAt = job.finishedAt;
  if (job.output && (job.state === 'done' || job.state === 'failed')) result.output = job.output;
  if (job.error) result.error = job.error;
  if (job.exitCode !== null) result.exitCode = job.exitCode;
  if (job.sessionId) result.sessionId = job.sessionId;
  if (job.commitSha) result.commitSha = job.commitSha;
  if (job.branch) result.branch = job.branch;

  return result;
}
