import 'dotenv/config';
import { existsSync } from 'node:fs';
import { loadConfig, loadProjects, reloadProjects } from './config.js';
import { JobStore } from './jobs.js';
import { createApp } from './server.js';
import { log } from './log.js';

function validateStartup(config: ReturnType<typeof loadConfig>): void {
  if (!existsSync(config.claudeBin)) {
    throw new Error(`CLAUDE_BIN not found at "${config.claudeBin}". Install claude CLI or update CLAUDE_BIN.`);
  }
}

function main(): void {
  const config = loadConfig();

  validateStartup(config);

  const projects = loadProjects();
  log.info({ projects: Object.keys(projects), port: config.port }, 'ClaudeMCP starting');

  const store = new JobStore(config.dbPath);

  process.on('SIGHUP', () => reloadProjects());
  process.on('SIGTERM', () => {
    log.info('received SIGTERM, shutting down');
    store.close();
    process.exit(0);
  });

  const app = createApp(store, config);
  app.listen(config.port, '127.0.0.1', () => {
    log.info({ port: config.port, endpoint: `http://127.0.0.1:${config.port}/mcp` }, 'ClaudeMCP listening');
  });
}

main();
