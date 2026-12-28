/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import { PersistedSessionListCache } from './persisted-session-list-cache.js';

import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';

function createCatalog() {
  const workspaceCwd = fs.mkdtempSync(path.join(tmpdir(), 'title-retries-'));
  const runtimeBaseDir = path.join(workspaceCwd, '.qwen');
  const scope = {
    workspaceCwd,
    runtimeBaseDir,
    archiveState: 'active' as const,
  };
  const service = new SessionService(workspaceCwd, { runtimeBaseDir });
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearPersistedSessionListCacheForTest();
    fs.rmSync(workspaceCwd, { recursive: true, force: true });
  });

  // Force the Node scanner so the fs.open fault also reaches large catalogs.
  vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '100');
  const makeTranscript = (index: number, headless = false) => {
    const sessionId = `bbbbbbbb-cccc-4ddd-8eee-${String(index).padStart(12, '0')}`;
    const file = service.getSessionTranscriptPath(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const record = {
      sessionId,
      uuid: sessionId,
      parentUuid: null,
      cwd: workspaceCwd,
      timestamp: '2026-06-01T00:00:00.000Z',
      ...(headless
        ? { type: 'system', subtype: 'ui_telemetry' }
        : {
            type: 'user',
            message: { role: 'user', parts: [{ text: 'Fallback' }] },
          }),
    };
    fs.writeFileSync(file, JSON.stringify(record) + '\n');
    const title = sessionTitleSidecarPath(path.dirname(file), sessionId);
    expect(writeSessionTitleSidecar(title, `Title ${index}`, 'manual')).toBe(
      true,
    );
    return title;
  };

  return { workspaceCwd, runtimeBaseDir, service, scope, makeTranscript };
}

it('only retries transient title failures and preserves cached titles without hiding new sessions', async () => {
  const { workspaceCwd, runtimeBaseDir, service, makeTranscript } =
    createCatalog();
  const title = makeTranscript(0);
  const lookup = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
  const initial = await listWorkspaceSessionsForResponse(
    undefined,
    workspaceCwd,
    { view: 'organized', size: 20 },
    { runtimeBaseDir },
  );
  expect(initial.sessions[0]?.displayName).toBe('Title 0');

  // Drive the real refresh callback without waiting for a filesystem watcher.
  const refresh = lookup.mock.calls[0]?.[2]?.refreshFiles;
  const cached = await (await lookup.mock.results[0]!.value).promise;
  const cachedId = initial.sessions[0]!.sessionId;
  const transcript = service.getSessionTranscriptPath(cachedId);
  const updated = new Date('2026-06-02T00:00:00.000Z');
  fs.utimesSync(transcript, updated, updated);
  const added = makeTranscript(1);
  const addedId = path.basename(added, '.title.json');
  const open = fs.promises.open.bind(fs.promises);
  let failure: NodeJS.ErrnoException;
  const spy = vi
    .spyOn(fs.promises, 'open')
    .mockImplementation(async (file, ...args) => {
      if (String(file) === title || String(file) === added) throw failure;
      return open(file, ...args);
    });
  const dirty = new Set([
    path.basename(transcript),
    path.basename(title),
    `${addedId}.jsonl`,
  ]);
  const reload = () => refresh!(dirty, cached, new AbortController().signal);
  for (const code of [
    'EIO',
    'ERR_FS_FILE_TOO_LARGE',
    'EACCES',
    'EPERM',
    'ELOOP',
    'EISDIR',
    undefined,
  ]) {
    failure = code
      ? Object.assign(new Error(code), { code })
      : new Error('title unavailable');
    const result = await reload();
    expect(result).not.toHaveProperty('retryFilenames');
    expect(result).toMatchObject({
      sessions: expect.arrayContaining([
        expect.objectContaining({
          sessionId: cachedId,
          updatedAt: updated.toISOString(),
          displayName: 'Title 0',
          titleSource: 'manual',
        }),
        expect.objectContaining({
          sessionId: addedId,
          displayName: 'Fallback',
        }),
      ]),
    });
  }
  for (const code of [
    'EMFILE',
    'ENFILE',
    'EAGAIN',
    'EWOULDBLOCK',
    'EBUSY',
    'EINTR',
  ]) {
    failure = Object.assign(new Error(code), { code });
    expect(await reload()).toMatchObject({
      snapshot: { sessions: [{ displayName: 'Title 0' }] },
      retryFilenames: dirty,
    });
  }
  // Removing a title must clear its cached value, even after a failed read.
  for (const code of ['ENOENT', 'ENOTDIR']) {
    failure = Object.assign(new Error(code), { code });
    expect(await reload()).toMatchObject({
      sessions: [{ displayName: 'Fallback' }, { displayName: 'Fallback' }],
    });
  }
  spy.mockRestore();
  expect(writeSessionTitleSidecar(title, 'Renamed', 'manual')).toBe(true);
  expect(await reload()).toMatchObject({
    sessions: expect.arrayContaining([
      expect.objectContaining({ sessionId: cachedId, displayName: 'Renamed' }),
      expect.objectContaining({ sessionId: addedId, displayName: 'Title 1' }),
    ]),
  });
});

