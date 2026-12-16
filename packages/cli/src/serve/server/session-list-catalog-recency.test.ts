/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsSync, { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import type { SessionListItem } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { resolveSessionScanner } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  clearPersistedSessionListCacheForTest,
  invalidateWorkspaceSessionListCache,
  listWorkspaceSessionsForResponse,
  reconcileWorkspaceSessionListCache,
} from './session-list.js';

vi.mock('@qwen-code/native', () => ({
  isNativePackageAvailable: vi.fn(() => false),
  openWriteStream: vi.fn(),
  scrapeNative: vi.fn(() => null),
  execNativeBinary: vi.fn(),
}));

let root: string;
let runtimeBaseDir: string;
let workspaceCwd: string;

const makeId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const isoMinute = (minute: number) =>
  new Date(Date.UTC(2026, 5, 1, 0, minute)).toISOString();
const chatsDirPath = () =>
  path.join(new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(), 'chats');

async function writeTranscript(
  fileId: string,
  options: { sessionId?: string; createdAt?: string; mtimeMs?: number } = {},
): Promise<void> {
  const sessionId = options.sessionId ?? fileId;
  const createdAt = options.createdAt ?? isoMinute(1);
  const filePath = path.join(chatsDirPath(), `${fileId}.jsonl`);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(
    filePath,
    `${JSON.stringify({
      type: 'user',
      uuid: `${sessionId}-u1`,
      parentUuid: null,
      sessionId,
      timestamp: createdAt,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: `prompt ${sessionId}` }] },
      cwd: workspaceCwd,
    })}\n`,
  );
  if (options.mtimeMs !== undefined) {
    const dt = new Date(options.mtimeMs);
    await fs.utimes(filePath, dt, dt);
  }
}

async function writeRecencySidecar(
  sessionId: string,
  recencyAt: string,
): Promise<string> {
  const sidecarPath = path.join(chatsDirPath(), `${sessionId}.recency.json`);
  await fs.mkdir(path.dirname(sidecarPath), { recursive: true });
  await fs.writeFile(sidecarPath, JSON.stringify({ version: 1, recencyAt }));
  return sidecarPath;
}

function bridgeFor(live: Array<Partial<BridgeSessionSummary>> = []): {
  bridge: AcpSessionBridge;
} {
  return {
    bridge: {
      listWorkspaceSessions: vi.fn(() => live),
    } as unknown as AcpSessionBridge,
  };
}

function installControlledWatch(): { emit: (filename: string) => void } {
  let listener: fsSync.WatchListener<string> | null = null;
  vi.spyOn(fsSync, 'watch').mockImplementation(((...args: unknown[]) => {
    listener = (
      typeof args[1] === 'function' ? args[1] : args[2]
    ) as fsSync.WatchListener<string>;
    return { on: vi.fn(), close: vi.fn() } as unknown as fsSync.FSWatcher;
  }) as typeof fsSync.watch);
  return {
    emit(filename: string) {
      if (!listener) throw new Error('fs.watch listener was not registered');
      listener('rename', filename);
    },
  };
}

function makeCatalogItem(
  fileId: string,
  options: {
    sessionId?: string;
    startTime?: string;
    mtime?: number;
    recencyAt?: string;
  } = {},
): SessionListItem {
  const sessionId = options.sessionId ?? fileId;
  return {
    sessionId,
    cwd: workspaceCwd,
    startTime: options.startTime ?? isoMinute(1),
    mtime: options.mtime ?? Date.UTC(2026, 5, 1, 0, 1),
    prompt: `prompt ${sessionId}`,
    filePath: path.join(chatsDirPath(), `${fileId}.jsonl`),
    ...(options.recencyAt !== undefined
      ? { recencyAt: options.recencyAt }
      : {}),
    isArchived: false,
  };
}

