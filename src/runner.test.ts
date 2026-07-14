import { describe, it, expect } from 'vitest';
import { buildClaudeArgs, intersectTools, DEFAULT_RUN_TOOLS, DEFAULT_BUILD_TOOLS } from './runner.js';

// Note: We test intersectTools (pure logic) without spawning claude.
// Full spawn tests would require a mock; that's covered by integration smoke tests.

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

describe('intersectTools', () => {
  it('returns default tools when no requested tools given', () => {
    const result = intersectTools([], DEFAULT_RUN_TOOLS);
    expect(result).toEqual({ ok: true, tools: DEFAULT_RUN_TOOLS });
  });

  it('intersects requested tools with server max', () => {
    const result = intersectTools(['Bash', 'Read'], DEFAULT_RUN_TOOLS);
    expect(result).toEqual({ ok: true, tools: ['Bash', 'Read'] });
  });

  it('drops tools not in server max, keeping only the permitted subset', () => {
    const result = intersectTools(['Bash', 'NotARealTool'], DEFAULT_RUN_TOOLS);
    expect(result).toEqual({ ok: true, tools: ['Bash'] });
  });

  it('fails closed when intersection is empty — never falls back to defaults', () => {
    const result = intersectTools(['NotARealTool', 'AnotherFake'], DEFAULT_RUN_TOOLS);
    expect(result).toEqual({ ok: false, rejected: ['NotARealTool', 'AnotherFake'] });
  });

  it('allows wildcard tools like mcp__paperclip__*', () => {
    const result = intersectTools(['mcp__paperclip__*'], DEFAULT_RUN_TOOLS);
    expect(result).toEqual({ ok: true, tools: ['mcp__paperclip__*'] });
  });

  it('allows tools under a server max wildcard (mcp__paperclip__boards_list)', () => {
    const result = intersectTools(['mcp__paperclip__boards_list'], DEFAULT_RUN_TOOLS);
    expect(result).toEqual({ ok: true, tools: ['mcp__paperclip__boards_list'] });
  });

  it('all 23 spoonworks read tools survive intersection exactly', () => {
    const result = intersectTools(SPOONWORKS_READ_TOOLS, DEFAULT_RUN_TOOLS);
    expect(result).toEqual({ ok: true, tools: SPOONWORKS_READ_TOOLS });
  });

  it('rejects spoonworks write tools', () => {
    const result = intersectTools(
      ['mcp__spoonworks__orders_refund', 'mcp__spoonworks__inventory_adjust_stock'],
      DEFAULT_RUN_TOOLS
    );
    expect(result).toEqual({
      ok: false,
      rejected: ['mcp__spoonworks__orders_refund', 'mcp__spoonworks__inventory_adjust_stock'],
    });
  });

  it('expands a requested mcp__spoonworks__* wildcard to only the explicit read tools', () => {
    const result = intersectTools(['mcp__spoonworks__*'], DEFAULT_RUN_TOOLS);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.tools).toEqual(SPOONWORKS_READ_TOOLS);
      expect(result.tools).not.toContain('mcp__spoonworks__*');
      expect(result.tools).not.toContain('mcp__spoonworks__orders_refund');
    }
  });

  it('deduplicates when a wildcard and an explicit name overlap', () => {
    const result = intersectTools(
      ['mcp__spoonworks__orders_get', 'mcp__spoonworks__*'],
      DEFAULT_RUN_TOOLS
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.tools.filter((t) => t === 'mcp__spoonworks__orders_get')).toHaveLength(1);
      expect(result.tools).toHaveLength(23);
    }
  });

  it('Agent is in DEFAULT_BUILD_TOOLS but not DEFAULT_RUN_TOOLS', () => {
    expect(DEFAULT_BUILD_TOOLS).toContain('Agent');
    expect(DEFAULT_RUN_TOOLS).not.toContain('Agent');
  });
});

describe('buildClaudeArgs', () => {
  const base = { sessionId: null, allowedTools: ['Bash', 'Read'] };

  it('appends --model and --effort when both are set', () => {
    const args = buildClaudeArgs({ ...base, model: 'claude-fable-5', effort: 'xhigh' });
    expect(args[args.indexOf('--model') + 1]).toBe('claude-fable-5');
    expect(args[args.indexOf('--effort') + 1]).toBe('xhigh');
  });

  it('appends only --model when effort is omitted', () => {
    const args = buildClaudeArgs({ ...base, model: 'claude-opus-4-8' });
    expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-4-8');
    expect(args).not.toContain('--effort');
  });

  it('omits --model and --effort when not set (current behavior)', () => {
    const args = buildClaudeArgs(base);
    expect(args).not.toContain('--model');
    expect(args).not.toContain('--effort');
  });

  it('keeps the existing fallback model and core flags regardless of model/effort', () => {
    for (const params of [base, { ...base, model: 'claude-fable-5', effort: 'max' }]) {
      const args = buildClaudeArgs(params);
      expect(args[args.indexOf('--fallback-model') + 1]).toBe('claude-sonnet-5');
      expect(args[args.indexOf('--allowed-tools') + 1]).toBe('Bash Read');
      expect(args).toContain('-p');
      expect(args).toContain('--output-format=json');
    }
  });

  it('uses --resume for an existing session and --session-id for a new one', () => {
    const resumed = buildClaudeArgs({ ...base, sessionId: 'sess-123' });
    expect(resumed[resumed.indexOf('--resume') + 1]).toBe('sess-123');
    expect(resumed).not.toContain('--session-id');

    const fresh = buildClaudeArgs(base);
    expect(fresh).toContain('--session-id');
    expect(fresh).not.toContain('--resume');
  });
});
