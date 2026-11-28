// E2E sync keeps the self-hosted hub token and prompts off cmem.ai: hosted intent and focus shares are off.
import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { WorkViewRoutes } from '../../../../src/services/worker/http/routes/WorkViewRoutes.js';
import { SetupScan } from '../../../../src/services/prompt-import/setup-scan.js';
import { SessionStore } from '../../../../src/services/sqlite/SessionStore.js';

const FIXTURE_HOME = join(import.meta.dir, '..', '..', '..', 'fixtures', 'prompt-import', 'home');
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function listen(routes: WorkViewRoutes): Promise<{ server: Server; origin: string }> {
  const app = express();
  app.use(express.json());
  routes.setupRoutes(app);
  const server = await new Promise<Server>(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test port');
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

const writeE2ESettings = (directory: string) => {
  const path = join(directory, 'settings.json');
  writeFileSync(path, JSON.stringify({ CLAUDE_MEM_CLOUD_SYNC_E2E: 'true' }));
  return path;
};

const sourceDatabase = (directory: string) => {
  const databasePath = join(directory, 'source.db');
  const source = new Database(databasePath);
  source.exec('CREATE TABLE work_state_entries (id INTEGER PRIMARY KEY, project TEXT, list_name TEXT, fields TEXT, created_at_epoch INTEGER)');
  source.close();
  return databasePath;
};

describe('end-to-end sync gates cmem.ai planes', () => {
  it('refuses focus shares and names the end-to-end reason', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'work-view-e2e-focus-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = sourceDatabase(directory);
    const routes = new WorkViewRoutes({ databasePath, reviewPath: join(directory, 'review.db'), humanCopy: null, ledgerDir: null,
      settingsPath: writeE2ESettings(directory), setupStatePath: join(directory, 'setup-state.json') });
    const { server, origin } = await listen(routes);
    cleanup.push(() => routes.close());
    cleanup.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));

    const listed = await (await fetch(`${origin}/api/work-view/focus/shares`)).json() as { connected: boolean; shares: unknown; unavailableReason?: string };
    expect(listed.connected).toBe(false);
    expect(listed.shares).toEqual({});
    expect(listed.unavailableReason).toContain('end-to-end encryption');
    const refused = await fetch(`${origin}/api/work-view/focus/share`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ focusAreaId: 'area-1' }) });
    expect(refused.status).toBe(503);
    expect((await refused.json() as { error: string }).error).toContain('end-to-end encryption');
  });

  it('finishes setup locally with the end-to-end reason instead of uploading prompts', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'work-view-e2e-hosted-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = join(directory, 'claude-mem.db');
    const store = new SessionStore(databasePath);
    cleanup.push(() => store.close());
    const setupScan = new SetupScan({ getStore: () => store, progressIntervalMs: 0,
      now: () => Date.parse('2026-10-10T00:00:00.000Z'),
      scanOptions: { homeDirectory: FIXTURE_HOME, resolveProject: () => 'fixture' } });
    const routes = new WorkViewRoutes({ databasePath, reviewPath: join(directory, 'review.db'), humanCopy: null,
      ledgerDir: join(directory, 'work-view'), setupScan, autoRefresh: null, homeProject: 'home',
      appendWorkStateEntry: entry => store.appendWorkStateEntry(entry),
      settingsPath: writeE2ESettings(directory), setupStatePath: join(directory, 'setup-state.json') });
    const { server, origin } = await listen(routes);
    cleanup.push(() => routes.close());
    cleanup.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));

    const realFetch = globalThis.fetch;
    let external = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).startsWith(origin)) external++;
      return realFetch(url as never, init);
    }) as typeof fetch;
    try {
      expect((await fetch(`${origin}/api/setup/scan`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin }, body: '{}' })).status).toBe(202);
      await setupScan.finished();
      expect(setupScan.state().phase).toBe('awaiting-consent');
      const finished = await setupScan.confirmUpload(true);
      expect(finished.phase).toBe('done');
      expect(finished.hostedNotice).toContain('end-to-end encryption');
      expect(external).toBe(0);
    } finally { globalThis.fetch = realFetch; }
  });
});
