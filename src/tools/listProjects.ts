import { z } from 'zod';
import { getProjects } from '../config.js';

export const listProjectsSchema = z.object({});

export type ListProjectsOutput = {
  projects: Array<{ name: string; defaultBranch: string }>;
};

export function handleListProjects(): ListProjectsOutput {
  const registry = getProjects();
  return {
    projects: Object.entries(registry).map(([name, p]) => ({
      name,
      defaultBranch: p.defaultBranch,
    })),
  };
}
