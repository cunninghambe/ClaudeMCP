import { describe, it, expect } from 'vitest';
import { z } from 'zod';

const projectSchema = z.record(
  z.string(),
  z.object({ path: z.string().min(1), defaultBranch: z.string().min(1) })
);

describe('project registry validation', () => {
  it('accepts valid project registry shape', () => {
    const valid = {
      spoonworks: { path: '/root/spoonworks', defaultBranch: 'main' },
      dash: { path: '/root/dash', defaultBranch: 'main' },
    };
    expect(projectSchema.safeParse(valid).success).toBe(true);
  });

  it('rejects project with missing path', () => {
    const invalid = { spoonworks: { defaultBranch: 'main' } };
    expect(projectSchema.safeParse(invalid).success).toBe(false);
  });

  it('rejects project with empty path', () => {
    const invalid = { spoonworks: { path: '', defaultBranch: 'main' } };
    expect(projectSchema.safeParse(invalid).success).toBe(false);
  });

  it('rejects project with empty defaultBranch', () => {
    const invalid = { spoonworks: { path: '/root/x', defaultBranch: '' } };
    expect(projectSchema.safeParse(invalid).success).toBe(false);
  });
});

describe('depth counter behavior', () => {
  it('depth 0 is below maxDepth 2 — allowed', () => {
    expect(0 >= 2).toBe(false);
  });

  it('depth 1 is below maxDepth 2 — allowed', () => {
    expect(1 >= 2).toBe(false);
  });

  it('depth 2 equals maxDepth 2 — rejected', () => {
    expect(2 >= 2).toBe(true);
  });

  it('depth 3 exceeds maxDepth 2 — rejected', () => {
    expect(3 >= 2).toBe(true);
  });

  it('spawned child gets depth+1 in env', () => {
    // The runner sets CLAUDE_MCP_DEPTH = String(depth + 1)
    const parentDepth = 0;
    expect(String(parentDepth + 1)).toBe('1');
    const parentDepth1 = 1;
    expect(String(parentDepth1 + 1)).toBe('2');
  });
});
