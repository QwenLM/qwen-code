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
import {
  compareSessionStorageOrder,
  SessionService,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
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
  options: {
    sessionId?: string;
    createdAt?: string;
    mtimeMs?: number;
    prompt?: string;
  } = {},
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
      message: {
        role: 'user',
        parts: [{ text: options.prompt ?? `prompt ${sessionId}` }],
      },
      cwd: workspaceCwd,
    })}\n`,
  );
  if (options.mtimeMs !== undefined) {
    const dt = new Date(options.mtimeMs);
    await fs.utimes(filePath, dt, dt);
  }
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
  options: { mtime?: number } = {},
): SessionListItem {
  return {
    sessionId: fileId,
    cwd: workspaceCwd,
    startTime: isoMinute(1),
    mtime: options.mtime ?? Date.UTC(2026, 5, 1, 0, 1),
    prompt: `prompt ${fileId}`,
    filePath: path.join(chatsDirPath(), `${fileId}.jsonl`),
    isArchived: false,
  };
}

describe('incremental catalog ordering and unchanged row sidecar reuse', () => {
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-incremental-order-'));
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
    await fs.rm(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'darwin')(
    'matches full compareStorageMeta sort 100% across in-place updates, moves, equal-mtime ties, deletes, creates, small/large batches, non-canonical filenames, and pagination',
    async () => {
      const watch = installControlledWatch();
      const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);
      const diskState = new Map<
        string,
        { mtimeMs: number; fileName: string }
      >();

      const writeAndTrack = async (
        fileId: string,
        mtimeMs: number,
        sessionId = fileId,
      ) => {
        await writeTranscript(fileId, {
          sessionId,
          createdAt: isoMinute(1),
          mtimeMs,
          prompt: `p-${sessionId}-${mtimeMs}`,
        });
        diskState.set(sessionId, { mtimeMs, fileName: `${fileId}.jsonl` });
      };

      const deleteAndTrack = async (fileId: string, sessionId = fileId) => {
        await fs.unlink(path.join(chatsDirPath(), `${fileId}.jsonl`));
        diskState.delete(sessionId);
      };

      const expectedSortedIds = (): string[] =>
        [...diskState.entries()]
          .sort((a, b) =>
            compareSessionStorageOrder(
              { mtime: a[1].mtimeMs, name: a[1].fileName },
              { mtime: b[1].mtimeMs, name: b[1].fileName },
            ),
          )
          .map(([id]) => id);

      for (let i = 1; i <= 29; i += 1) {
        const mtimeMs = baseMs + Math.floor(i / 3) * 10_000;
        await writeAndTrack(makeId(i), mtimeMs);
      }
      const nonCanonFileId = 'ABCDEF00-0000-4000-8000-000000000099';
      const nonCanonSessionId = 'abcdef00-0000-4000-8000-000000000099';
      await writeAndTrack(nonCanonFileId, baseMs + 50_000, nonCanonSessionId);

      const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
      const { bridge } = bridgeFor();

      const assertFullOrderMatches = async () => {
        const res = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { size: 100 },
          { runtimeBaseDir },
        );
        expect(res.sessions.map((s) => s.sessionId)).toEqual(
          expectedSortedIds(),
        );
        expect(listSpy).toHaveBeenCalledTimes(1);
      };

      await assertFullOrderMatches();

      // Step 1: Single hot update staying at index 0 (in-place fast path).
      const currentTop = expectedSortedIds()[0]!;
      await writeAndTrack(currentTop, baseMs + 200_000);
      watch.emit(`${currentTop}.jsonl`);
      await assertFullOrderMatches();

      // Step 2: Mid-list update whose mtime stays between neighbors (in-place).
      await writeAndTrack(makeId(15), baseMs + 50_001);
      watch.emit(`${makeId(15)}.jsonl`);
      await assertFullOrderMatches();

      // Step 3: Move tail item to top, then back into an equal-mtime tie group.
      await writeAndTrack(makeId(1), baseMs + 300_000);
      watch.emit(`${makeId(1)}.jsonl`);
      await assertFullOrderMatches();

      await writeAndTrack(makeId(1), baseMs + 40_000);
      watch.emit(`${makeId(1)}.jsonl`);
      await assertFullOrderMatches();

      // Step 4: Single delete and single create into an equal-mtime tie group.
      await deleteAndTrack(makeId(2));
      watch.emit(`${makeId(2)}.jsonl`);
      await assertFullOrderMatches();

      await writeAndTrack(makeId(40), baseMs + 40_000);
      watch.emit(`${makeId(40)}.jsonl`);
      await assertFullOrderMatches();

      // Step 5: Small mixed batch (3 deletes + 3 updates + 3 creates = 6 inserted <= 16).
      for (const delId of [makeId(3), makeId(4), makeId(5)]) {
        await deleteAndTrack(delId);
        watch.emit(`${delId}.jsonl`);
      }
      await writeAndTrack(makeId(6), baseMs + 250_000);
      await writeAndTrack(makeId(7), baseMs + 40_000);
      await writeAndTrack(makeId(8), baseMs + 1_000);
      for (const id of [makeId(6), makeId(7), makeId(8)]) {
        watch.emit(`${id}.jsonl`);
      }
      for (const [n, mtime] of [
        [41, baseMs + 40_000],
        [42, baseMs + 400_000],
        [43, baseMs + 500],
      ] as const) {
        await writeAndTrack(makeId(n), mtime);
        watch.emit(`${makeId(n)}.jsonl`);
      }
      await assertFullOrderMatches();

      // Step 6: Update and delete the non-canonical physical filename session.
      await writeAndTrack(nonCanonFileId, baseMs + 500_000, nonCanonSessionId);
      watch.emit(`${nonCanonFileId}.jsonl`);
      await assertFullOrderMatches();

      await deleteAndTrack(nonCanonFileId, nonCanonSessionId);
      watch.emit(`${nonCanonFileId}.jsonl`);
      await assertFullOrderMatches();

      // Step 7: Large batch (> 16 inserted -> full sort fallback within incremental refresh).
      for (let i = 50; i < 68; i += 1) {
        const mtime = baseMs + ((i * 13) % 7) * 50_000 + 15_000;
        await writeAndTrack(makeId(i), mtime);
        watch.emit(`${makeId(i)}.jsonl`);
      }
      await assertFullOrderMatches();

      // Step 8: Walk default storage pagination end-to-end with size=7.
      const paged: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { size: 7, ...(cursor !== undefined ? { cursor } : {}) },
          { runtimeBaseDir },
        );
        paged.push(...page.sessions.map((s) => s.sessionId));
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      expect(paged).toEqual(expectedSortedIds());
      expect(listSpy).toHaveBeenCalledTimes(1);
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'reuses persistedSidecarLoads for unchanged rows across single-file incremental refresh while still honoring onSidecarDirty',
    async () => {
      const sDirty = makeId(301);
      const sClean1 = makeId(302);
      const sClean2 = makeId(303);
      const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);

      for (const [idx, sid] of [sDirty, sClean1, sClean2].entries()) {
        await writeTranscript(sid, {
          createdAt: isoMinute(idx + 1),
          mtimeMs: baseMs + (idx + 1) * 10_000,
        });
        await fs.writeFile(
          path.join(chatsDirPath(), `${sid}.artifacts.json`),
          JSON.stringify({
            version: 1,
            artifactCount: idx + 2,
            updatedAt: isoMinute(idx + 1),
          }),
        );
      }

      const watch = installControlledWatch();
      const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
      const artifactPathSpy = vi.spyOn(
        SessionService.prototype,
        'getArtifactSummaryPathForArchiveState',
      );
      const prPathSpy = vi.spyOn(
        SessionService.prototype,
        'getPrSessionPathForArchiveState',
      );
      const { bridge } = bridgeFor();

      const initial = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 10 },
        { runtimeBaseDir },
      );
      expect(initial.sessions).toHaveLength(3);
      expect(artifactPathSpy.mock.calls.map(([id]) => id).sort()).toEqual(
        [sDirty, sClean1, sClean2].sort(),
      );
      expect(prPathSpy.mock.calls.map(([id]) => id).sort()).toEqual(
        [sDirty, sClean1, sClean2].sort(),
      );

      // Update only sDirty.jsonl -> incremental refresh keeps unchanged row
      // summary references so persistedSidecarLoads stays warm for sClean1/sClean2.
      artifactPathSpy.mockClear();
      prPathSpy.mockClear();
      await writeTranscript(sDirty, {
        createdAt: isoMinute(1),
        mtimeMs: baseMs + 100_000,
        prompt: 'updated dirty row',
      });
      watch.emit(`${sDirty}.jsonl`);

      const afterRefresh = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 10 },
        { runtimeBaseDir },
      );
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(artifactPathSpy.mock.calls.map(([id]) => id)).toEqual([sDirty]);
      expect(prPathSpy.mock.calls.map(([id]) => id)).toEqual([sDirty]);
      expect(
        afterRefresh.sessions.find((s) => s.sessionId === sClean1)
          ?.artifactCount,
      ).toBe(3);
      expect(
        afterRefresh.sessions.find((s) => s.sessionId === sClean2)
          ?.artifactCount,
      ).toBe(4);

      // Targeted row-sidecar write on sClean1 still invalidates only sClean1.
      artifactPathSpy.mockClear();
      prPathSpy.mockClear();
      await fs.writeFile(
        path.join(chatsDirPath(), `${sClean1}.artifacts.json`),
        JSON.stringify({
          version: 1,
          artifactCount: 9,
          updatedAt: isoMinute(20),
        }),
      );
      watch.emit(`${sClean1}.artifacts.json`);

      const afterSidecarDirty = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 10 },
        { runtimeBaseDir },
      );
      expect(artifactPathSpy.mock.calls.map(([id]) => id)).toEqual([sClean1]);
      expect(prPathSpy.mock.calls.map(([id]) => id)).toEqual([sClean1]);
      expect(
        afterSidecarDirty.sessions.find((s) => s.sessionId === sClean1)
          ?.artifactCount,
      ).toBe(9);
      expect(
        afterSidecarDirty.sessions.find((s) => s.sessionId === sClean2)
          ?.artifactCount,
      ).toBe(4);
    },
  );

  it('normalizes out-of-order cold scan output so default listing stays ordered by compareStorageMeta', async () => {
    const s1 = makeId(401);
    const s2 = makeId(402);
    const s3 = makeId(403);
    const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);

    vi.spyOn(SessionService.prototype, 'listSessions').mockResolvedValue({
      items: [
        makeCatalogItem(s1, { mtime: baseMs + 10_000 }),
        makeCatalogItem(s3, { mtime: baseMs + 20_000 }),
        makeCatalogItem(s2, { mtime: baseMs + 20_000 }),
      ],
      hasMore: false,
    });
    const { bridge } = bridgeFor();
    const res = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 10 },
      { runtimeBaseDir, mergeLive: false },
    );
    expect(res.sessions.map((s) => s.sessionId)).toEqual([s2, s3, s1]);
  });
});
