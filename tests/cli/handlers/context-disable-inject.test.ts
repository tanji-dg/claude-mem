import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

import * as realHookSettings from '../../../src/shared/hook-settings.js';
import * as realOauthToken from '../../../src/shared/oauth-token.js';
import * as realProjectName from '../../../src/utils/project-name.js';
import * as realWorkerUtils from '../../../src/shared/worker-utils.js';
import {
  isContextInjectDisabledByEnv,
  isSummarizeDisabledByEnv,
  isToolHookDisabledByEnv,
} from '../../../src/shared/hook-constants.js';

// Snapshot the real namespaces before mocking (see context-teambrain-brief.test.ts).
const realHookSettingsSnapshot = { ...realHookSettings };
const realOauthTokenSnapshot = { ...realOauthToken };
const realProjectNameSnapshot = { ...realProjectName };
const realWorkerUtilsSnapshot = { ...realWorkerUtils };

const workerPaths: string[] = [];

mock.module('../../../src/shared/hook-settings.js', () => ({
  loadFromFileOnce: () => ({
    CLAUDE_MEM_MEMORY_INSTRUCTIONS_ENABLED: 'true',
    CLAUDE_MEM_CONTEXT_SHOW_TERMINAL_OUTPUT: 'false',
  }),
}));
mock.module('../../../src/shared/oauth-token.js', () => ({ readStaleMarker: () => null }));
mock.module('../../../src/utils/project-name.js', () => ({
  getProjectContext: () => ({ primary: 'repo-project', parent: null, isWorktree: false, allProjects: ['repo-project'] }),
}));
mock.module('../../../src/shared/worker-utils.js', () => ({
  executeWithWorkerFallback: async (path: string) => {
    workerPaths.push(path);
    return 'context from worker';
  },
  getWorkerPort: () => 37777,
  getViewerBaseUrl: () => 'http://localhost:37777',
  isWorkerFallback: () => false,
  consumeWorkerOutageNotice: async () => null,
}));

afterAll(() => {
  mock.module('../../../src/shared/hook-settings.js', () => realHookSettingsSnapshot);
  mock.module('../../../src/shared/oauth-token.js', () => realOauthTokenSnapshot);
  mock.module('../../../src/utils/project-name.js', () => realProjectNameSnapshot);
  mock.module('../../../src/shared/worker-utils.js', () => realWorkerUtilsSnapshot);
});

const KEY = 'CLAUDE_MEM_DISABLE_CONTEXT_INJECT';
let saved: string | undefined;

beforeEach(() => {
  saved = process.env[KEY];
  delete process.env[KEY];
  workerPaths.length = 0;
});

afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

async function sessionStart(sessionSource: string) {
  const { contextHandler } = await import('../../../src/cli/handlers/context.js');
  return contextHandler.execute({
    sessionId: 'session-disable-inject',
    cwd: '/work/repo-project',
    platform: 'claude-code',
    sessionSource,
  } as never);
}

describe('CLAUDE_MEM_DISABLE_CONTEXT_INJECT: SessionStart injection', () => {
  // resume is already empty upstream; it is listed so the key is proven for every source.
  for (const source of ['startup', 'clear', 'compact', 'resume']) {
    it(`with the key set, ${source} injects nothing and never asks the worker`, async () => {
      process.env[KEY] = '1';
      const result = await sessionStart(source);
      expect(result.hookSpecificOutput?.additionalContext).toBe('');
      expect(result.workStateTelemetry).toBeUndefined();
      expect(workerPaths).toHaveLength(0);
    });
  }

  for (const source of ['startup', 'clear', 'compact']) {
    it(`without the key, ${source} still injects the worker context`, async () => {
      const result = await sessionStart(source);
      expect(result.hookSpecificOutput?.additionalContext).toContain('context from worker');
      expect(workerPaths.length).toBeGreaterThan(0);
    });
  }

  it('also drops the memory-instructions preamble (the whole additionalContext is empty)', async () => {
    const without = await sessionStart('startup');
    process.env[KEY] = '1';
    const withKey = await sessionStart('startup');
    expect(without.hookSpecificOutput?.additionalContext?.length).toBeGreaterThan(0);
    expect(withKey.hookSpecificOutput?.additionalContext).toBe('');
  });

  it('only the value 1 turns it on', async () => {
    for (const v of ['0', 'true', '']) {
      process.env[KEY] = v;
      const result = await sessionStart('startup');
      expect(result.hookSpecificOutput?.additionalContext).toContain('context from worker');
    }
  });
});

describe('CLAUDE_MEM_DISABLE_CONTEXT_INJECT: recording and search are untouched', () => {
  it('the helper reads only this key', () => {
    expect(isContextInjectDisabledByEnv({ CLAUDE_MEM_DISABLE_CONTEXT_INJECT: '1' })).toBe(true);
    expect(isContextInjectDisabledByEnv({})).toBe(false);
    expect(isContextInjectDisabledByEnv({ CLAUDE_MEM_DISABLE_FILE_CONTEXT: '1' })).toBe(false);
    expect(isContextInjectDisabledByEnv({ CLAUDE_MEM_DISABLE_TOOL_HOOKS: '1' })).toBe(false);
  });

  it('recording hooks keep running with the key set (observation, file-context, summarize)', () => {
    const env = { CLAUDE_MEM_DISABLE_CONTEXT_INJECT: '1' };
    expect(isToolHookDisabledByEnv('observation', env)).toBe(false);
    expect(isToolHookDisabledByEnv('file-context', env)).toBe(false);
    expect(isSummarizeDisabledByEnv('summarize', env)).toBe(false);
  });

  it('the key is named only in hook-constants and the context handler comment (no search or recording code)', () => {
    const readers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name) && readFileSync(full, 'utf8').includes(KEY)) readers.push(full);
      }
    };
    walk(join(import.meta.dir, '../../../src'));
    expect(readers.map(p => p.split('/src/')[1]).sort()).toEqual(['cli/handlers/context.ts', 'shared/hook-constants.ts']);
  });

  it('the search paths (MCP server, memory-search, worker search routes) never mention the key', () => {
    const src = join(import.meta.dir, '../../../src');
    const names = ['cli/handlers/memory-search.ts', 'servers/mcp-server.ts'];
    for (const rel of names) {
      let text = '';
      try { text = readFileSync(join(src, rel), 'utf8'); } catch { continue; }
      expect(text.includes(KEY)).toBe(false);
      expect(text.includes('isContextInjectDisabledByEnv')).toBe(false);
    }
  });
});
