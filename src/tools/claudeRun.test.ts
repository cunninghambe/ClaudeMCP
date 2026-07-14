import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleClaudeRun, claudeRunSchema } from './claudeRun.js';
import { DEFAULT_RUN_TOOLS } from '../runner.js';
import { JobStore } from '../jobs.js';
import type { Config } from '../types.js';

const { enqueueMock } = vi.hoisted(() => ({ enqueueMock: vi.fn() }));

vi.mock('../queue.js', () => ({
  enqueue: enqueueMock,
}));

vi.mock('../config.js', () => ({
  getProject: (name: string) =>
    name === 'fake' ? { path: '/tmp/fake-project', defaultBranch: 'main' } : null,
  getProjects: () => ({ fake: { path: '/tmp/fake-project', defaultBranch: 'main' } }),
}));

const config: Config = {
  oauthToken: 'test-token',
  claudeBin: '/bin/true',
  port: 0,
  dbPath: ':memory:',
  maxDepth: 2,
  logLevel: 'silent',
};

const SPOONWORKS_READ_TOOLS = [
  'mcp__spoonworks__accounting_balance_sheet',
  'mcp__spoonworks__accounting_cash_flow',
  'mcp__spoonworks__accounting_chart_of_accounts',
  'mcp__spoonworks__accounting_ledger',
  'mcp__spoonworks__accounting_profit_loss',
  'mcp__spoonworks__accounting_sales_tax',
  'mcp__spoonworks__orders_get',
  'mcp__spoonworks__orders_list',
  'mcp__spoonworks__products_get',
  'mcp__spoonworks__products_list',
  'mcp__spoonworks__ingredients_get',
  'mcp__spoonworks__ingredients_list',
  'mcp__spoonworks__inventory_low_stock',
  'mcp__spoonworks__inventory_oversell_alerts',
  'mcp__spoonworks__promo_codes_get',
  'mcp__spoonworks__promo_codes_list',
  'mcp__spoonworks__promo_codes_stats',
  'mcp__spoonworks__batches_list',
  'mcp__spoonworks__contacts_list',
  'mcp__spoonworks__recipes_get',
  'mcp__spoonworks__settings_get',
  'mcp__spoonworks__tax_deadlines_list',
  'mcp__spoonworks__tax_deadlines_upcoming',
];

describe('handleClaudeRun allowedTools enforcement', () => {
  let store: JobStore;

  beforeEach(() => {
    store = new JobStore(':memory:');
    enqueueMock.mockClear();
  });

  afterEach(() => {
    store.close();
  });

  it('passes an explicit subset of server max through exactly', () => {
    const result = handleClaudeRun(
      { project: 'fake', prompt: 'do x', allowedTools: ['Bash', 'Read'] },
      store,
      config,
      0
    );
    expect(result.state).toBe('queued');
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock.mock.calls[0][0].allowedTools).toEqual(['Bash', 'Read']);
  });

  it('fails the job when explicit allowedTools have empty intersection with server max', () => {
    const result = handleClaudeRun(
      { project: 'fake', prompt: 'do x', allowedTools: ['mcp__nonexistent__foo', 'NotATool'] },
      store,
      config,
      0
    );
    expect(result.state).toBe('failed');

    const job = store.getJob(result.jobId)!;
    expect(job.state).toBe('failed');
    expect(job.error).toContain('mcp__nonexistent__foo');
    expect(job.error).toContain('NotATool');

    // Fail closed: never falls back to DEFAULT_RUN_TOOLS, never spawns
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('fails the job when only spoonworks WRITE tools are requested', () => {
    const result = handleClaudeRun(
      {
        project: 'fake',
        prompt: 'do x',
        allowedTools: ['mcp__spoonworks__orders_refund', 'mcp__spoonworks__products_update'],
      },
      store,
      config,
      0
    );
    expect(result.state).toBe('failed');
    expect(store.getJob(result.jobId)!.state).toBe('failed');
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('partial intersection enqueues only the permitted subset with no default padding', () => {
    handleClaudeRun(
      { project: 'fake', prompt: 'do x', allowedTools: ['Bash', 'NotATool'] },
      store,
      config,
      0
    );
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock.mock.calls[0][0].allowedTools).toEqual(['Bash']);
  });

  it('omitted allowedTools uses DEFAULT_RUN_TOOLS as before', () => {
    handleClaudeRun({ project: 'fake', prompt: 'do x' }, store, config, 0);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock.mock.calls[0][0].allowedTools).toEqual(DEFAULT_RUN_TOOLS);
  });

  it('persists the raw requested allowedTools and effective timeoutMs on the job row', () => {
    const result = handleClaudeRun(
      { project: 'fake', prompt: 'do x', allowedTools: ['Bash', 'NotATool'], timeoutMs: 111_111 },
      store,
      config,
      0
    );
    const job = store.getJob(result.jobId)!;
    // Raw request persisted (not the intersected list) so dequeue can re-run
    // the same fail-closed intersection as defense in depth.
    expect(job.allowedTools).toEqual(['Bash', 'NotATool']);
    expect(job.timeoutMs).toBe(111_111);
  });

  it('persists null allowedTools when the caller omits the allowlist', () => {
    const result = handleClaudeRun({ project: 'fake', prompt: 'do x' }, store, config, 0);
    expect(store.getJob(result.jobId)!.allowedTools).toBeNull();
  });

  it('passes model and effort through to enqueue and persists them on the job row', () => {
    const result = handleClaudeRun(
      { project: 'fake', prompt: 'do x', model: 'claude-fable-5', effort: 'xhigh' },
      store,
      config,
      0
    );
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock.mock.calls[0][0].model).toBe('claude-fable-5');
    expect(enqueueMock.mock.calls[0][0].effort).toBe('xhigh');

    const job = store.getJob(result.jobId)!;
    expect(job.model).toBe('claude-fable-5');
    expect(job.effort).toBe('xhigh');
  });

  it('persists null model and effort when omitted (default behavior unchanged)', () => {
    const result = handleClaudeRun({ project: 'fake', prompt: 'do x' }, store, config, 0);
    expect(enqueueMock.mock.calls[0][0].model ?? null).toBeNull();
    expect(enqueueMock.mock.calls[0][0].effort ?? null).toBeNull();

    const job = store.getJob(result.jobId)!;
    expect(job.model).toBeNull();
    expect(job.effort).toBeNull();
  });

  it('all 23 spoonworks read tools survive intersection', () => {
    handleClaudeRun(
      { project: 'fake', prompt: 'do x', allowedTools: SPOONWORKS_READ_TOOLS },
      store,
      config,
      0
    );
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock.mock.calls[0][0].allowedTools).toEqual(SPOONWORKS_READ_TOOLS);
    expect(enqueueMock.mock.calls[0][0].allowedTools).toHaveLength(23);
  });
});

describe('claudeRunSchema model/effort validation', () => {
  const base = { project: 'fake', prompt: 'do x' };

  it('accepts every valid effort level', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(claudeRunSchema.safeParse({ ...base, effort }).success).toBe(true);
    }
  });

  it('rejects unknown effort values', () => {
    for (const effort of ['ultra', 'HIGH', 'x-high', '', 42]) {
      expect(claudeRunSchema.safeParse({ ...base, effort }).success).toBe(false);
    }
  });

  it('accepts an optional model string and rejects an empty one', () => {
    expect(claudeRunSchema.safeParse({ ...base, model: 'claude-opus-4-8' }).success).toBe(true);
    expect(claudeRunSchema.safeParse({ ...base, model: '' }).success).toBe(false);
    expect(claudeRunSchema.safeParse(base).success).toBe(true);
  });
});