describe('catalog recency prefill wiring', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const key of [
      'QWEN_DISABLE_RUST_SESSION_SCAN',
      'QWEN_SESSION_SCAN_MIN_FILES',
      'QWEN_SESSION_SCAN_BIN',
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-catalog-recency-'));
    runtimeBaseDir = path.join(root, 'runtime');
    workspaceCwd = path.join(root, 'workspace');
    await fs.mkdir(workspaceCwd, { recursive: true });
    clearPersistedSessionListCacheForTest();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearPersistedSessionListCacheForTest();
    for (const archiveState of ['active', 'archived'] as const) {
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir,
        workspaceCwd,
        archiveStates: [archiveState],
      });
      reconcileWorkspaceSessionListCache({
        runtimeBaseDir,
        workspaceCwd,
        archiveStates: [archiveState],
      });
    }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  it('prefills recencyBySessionId from catalog items with zero sidecar reads while preserving missing fallback and allowSidecarWrite', async () => {
    const sA = makeId(1);
    const sB = makeId(2);
    const sMissing = makeId(3);
    const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);

    await writeTranscript(sA, {
      createdAt: isoMinute(1),
      mtimeMs: baseMs + 10_000,
    });
    await writeTranscript(sB, {
      createdAt: isoMinute(2),
      mtimeMs: baseMs + 20_000,
    });
    await writeTranscript(sMissing, {
      createdAt: isoMinute(15),
      mtimeMs: baseMs + 5_000,
    });

    vi.spyOn(SessionService.prototype, 'listSessions').mockResolvedValue({
      items: [
        makeCatalogItem(sB, {
          startTime: isoMinute(2),
          mtime: baseMs + 20_000,
          recencyAt: isoMinute(10),
        }),
        makeCatalogItem(sA, {
          startTime: isoMinute(1),
          mtime: baseMs + 10_000,
          recencyAt: isoMinute(30),
        }),
        makeCatalogItem(sMissing, {
          startTime: isoMinute(15),
          mtime: baseMs + 5_000,
        }),
      ],
      hasMore: false,
    });
    const readRecency = vi.spyOn(
      SessionService.prototype,
      'getSessionRecencyAt',
    );
    const { bridge } = bridgeFor();

    const ro = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', sortBy: 'recencyAt', size: 10 },
      { runtimeBaseDir, allowSidecarWrite: false },
    );
    expect(ro.sessions.map((s) => [s.sessionId, s.recencyAt])).toEqual([
      [sA, isoMinute(30)],
      [sMissing, isoMinute(15)],
      [sB, isoMinute(10)],
    ]);
    expect(readRecency).toHaveBeenCalledTimes(1);
    expect(readRecency).toHaveBeenCalledWith(
      sMissing,
      'active',
      expect.objectContaining({ allowSidecarWrite: false }),
    );
    const missingSidecar = path.join(
      chatsDirPath(),
      `${sMissing}.recency.json`,
    );
    await expect(fs.stat(missingSidecar)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const rw = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', sortBy: 'recencyAt', size: 10 },
      { runtimeBaseDir, allowSidecarWrite: true },
    );
    expect(rw.sessions.map((s) => s.sessionId)).toEqual([sA, sMissing, sB]);
    expect(readRecency).toHaveBeenCalledTimes(2);
    expect(readRecency.mock.calls[1]?.[0]).toBe(sMissing);
    expect(JSON.parse(await fs.readFile(missingSidecar, 'utf8'))).toMatchObject(
      {
        version: 1,
        recencyAt: isoMinute(15),
      },
    );
  });

  it.skipIf(!resolveSessionScanner())(
    'eliminates Node-side .recency.json reads after a real Rust scan-catalog cold scan',
    async () => {
      const total = 36;
      const missingIndices = new Set([5, 14, 27, 35]);
      const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);
      const expected = new Map<string, string>();

      for (let i = 0; i < total; i += 1) {
        const sid = makeId(100 + i);
        const createdAt = new Date(baseMs + i * 60_000).toISOString();
        await writeTranscript(sid, { createdAt, mtimeMs: baseMs + i * 1_000 });
        if (!missingIndices.has(i)) {
          const recencyAt = new Date(
            baseMs + 50_000_000 + ((i * 17) % total) * 60_000,
          ).toISOString();
          await writeRecencySidecar(sid, recencyAt);
          expected.set(sid, recencyAt);
        } else {
          expected.set(sid, createdAt);
        }
      }

      const recencyOpens: string[] = [];
      const realOpen = fs.open.bind(fs);
      vi.spyOn(fs, 'open').mockImplementation(async (targetPath, ...args) => {
        if (String(targetPath).endsWith('.recency.json')) {
          recencyOpens.push(path.basename(String(targetPath)));
        }
        return realOpen(targetPath, ...args);
      });
      const getRecencySpy = vi.spyOn(
        SessionService.prototype,
        'getSessionRecencyAt',
      );
      const { bridge } = bridgeFor();

      const res = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 50 },
        { runtimeBaseDir },
      );

      expect(res.sessions).toHaveLength(total);
      const expectedOrder = [...expected.entries()]
        .sort(
          (a, b) =>
            Date.parse(b[1]) - Date.parse(a[1]) || a[0].localeCompare(b[0]),
        )
        .map(([id]) => id);
      expect(res.sessions.map((s) => s.sessionId)).toEqual(expectedOrder);

      const missingIds = [...missingIndices].map((i) => makeId(100 + i)).sort();
      expect(getRecencySpy).toHaveBeenCalledTimes(missingIds.length);
      expect(getRecencySpy.mock.calls.map(([id]) => id).sort()).toEqual(
        missingIds,
      );
      expect(recencyOpens.sort()).toEqual(
        missingIds.map((id) => `${id}.recency.json`),
      );
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'evicts prefilled recency on watcher events including downward edits and deletions, and skips cache for live sessions',
    async () => {
      const sDown = makeId(201);
      const sDeleted = makeId(202);
      const sLive = makeId(203);
      const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);

      await writeTranscript(sDown, {
        createdAt: isoMinute(1),
        mtimeMs: baseMs + 1_000,
      });
      await writeTranscript(sDeleted, {
        createdAt: isoMinute(2),
        mtimeMs: baseMs + 2_000,
      });
      await writeTranscript(sLive, {
        createdAt: isoMinute(3),
        mtimeMs: baseMs + 3_000,
      });
      await writeRecencySidecar(sDown, isoMinute(40));
      const deletedSidecar = await writeRecencySidecar(sDeleted, isoMinute(30));
      await writeRecencySidecar(sLive, isoMinute(20));

      const watch = installControlledWatch();
      vi.spyOn(SessionService.prototype, 'listSessions').mockResolvedValue({
        items: [
          makeCatalogItem(sLive, {
            startTime: isoMinute(3),
            mtime: baseMs + 3_000,
            recencyAt: isoMinute(20),
          }),
          makeCatalogItem(sDeleted, {
            startTime: isoMinute(2),
            mtime: baseMs + 2_000,
            recencyAt: isoMinute(30),
          }),
          makeCatalogItem(sDown, {
            startTime: isoMinute(1),
            mtime: baseMs + 1_000,
            recencyAt: isoMinute(40),
          }),
        ],
        hasMore: false,
      });
      const readRecency = vi.spyOn(
        SessionService.prototype,
        'getSessionRecencyAt',
      );
      const { bridge } = bridgeFor([
        {
          sessionId: sLive,
          workspaceCwd,
          createdAt: isoMinute(3),
          updatedAt: isoMinute(50),
          recencyAt: isoMinute(50),
          clientCount: 1,
          hasActivePrompt: false,
        },
      ]);

      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 10 },
        { runtimeBaseDir, allowSidecarWrite: false },
      );
      expect(first.sessions.map((s) => [s.sessionId, s.recencyAt])).toEqual([
        [sLive, isoMinute(50)],
        [sDown, isoMinute(40)],
        [sDeleted, isoMinute(30)],
      ]);
      // sLive carries authoritative in-memory recencyAt from the live bridge,
      // so zero disk getSessionRecencyAt calls are needed on warm prefill.
      expect(readRecency).not.toHaveBeenCalled();

      // Rewrite sDown.recency.json to an earlier timestamp: must not stay pinned at 40:00.
      await writeRecencySidecar(sDown, isoMinute(5));
      watch.emit(`${sDown}.recency.json`);

      const afterDown = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 10 },
        { runtimeBaseDir, allowSidecarWrite: false },
      );
      expect(afterDown.sessions.map((s) => [s.sessionId, s.recencyAt])).toEqual(
        [
          [sLive, isoMinute(50)],
          [sDeleted, isoMinute(30)],
          [sDown, isoMinute(5)],
        ],
      );
      expect(readRecency.mock.calls.map(([id]) => id)).toEqual([sDown]);

      // Delete sDeleted.recency.json -> must fall back to createdAt (02:00).
      await fs.unlink(deletedSidecar);
      watch.emit(`${sDeleted}.recency.json`);

      const afterDelete = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 10 },
        { runtimeBaseDir, allowSidecarWrite: false },
      );
      expect(
        afterDelete.sessions.map((s) => [s.sessionId, s.recencyAt]),
      ).toEqual([
        [sLive, isoMinute(50)],
        [sDown, isoMinute(5)],
        [sDeleted, isoMinute(2)],
      ]);
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'evicts mid-scan dirty recency entries, reconcile interrupts, and duplicate-id overrides',
    async () => {
      const sDirty = makeId(251);
      const sClean = makeId(252);
      const sDup = makeId(253);
      const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);

      await writeTranscript(sDirty, {
        createdAt: isoMinute(1),
        mtimeMs: baseMs + 1_000,
      });
      await writeTranscript(sClean, {
        createdAt: isoMinute(2),
        mtimeMs: baseMs + 2_000,
      });
      await writeTranscript(sDup, {
        createdAt: isoMinute(3),
        mtimeMs: baseMs + 3_000,
      });
      await writeRecencySidecar(sDirty, isoMinute(10));
      await writeRecencySidecar(sClean, isoMinute(12));
      await writeRecencySidecar(sDup, isoMinute(8));

      const watch = installControlledWatch();
      let releaseScan: (() => void) | undefined;
      const listSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockImplementationOnce(async () => {
          await new Promise<void>((resolve) => {
            releaseScan = resolve;
          });
          return {
            items: [
              makeCatalogItem(makeId(259), {
                sessionId: sDup,
                startTime: isoMinute(3),
                mtime: baseMs + 4_000,
                recencyAt: isoMinute(55),
              }),
              makeCatalogItem(sDup, {
                startTime: isoMinute(3),
                mtime: baseMs + 3_000,
              }),
              makeCatalogItem(sClean, {
                startTime: isoMinute(2),
                mtime: baseMs + 2_000,
                recencyAt: isoMinute(12),
              }),
              makeCatalogItem(sDirty, {
                startTime: isoMinute(1),
                mtime: baseMs + 1_000,
                recencyAt: isoMinute(10),
              }),
            ],
            hasMore: false,
          };
        });
      const readRecency = vi.spyOn(
        SessionService.prototype,
        'getSessionRecencyAt',
      );
      const { bridge } = bridgeFor();

      const pending = listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 10 },
        { runtimeBaseDir },
      );
      await vi.waitFor(() => expect(releaseScan).toBeDefined());
      await writeRecencySidecar(sDirty, isoMinute(45));
      watch.emit(`${sDirty}.recency.json`);
      releaseScan!();

      const res = await pending;
      expect(res.sessions.map((s) => [s.sessionId, s.recencyAt])).toEqual([
        [sDirty, isoMinute(45)],
        [sClean, isoMinute(12)],
        [sDup, isoMinute(8)],
      ]);
      expect(readRecency.mock.calls.map(([id]) => id).sort()).toEqual(
        [sDirty, sDup].sort(),
      );

      // Reconcile interrupting an in-flight cold scan must also evict targeted prefilled entries.
      clearPersistedSessionListCacheForTest();
      readRecency.mockClear();
      releaseScan = undefined;
      listSpy.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          releaseScan = resolve;
        });
        return {
          items: [
            makeCatalogItem(sClean, {
              startTime: isoMinute(2),
              mtime: baseMs + 2_000,
              recencyAt: isoMinute(12),
            }),
            makeCatalogItem(sDirty, {
              startTime: isoMinute(1),
              mtime: baseMs + 1_000,
              recencyAt: isoMinute(45),
            }),
          ],
          hasMore: false,
        };
      });
      const pendingReconcile = listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 10 },
        { runtimeBaseDir },
      );
      await vi.waitFor(() => expect(releaseScan).toBeDefined());
      await writeRecencySidecar(sDirty, isoMinute(52));
      reconcileWorkspaceSessionListCache({
        runtimeBaseDir,
        workspaceCwd,
        archiveStates: ['active'],
        sessionIds: [sDirty],
      });
      releaseScan!();

      const afterReconcile = await pendingReconcile;
      expect(
        afterReconcile.sessions.map((s) => [s.sessionId, s.recencyAt]),
      ).toEqual([
        [sDirty, isoMinute(52)],
        [sClean, isoMinute(12)],
      ]);
      expect(readRecency.mock.calls.map(([id]) => id)).toEqual([sDirty]);
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'prefills recencyAt on single-file incremental refresh and evicts if dirtied mid-refresh',
    async () => {
      const sA = makeId(261);
      const sB = makeId(262);
      const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);

      await writeTranscript(sA, {
        createdAt: isoMinute(1),
        mtimeMs: baseMs + 1_000,
      });
      await writeTranscript(sB, {
        createdAt: isoMinute(2),
        mtimeMs: baseMs + 2_000,
      });
      await writeRecencySidecar(sA, isoMinute(10));
      await writeRecencySidecar(sB, isoMinute(20));

      const watch = installControlledWatch();
      const listSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockResolvedValue({
          items: [
            makeCatalogItem(sB, {
              startTime: isoMinute(2),
              mtime: baseMs + 2_000,
              recencyAt: isoMinute(20),
            }),
            makeCatalogItem(sA, {
              startTime: isoMinute(1),
              mtime: baseMs + 1_000,
              recencyAt: isoMinute(10),
            }),
          ],
          hasMore: false,
        });
      const readRecency = vi.spyOn(
        SessionService.prototype,
        'getSessionRecencyAt',
      );
      const { bridge } = bridgeFor();

      await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 10 },
        { runtimeBaseDir },
      );
      expect(readRecency).toHaveBeenCalledTimes(0);

      const readItemSpy = vi
        .spyOn(SessionService.prototype, 'readCatalogSessionItem')
        .mockResolvedValueOnce(
          makeCatalogItem(sA, {
            startTime: isoMinute(1),
            mtime: baseMs + 5_000,
            recencyAt: isoMinute(35),
          }),
        );
      watch.emit(`${sA}.jsonl`);
      const afterPrefill = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 10 },
        { runtimeBaseDir },
      );
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(
        afterPrefill.sessions.map((s) => [s.sessionId, s.recencyAt]),
      ).toEqual([
        [sA, isoMinute(35)],
        [sB, isoMinute(20)],
      ]);
      expect(readRecency).toHaveBeenCalledTimes(0);

      let releaseRefresh: (() => void) | undefined;
      readItemSpy.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          releaseRefresh = resolve;
        });
        return makeCatalogItem(sA, {
          startTime: isoMinute(1),
          mtime: baseMs + 6_000,
          recencyAt: isoMinute(36),
        });
      });
      watch.emit(`${sA}.jsonl`);
      const pending = listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 10 },
        { runtimeBaseDir },
      );
      await vi.waitFor(() => expect(releaseRefresh).toBeDefined());
      await writeRecencySidecar(sA, isoMinute(50));
      watch.emit(`${sA}.recency.json`);
      releaseRefresh!();

      const afterRace = await pending;
      expect(afterRace.sessions[0]?.sessionId).toBe(sA);
      expect(afterRace.sessions[0]?.recencyAt).toBe(isoMinute(50));
      expect(readRecency).toHaveBeenCalledTimes(1);
      expect(readRecency.mock.calls[0]?.[0]).toBe(sA);
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'preserves recencyInFlight epoch fencing across incremental catalog refreshes',
    async () => {
      const sDirty = makeId(271);
      const sClean = makeId(272);
      const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);

      await writeTranscript(sDirty, {
        createdAt: isoMinute(1),
        mtimeMs: baseMs + 1_000,
      });
      await writeTranscript(sClean, {
        createdAt: isoMinute(2),
        mtimeMs: baseMs + 2_000,
      });
      await writeRecencySidecar(sDirty, isoMinute(10));
      await writeRecencySidecar(sClean, isoMinute(20));

      const watch = installControlledWatch();
      vi.spyOn(SessionService.prototype, 'listSessions').mockResolvedValue({
        items: [
          makeCatalogItem(sClean, {
            startTime: isoMinute(2),
            mtime: baseMs + 2_000,
          }),
          makeCatalogItem(sDirty, {
            startTime: isoMinute(1),
            mtime: baseMs + 1_000,
            recencyAt: isoMinute(10),
          }),
        ],
        hasMore: false,
      });

      const realGet = SessionService.prototype.getSessionRecencyAt;
      let releaseSlowClean: ((value: string | undefined) => void) | undefined;
      const readRecency = vi
        .spyOn(SessionService.prototype, 'getSessionRecencyAt')
        .mockImplementationOnce(
          (_id, _state, opts) =>
            new Promise((resolve) => {
              releaseSlowClean = (val) => {
                opts?.onSidecarRead?.();
                resolve(val);
              };
            }),
        )
        .mockImplementation(function (this: SessionService, ...args) {
          return realGet.apply(this, args);
        });
      const { bridge } = bridgeFor();

      // Request 1 starts an in-flight recency read for sClean on snapshot S1.
      const req1 = listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 10 },
        { runtimeBaseDir },
      );
      await vi.waitFor(() => expect(releaseSlowClean).toBeDefined());

      // While req1 is pending, sDirty.jsonl triggers an incremental refresh to S2.
      await writeTranscript(sDirty, {
        createdAt: isoMinute(1),
        mtimeMs: baseMs + 9_000,
      });
      watch.emit(`${sDirty}.jsonl`);
      await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { size: 10 },
        { runtimeBaseDir },
      );

      // Now sClean.recency.json advances to 55:00 on S2; shared recencyInFlight
      // must bump sClean's epoch so req1's stale 20:00 result cannot poison S2.
      await writeRecencySidecar(sClean, isoMinute(55));
      watch.emit(`${sClean}.recency.json`);
      releaseSlowClean!(isoMinute(20));
      await req1;

      const fresh = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 10 },
        { runtimeBaseDir },
      );
      expect(
        fresh.sessions.find((s) => s.sessionId === sClean)?.recencyAt,
      ).toBe(isoMinute(55));
      expect(
        readRecency.mock.calls.filter(([id]) => id === sClean).length,
      ).toBeGreaterThanOrEqual(2);
    },
  );

  it('consumes item.recencyAt on the truncated-catalog direct pagination fallback without re-reading sidecars', async () => {
    const sPrefilled = makeId(281);
    const sMissing = makeId(282);
    const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);
    await writeTranscript(sPrefilled, {
      createdAt: isoMinute(1),
      mtimeMs: baseMs + 2_000,
    });
    await writeTranscript(sMissing, {
      createdAt: isoMinute(2),
      mtimeMs: baseMs + 1_000,
    });

    const filler = makeCatalogItem(makeId(999), { mtime: baseMs });
    vi.spyOn(SessionService.prototype, 'listSessions')
      .mockResolvedValueOnce({
        items: Array.from({ length: 50_001 }, () => filler),
        hasMore: true,
        nextCursor: undefined,
      })
      .mockResolvedValueOnce({
        items: [
          makeCatalogItem(sPrefilled, {
            startTime: isoMinute(1),
            mtime: baseMs + 2_000,
            recencyAt: isoMinute(44),
          }),
          makeCatalogItem(sMissing, {
            startTime: isoMinute(2),
            mtime: baseMs + 1_000,
          }),
        ],
        hasMore: false,
      });
    const readRecency = vi.spyOn(
      SessionService.prototype,
      'getSessionRecencyAt',
    );
    const { bridge } = bridgeFor();

    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 10 },
      { runtimeBaseDir, allowSidecarWrite: false },
    );
    expect(page.sessions.map((s) => [s.sessionId, s.recencyAt])).toEqual([
      [sPrefilled, isoMinute(44)],
      [sMissing, isoMinute(2)],
    ]);
    expect(readRecency).toHaveBeenCalledTimes(1);
    expect(readRecency.mock.calls[0]?.[0]).toBe(sMissing);
  });
});
