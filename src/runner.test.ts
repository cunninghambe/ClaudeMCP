import { describe, it, expect, vi, beforeEach } from 'vitest';
import { intersectTools, DEFAULT_RUN_TOOLS, DEFAULT_BUILD_TOOLS } from './runner.js';

// Note: We test intersectTools (pure logic) without spawning claude.
// Full spawn tests would require a mock; that's covered by integration smoke tests.

describe('intersectTools', () => {
  it('returns default tools when no requested tools given', () => {
    const result = intersectTools([], DEFAULT_RUN_TOOLS);
    expect(result).toBe(DEFAULT_RUN_TOOLS.join(' '));
  });

  it('intersects requested tools with server max', () => {
    const result = intersectTools(['Bash', 'Read'], DEFAULT_RUN_TOOLS);
    expect(result).toBe('Bash Read');
  });

  it('drops tools not in server max', () => {
    const result = intersectTools(['Bash', 'NotARealTool'], DEFAULT_RUN_TOOLS);
    expect(result).toBe('Bash');
  });

  it('falls back to defaults when intersection is empty', () => {
    const result = intersectTools(['NotARealTool', 'AnotherFake'], DEFAULT_RUN_TOOLS);
    expect(result).toBe(DEFAULT_RUN_TOOLS.join(' '));
  });

  it('allows wildcard tools like mcp__paperclip__*', () => {
    const result = intersectTools(['mcp__paperclip__*'], DEFAULT_RUN_TOOLS);
    expect(result).toBe('mcp__paperclip__*');
  });

  it('Agent is in DEFAULT_BUILD_TOOLS but not DEFAULT_RUN_TOOLS', () => {
    expect(DEFAULT_BUILD_TOOLS).toContain('Agent');
    expect(DEFAULT_RUN_TOOLS).not.toContain('Agent');
  });
});
