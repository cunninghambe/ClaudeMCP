import { z } from 'zod';
import type { JobStore } from '../jobs.js';

export const jobCancelSchema = z.object({
  jobId: z.string().min(1),
});

export type JobCancelInput = z.infer<typeof jobCancelSchema>;

export function handleJobCancel(input: JobCancelInput, store: JobStore): { ok: boolean; state: string } {
  const job = store.getJob(input.jobId);
  if (!job) {
    throw { code: 'not_found', message: `Job "${input.jobId}" not found` };
  }

  if (job.state === 'queued') {
    store.markCancelled(job.id);
    return { ok: true, state: 'cancelled' };
  }

  if (job.state === 'running' && job.pid) {
    try {
      process.kill(job.pid, 'SIGTERM');
      setTimeout(() => {
        const current = store.getJob(input.jobId);
        if (current?.state === 'running' && job.pid) {
          try { process.kill(job.pid, 'SIGKILL'); } catch { /* already gone */ }
        }
      }, 5000);
      // State will be updated by the runner's settle() callback
    } catch {
      // Process may already be gone
    }
    return { ok: true, state: 'running' };
  }

  return { ok: false, state: job.state };
}
