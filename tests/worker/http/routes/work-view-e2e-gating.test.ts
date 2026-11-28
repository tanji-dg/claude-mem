// E2E sync keeps the self-hosted hub token and prompts off cmem.ai: hosted intent and focus shares are off.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { WorkViewRoutes } from '../../../../src/services/worker/http/routes/WorkViewRoutes.js';
import { SetupScan } from '../../../../src/services/prompt-import/setup-scan.js';
import { SessionStore } from '../../../../src/services/sqlite/SessionStore.js';
import { E2E_HISTORY_IMPORT_REFUSAL, HistoryImport, historyImportToken } from '../../../../src/services/setup/history-import.js';
import { E2E_FOCUS_SHARE_REFUSAL, FocusShares, focusShareCredentials } from '../../../../src/services/work-view/focus-share.js';
import { E2E_HOSTED_NOTICE, hostedIntentCredentials } from '../../../../src/services/work-view/hosted-intent.js';

const FIXTURE_HOME = join(import.meta.dir, '..', '..', '..', 'fixtures', 'prompt-import', 'home');
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
beforeEach(() => { delete process.env.CLAUDE_MEM_CLOUD_SYNC_E2E_KEY; });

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

describe('end-to-end sync credential closures', () => {
  const e2eDirectory = () => {
    const directory = mkdtempSync(join(tmpdir(), 'work-view-e2e-credentials-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    return { directory, settingsPath: writeE2ESettings(directory) };
  };

  it('reads the refusal again at each send for the history import, focus shares and hosted setup', () => {
    const { directory, settingsPath } = e2eDirectory();
    expect(() => historyImportToken(settingsPath)).toThrow(E2E_HISTORY_IMPORT_REFUSAL);
    expect(() => focusShareCredentials(settingsPath)).toThrow(E2E_FOCUS_SHARE_REFUSAL);

    const hosted = (() => { try { hostedIntentCredentials(settingsPath); return null; } catch (error) { return error; } })();
    expect(hosted).toBeInstanceOf(Error);
    expect((hosted as Error).message).toBe(E2E_HOSTED_NOTICE);
    expect((hosted as { hostedNotice?: string }).hostedNotice).toBe(E2E_HOSTED_NOTICE);

    // A settings file that is not end-to-end still yields the normal credential read.
    const plain = join(directory, 'plain.json');
    writeFileSync(plain, JSON.stringify({ CLAUDE_MEM_CLOUD_SYNC_TOKEN: ' token ', CLAUDE_MEM_CLOUD_SYNC_USER_ID: ' user ' }));
    expect(historyImportToken(plain)).toBe('token');
    expect(focusShareCredentials(plain)).toEqual({ token: 'token', userId: 'user' });
    expect(hostedIntentCredentials(plain)).toEqual({ token: 'token', userId: 'user' });
  });

  it('sends nothing when a focus share runs after end-to-end sync is turned on', async () => {
    const { directory, settingsPath } = e2eDirectory();
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error('must not be called'); }) as typeof fetch;
    try {
      const shares = new FocusShares({
        origin: 'https://cmem.ai', registryPath: join(directory, 'focus-shares.json'),
        credentials: () => focusShareCredentials(settingsPath),
      });
      expect(shares.connected()).toBe(false);
      await expect(shares.publish('area-1', { title: 'page' })).rejects.toThrow(E2E_FOCUS_SHARE_REFUSAL);
      expect(calls).toBe(0);
    } finally { globalThis.fetch = realFetch; }
  });

  it('refuses the history import route with the end-to-end reason and starts nothing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'work-view-e2e-import-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const settingsPath = writeE2ESettings(directory);
    const setupStatePath = join(directory, 'setup-state.json');
    writeFileSync(setupStatePath, JSON.stringify({ status: 'pending',
      choice: { branch: 'go', memoryBilling: 'existing', chosenAt: '2026-01-01T00:00:00.000Z' } }));
    let requests = 0;
    const historyImport = new HistoryImport({
      openDatabase: () => { throw new Error('the import must not start'); },
      origin: () => 'https://cmem.ai',
      token: () => historyImportToken(settingsPath),
      fetch: (async () => { requests++; throw new Error('must not be called'); }) as unknown as typeof fetch,
    });
    const routes = new WorkViewRoutes({ databasePath: join(directory, 'source.db'), reviewPath: join(directory, 'review.db'),
      humanCopy: null, ledgerDir: null, historyImport, settingsPath, setupStatePath });
    const { server, origin } = await listen(routes);
    cleanup.push(() => routes.close());
    cleanup.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));

    const answer = await fetch(`${origin}/api/setup/import`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin }, body: '{}' });
    expect(answer.status).toBe(409);
    expect((await answer.json() as { error: string }).error).toBe(E2E_HISTORY_IMPORT_REFUSAL);
    expect(historyImport.state().state).toBe('idle');
    expect(requests).toBe(0);

    const state = await (await fetch(`${origin}/api/setup/state`)).json() as { historyImportUnavailableReason?: string };
    expect(state.historyImportUnavailableReason).toBe(E2E_HISTORY_IMPORT_REFUSAL);
  });
});
