import express, { type Request, type Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { JobStore } from './jobs.js';
import type { Config } from './types.js';
import { EFFORT_LEVELS } from './types.js';
import { log } from './log.js';
import { handleClaudeRun } from './tools/claudeRun.js';
import { handleClaudeBuild } from './tools/claudeBuild.js';
import { handleJobStatus } from './tools/jobStatus.js';
import { handleJobsList } from './tools/jobsList.js';
import { handleJobCancel } from './tools/jobCancel.js';
import { handleListProjects } from './tools/listProjects.js';

function getMcpDepth(req: Request): number {
  const header = req.headers['x-mcp-depth'];
  if (typeof header === 'string') {
    const n = parseInt(header, 10);
    if (!isNaN(n)) return n;
  }
  const envDepth = parseInt(process.env.CLAUDE_MCP_DEPTH ?? '0', 10);
  return isNaN(envDepth) ? 0 : envDepth;
}

function toolError(code: string, message: string): { content: [{ type: 'text'; text: string }]; isError: true } {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error: code, message }) }],
    isError: true,
  };
}

function toolOk(data: unknown): { content: [{ type: 'text'; text: string }] } {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  };
}

function registerTools(server: McpServer, store: JobStore, config: Config, getDepth: () => number): void {
  server.tool(
    'claude_run',
    'Submit a prompt to Claude Code and get a jobId. Poll claude_job_status for completion.',
    {
      project: z.string().min(1).describe('Project name from registry'),
      prompt: z.string().min(1).max(50_000).describe('Prompt to send to Claude Code'),
      sessionId: z.string().optional().describe('Resume an existing Claude session'),
      allowedTools: z.array(z.string()).optional().describe('Tool allowlist (intersected with server max; the job fails if no requested tool is permitted — defaults are never substituted)'),
      timeoutMs: z.number().int().min(1).max(21_600_000).optional().describe('Hard kill timeout in ms (default 1800000)'),
      model: z.string().min(1).optional().describe('Pin the model for this job (e.g. "claude-fable-5", "claude-opus-4-8"); omitted = claude CLI default'),
      effort: z.enum(EFFORT_LEVELS).optional().describe('Effort level for this job (low, medium, high, xhigh, max); omitted = claude CLI default'),
    },
    async (args) => {
      try {
        const result = handleClaudeRun(args, store, config, getDepth());
        return toolOk(result);
      } catch (err) {
        const e = err as { code?: string; message?: string };
        return toolError(e.code ?? 'error', e.message ?? String(err));
      }
    }
  );

  server.tool(
    'claude_build',
    'Submit a spec for Claude Code to implement on a branch. Returns a jobId. Poll claude_job_status for completion.',
    {
      project: z.string().min(1).describe('Project name from registry'),
      spec: z.string().min(1).describe('Markdown spec content for Claude to implement'),
      branch: z.string().min(1).describe('Branch to create/checkout (e.g. feat/billing-rework)'),
      baseBranch: z.string().optional().describe('Base branch (defaults to project defaultBranch)'),
      runTests: z.boolean().optional().describe('Run tests after implementation (default true)'),
      timeoutMs: z.number().int().min(1).max(21_600_000).optional().describe('Hard kill timeout in ms (default 14400000)'),
    },
    async (args) => {
      try {
        const result = handleClaudeBuild(args, store, config, getDepth());
        return toolOk(result);
      } catch (err) {
        const e = err as { code?: string; message?: string };
        return toolError(e.code ?? 'error', e.message ?? String(err));
      }
    }
  );

  server.tool(
    'claude_job_status',
    'Get the status and output of a submitted job.',
    { jobId: z.string().min(1).describe('Job ID returned by claude_run or claude_build') },
    async (args) => {
      try {
        const result = handleJobStatus(args, store);
        return toolOk(result);
      } catch (err) {
        const e = err as { code?: string; message?: string };
        return toolError(e.code ?? 'error', e.message ?? String(err));
      }
    }
  );

  server.tool(
    'claude_jobs_list',
    'List recent jobs, optionally filtered by project or state.',
    {
      project: z.string().optional().describe('Filter by project name'),
      state: z.string().optional().describe('Filter by state (queued, running, done, failed, interrupted, cancelled)'),
      limit: z.number().int().min(1).max(100).optional().describe('Max results (default 20, max 100)'),
    },
    async (args) => {
      try {
        const result = handleJobsList(args, store);
        return toolOk(result);
      } catch (err) {
        const e = err as { code?: string; message?: string };
        return toolError(e.code ?? 'error', e.message ?? String(err));
      }
    }
  );

  server.tool(
    'claude_job_cancel',
    'Cancel a queued or running job.',
    { jobId: z.string().min(1).describe('Job ID to cancel') },
    async (args) => {
      try {
        const result = handleJobCancel(args, store);
        return toolOk(result);
      } catch (err) {
        const e = err as { code?: string; message?: string };
        return toolError(e.code ?? 'error', e.message ?? String(err));
      }
    }
  );

  server.tool(
    'claude_list_projects',
    'List all registered projects.',
    {},
    async () => {
      try {
        const result = handleListProjects();
        return toolOk(result);
      } catch (err) {
        const e = err as { code?: string; message?: string };
        return toolError(e.code ?? 'error', e.message ?? String(err));
      }
    }
  );
}

export function createApp(store: JobStore, config: Config): express.Express {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  // Per-request depth captured from headers; we create a fresh McpServer per
  // request (stateless mode) so tools can see the correct depth for that request.
  app.post('/mcp', async (req: Request, res: Response) => {
    const depth = getMcpDepth(req);
    const server = new McpServer({ name: 'claude-mcp', version: '0.1.0' });
    registerTools(server, store, config, () => depth);

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body as unknown);
    } catch (err) {
      log.error({ err }, 'MCP request error');
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' });
      }
    } finally {
      await server.close().catch(() => {});
    }
  });

  app.get('/mcp', (_req: Request, res: Response) => {
    res.status(405).end('Method not allowed');
  });

  app.delete('/mcp', (_req: Request, res: Response) => {
    res.status(405).end('Method not allowed');
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  return app;
}