it('keeps a cached title on invalid data and drops it after a real clear', async () => {
  const { workspaceCwd, runtimeBaseDir, makeTranscript } = createCatalog();
  const title = makeTranscript(0);
  const lookup = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
  await listWorkspaceSessionsForResponse(
    undefined,
    workspaceCwd,
    { view: 'organized', size: 20 },
    { runtimeBaseDir },
  );
  const refresh = lookup.mock.calls[0]![2]!.refreshFiles!;
  const cached = await (await lookup.mock.results[0]!.value).promise;
  const reload = () =>
    refresh(
      new Set([path.basename(title)]),
      cached,
      new AbortController().signal,
    );
  const valid = { version: 1, source: 'manual', displayName: 'Name' };
  fs.unlinkSync(title);
  fs.mkdirSync(title);
  const preserved = {
    sessions: [{ displayName: 'Title 0', titleSource: 'manual' }],
  };
  expect(await reload()).toMatchObject(preserved);
  fs.rmdirSync(title);
  for (const data of [
    '{"',
    JSON.stringify({ ...valid, version: 2 }),
    JSON.stringify({ ...valid, source: 'other' }),
    JSON.stringify({ ...valid, displayName: '📐'.repeat(257) }),
  ]) {
    fs.writeFileSync(title, data);
    expect(await reload()).toMatchObject(preserved);
  }
  for (const data of ['', JSON.stringify({ ...valid, displayName: ' ' })]) {
    fs.writeFileSync(title, data);
    expect(await reload()).toMatchObject({
      sessions: [{ displayName: 'Fallback' }],
    });
  }
});

it.each(['unchanged', 'prompt', 'custom_title'])(
  'uses the freshest available label after a sidecar failure (%s)',
  async (change) => {
    const { workspaceCwd, runtimeBaseDir, service, makeTranscript } =
      createCatalog();
    const title = makeTranscript(0, true);
    if (change !== 'custom_title') {
      expect(writeSessionTitleSidecar(title, 'Cached prompt', 'prompt')).toBe(
        true,
      );
    }
    const lookup = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const initial = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', size: 20 },
      { runtimeBaseDir },
    );
    const refresh = lookup.mock.calls[0]![2]!.refreshFiles!;
    const cached = await (await lookup.mock.results[0]!.value).promise;
    const sessionId = initial.sessions[0]!.sessionId;
    const file = service.getSessionTranscriptPath(sessionId);
    if (change !== 'unchanged') {
      fs.appendFileSync(
        file,
        JSON.stringify({
          sessionId,
          uuid: 'cccccccc-cccc-4ddd-8eee-000000000011',
          parentUuid: sessionId,
          cwd: workspaceCwd,
          timestamp: '2026-06-02T00:00:00.000Z',
          ...(change === 'custom_title'
            ? {
                type: 'system',
                subtype: 'custom_title',
                systemPayload: {
                  customTitle: 'New title',
                  titleSource: 'manual',
                },
              }
            : {
                type: 'user',
                message: { role: 'user', parts: [{ text: 'New prompt' }] },
              }),
        }) + '\n',
      );
    }
    const open = fs.promises.open.bind(fs.promises);
    const failure = vi.fn(() =>
      Object.assign(new Error('EIO'), { code: 'EIO' }),
    );
    vi.spyOn(fs.promises, 'open').mockImplementation(
      async (target, ...args) => {
        if (String(target) === title) throw failure();
        return open(target, ...args);
      },
    );
    const result = await refresh(
      new Set([path.basename(file), path.basename(title)]),
      cached,
      new AbortController().signal,
    );
    expect(failure).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      sessions: [
        change === 'custom_title'
          ? { displayName: 'New title', titleSource: 'manual' }
          : {
              displayName: change === 'prompt' ? 'New prompt' : 'Cached prompt',
            },
      ],
    });
  },
);

it.each([
  { count: 65, incremental: true },
  { count: 1, incremental: false },
])(
  'discards a cold scan with $count title retries (incremental: $incremental)',
  async ({ count, incremental }) => {
    const { workspaceCwd, service, scope, makeTranscript } = createCatalog();
    // The one healthy row in a partial result would evict the sibling if cached.
    const cache = new PersistedSessionListCache(60_000, 1);
    onTestFinished(() => cache.clear());
    const scan = vi.fn(async () => {
      const page = await service.listSessions({ forCatalog: true, size: 100 });
      return {
        sessions: page.items.map((item) => ({
          sessionId: item.sessionId,
          workspaceCwd,
          createdAt: item.startTime,
          displayName: item.customTitle,
          clientCount: 0,
          hasActivePrompt: false,
        })),
        retryFilenames: new Set(page.retryFilenames),
        truncated: false,
        scanPages: 1,
        scanDurationMs: 0,
      };
    });

    makeTranscript(0);
    const sibling = {
      ...scope,
      workspaceCwd: path.join(workspaceCwd, 'sibling'),
    };
    const healthy = await scan();
    await (
      await cache.lookup(sibling, async () => healthy)
    ).promise;
    scan.mockClear();

    const failing = new Set(
      Array.from({ length: count }, (_, i) => makeTranscript(i + 1)),
    );
    const open = fs.promises.open.bind(fs.promises);
    const spy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (file, ...args) => {
        if (failing.has(String(file))) {
          throw Object.assign(new Error('Too many open files'), {
            code: 'EMFILE',
          });
        }
        return open(file, ...args);
      });
    const refreshFiles = vi.fn(async () => undefined);
    const options = incremental ? { refreshFiles } : {};
    const cold = await (await cache.lookup(scope, scan, options)).promise;
    expect(cold.sessions).toHaveLength(1);
    expect(cold.retryFilenames?.size).toBe(count);
    expect(cache.getSnapshotContentVersion(cold)).toBeUndefined();
    expect((await cache.lookup(sibling, async () => healthy)).status).toBe(
      'cache_hit',
    );

    spy.mockRestore();
    const next = await cache.lookup(scope, scan, options);
    expect(next.status).toBe('scan');
    const restored = await next.promise;
    expect(scan).toHaveBeenCalledTimes(2);
    expect(refreshFiles).not.toHaveBeenCalled();
    expect(restored.sessions.map((item) => item.displayName).sort()).toEqual(
      Array.from({ length: count + 1 }, (_, i) => `Title ${i}`).sort(),
    );
  },
);
