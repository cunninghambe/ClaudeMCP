import { z } from 'zod';
import type { JobStore } from '../jobs.js';

export const jobsListSchema = z.object({
  project: z.string().optional(),
  state: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export type JobsListInput = z.infer<typeof jobsListSchema>;

export type JobsListOutput = {
  jobs: Array<{
    jobId: string;
    kind: string;
    project: string;
    state: string;
    enqueuedAt: string;
    finishedAt?: string;
  }>;
};

export function handleJobsList(input: JobsListInput, store: JobStore): JobsListOutput {
  const jobs = store.listJobs({
    project: input.project,
    state: input.state,
    limit: input.limit,
  });

  return {
    jobs: jobs.map((j) => ({
      jobId: j.id,
      kind: j.kind,
      project: j.projectName,
      state: j.state,
      enqueuedAt: j.enqueuedAt,
      ...(j.finishedAt ? { finishedAt: j.finishedAt } : {}),
    })),
  };
}
