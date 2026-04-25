import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Config, ProjectRegistry } from './types.js';
import { log } from './log.js';

const envSchema = z.object({
  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1),
  CLAUDE_BIN: z.string().default('/root/.local/bin/claude'),
  CLAUDE_MCP_PORT: z.coerce.number().int().default(3101),
  CLAUDE_MCP_DB_PATH: z.string().default('./data/jobs.db'),
  CLAUDE_MCP_MAX_DEPTH: z.coerce.number().int().default(2),
  LOG_LEVEL: z.string().default('info'),
});

const projectSchema = z.record(
  z.string(),
  z.object({
    path: z.string().min(1),
    defaultBranch: z.string().min(1),
  })
);

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECTS_PATH = resolve(__dirname, '..', 'projects.json');

export function loadConfig(): Config {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const e = parsed.data;
  return {
    oauthToken: e.CLAUDE_CODE_OAUTH_TOKEN,
    claudeBin: e.CLAUDE_BIN,
    port: e.CLAUDE_MCP_PORT,
    dbPath: e.CLAUDE_MCP_DB_PATH,
    maxDepth: e.CLAUDE_MCP_MAX_DEPTH,
    logLevel: e.LOG_LEVEL,
  };
}

export function loadProjects(): ProjectRegistry {
  let raw: string;
  try {
    raw = readFileSync(PROJECTS_PATH, 'utf8');
  } catch {
    throw new Error(`projects.json not found at ${PROJECTS_PATH}. Copy projects.example.json to projects.json.`);
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`projects.json is not valid JSON`);
  }

  const parsed = projectSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error(`projects.json schema error: ${parsed.error.message}`);
  }
  return parsed.data;
}

let _projects: ProjectRegistry | null = null;

export function getProjects(): ProjectRegistry {
  if (!_projects) {
    _projects = loadProjects();
  }
  return _projects;
}

export function reloadProjects(): void {
  try {
    _projects = loadProjects();
    log.info({ count: Object.keys(_projects).length }, 'projects reloaded');
  } catch (err) {
    log.error({ err }, 'failed to reload projects.json — keeping previous registry');
  }
}

export function getProject(name: string): { path: string; defaultBranch: string } | null {
  // Re-read projects on every job submission (cheap, per spec §3.3)
  reloadProjects();
  return _projects?.[name] ?? null;
}
