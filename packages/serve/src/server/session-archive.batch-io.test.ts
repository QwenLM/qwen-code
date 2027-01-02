/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSessionArchived,
  readArchiveMetadataMap,
  recordSessionArchived,
} from '@qwen-code/qwen-code-core/services/session-archive-metadata.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';
import * as cleanup from './worktree-orphan-cleanup.js';

const fsObserver = vi.hoisted(() => ({
  enabled: false,
  appendFiles: [] as string[],
  readdirs: [] as string[],
  beforeAccess: undefined as (() => Promise<void>) | undefined,
  onAccess: undefined as (() => void) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: (async (...args: Parameters<typeof actual.access>) => {
      if (fsObserver.enabled) {
        fsObserver.onAccess?.();
        await fsObserver.beforeAccess?.();
      }
      return actual.access(...args);
    }) as typeof actual.access,
    appendFile: ((...args: Parameters<typeof actual.appendFile>) => {
      if (fsObserver.enabled) {
        fsObserver.appendFiles.push(String(args[0]));
      }
      return actual.appendFile(...args);
    }) as typeof actual.appendFile,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      if (fsObserver.enabled) fsObserver.readdirs.push(String(args[0]));
      return actual.readdir(...args);
    }) as typeof actual.readdir,
  };
});

function writeTranscriptFile(
  filePath: string,
  sessionId: string,
  cwd: string,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({
      uuid: `u-${sessionId}`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-11-25T10:00:00.000Z',
      type: 'user',
      cwd,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    })}\n`,
    'utf8',
  );
}

function writeMinimalTranscript(
  workspaceDir: string,
  sessionId: string,
  state: 'active' | 'archived' = 'active',
): string {
  const service = new SessionService(workspaceDir);
  const dir = service.getChatsDirForArchiveState(state);
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  writeTranscriptFile(filePath, sessionId, workspaceDir);
  return filePath;
}

describe('deleteDaemonSessions batch I/O and shared sidecar index', () => {
  let runtimeDir: string;
  let workspaceDir: string;
  let prevQwenHome: string | undefined;
  const extraRoots: string[] = [];

  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-daem-batch-rt-'));
    workspaceDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-daem-batch-ws-'),
    );
    prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = runtimeDir;
    fsObserver.enabled = false;
    fsObserver.appendFiles = [];
    fsObserver.readdirs = [];
    fsObserver.beforeAccess = undefined;
    fsObserver.onAccess = undefined;
  });

  afterEach(() => {
    fsObserver.enabled = false;
    fsObserver.beforeAccess = undefined;
    fsObserver.onAccess = undefined;
    vi.restoreAllMocks();
    if (prevQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = prevQwenHome;
    }
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    for (const root of extraRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips worktree sidecar indexing and sync readdirSync on non-worktree batch deletes', async () => {
    const service = new SessionService(workspaceDir);
    const activeDir = service.getChatsDirForArchiveState('active');
    const archivedDir = service.getChatsDirForArchiveState('archived');
    fs.mkdirSync(archivedDir, { recursive: true });

    const ids = Array.from({ length: 6 }, () => randomUUID());
    for (let i = 0; i < ids.length; i++) {
      const state = i < 3 ? 'active' : 'archived';
      writeMinimalTranscript(workspaceDir, ids[i]!, state);
      const dir = state === 'active' ? activeDir : archivedDir;
      fs.writeFileSync(path.join(dir, `${ids[i]!}.title.json`), '{}');
      fs.writeFileSync(path.join(dir, `${ids[i]!}.pr.json`), '{}');
      if (state === 'archived') {
        await recordSessionArchived(archivedDir, ids[i]!, {
          archivedAt: '2026-11-25T10:00:00.000Z',
        });
      }
    }

    const buildIndexSpy = vi.spyOn(cleanup, 'buildWorktreeSidecarIndex');
    const readdirSyncSpy = vi.spyOn(fs, 'readdirSync');
    const nodeFsReaddirSpy = vi.spyOn(fs.promises, 'readdir');

    const result = await deleteDaemonSessions({
      sessionIds: ids,
      service,
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
      },
      coordinator: new SessionArchiveCoordinator(),
      runtimeWorkspaceCwd: workspaceDir,
    });

    expect(result).toEqual({
      removed: ids,
      notFound: [],
      errors: [],
    });
    expect(buildIndexSpy).not.toHaveBeenCalled();
    expect(readdirSyncSpy).not.toHaveBeenCalled();
    // Constant O(1) across N=6 sessions: 1 shared snapshot-index scan in
    // batchCleanup instead of N synchronous readdirSync scans.
    const activeReaddirs = nodeFsReaddirSpy.mock.calls.filter(
      ([dir]) => path.resolve(String(dir)) === path.resolve(activeDir),
    );
    expect(activeReaddirs).toHaveLength(1);
    expect((await readArchiveMetadataMap(archivedDir)).size).toBe(0);
  });

  it('reuses one WorktreeSidecarIndex for pre-delete checks while keeping beforePhysicalRemoval unindexed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-batch-wt-idx-'));
    extraRoots.push(root);
    const target = makeRetentionRepo(root, 'batch-wt');
    const s1 = await makeRetainedSession(target, {
      slug: 'wt-1',
      dirty: false,
    });
    const s2 = await makeRetainedSession(target, {
      slug: 'wt-2',
      dirty: false,
    });
    const s3 = await makeRetainedSession(target, {
      slug: 'wt-3',
      dirty: false,
    });
    const survivor = await makeRetainedSession(target, {
      slug: 'wt-keep',
      dirty: false,
    });

    const buildIndexSpy = vi.spyOn(cleanup, 'buildWorktreeSidecarIndex');
    const verifySpy = vi.spyOn(cleanup, 'verifyWorktreeCleanupOwnership');

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [s1.id, s2.id, s3.id],
        service: createWorkspaceRuntimeSessionService(target.runtime),
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator: new SessionArchiveCoordinator(),
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.errors).toEqual([]);
    expect(result.removed.sort()).toEqual([s1.id, s2.id, s3.id].sort());
    expect(buildIndexSpy).toHaveBeenCalledTimes(1);

    const preDeleteCalls = verifySpy.mock.calls.filter(
      (args) => args[5] !== true,
    );
    const finalCalls = verifySpy.mock.calls.filter((args) => args[5] === true);
    expect(preDeleteCalls).toHaveLength(3);
    expect(finalCalls).toHaveLength(3);

    const sharedIndex = preDeleteCalls[0]?.[2];
    expect(sharedIndex).toBeDefined();
    for (const args of preDeleteCalls) {
      expect(args[2]).toBe(sharedIndex);
    }
    for (const args of finalCalls) {
      expect(args[2]).toBeUndefined();
    }

    expect(fs.existsSync(s1.worktreePath)).toBe(false);
    expect(fs.existsSync(s2.worktreePath)).toBe(false);
    expect(fs.existsSync(s3.worktreePath)).toBe(false);
    expect(fs.existsSync(survivor.worktreePath)).toBe(true);
  });

  it('falls back to a fresh ownership scan when a same-batch deleted corrupt sidecar makes the shared index stale', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-batch-wt-stale-'));
    extraRoots.push(root);
    const target = makeRetentionRepo(root, 'batch-stale');
    const healthy = await makeRetainedSession(target, {
      slug: 'wt-healthy',
      dirty: false,
    });

    const corruptId = randomUUID();
    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const activeDir = service.getChatsDirForArchiveState('active');
    const corruptTranscript = path.join(activeDir, `${corruptId}.jsonl`);
    fs.writeFileSync(
      corruptTranscript,
      `${JSON.stringify({
        uuid: `u-${corruptId}`,
        parentUuid: null,
        sessionId: corruptId,
        timestamp: '2026-11-25T10:00:00.000Z',
        type: 'user',
        cwd: target.repo,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'corrupt' }] },
      })}\n`,
    );
    const corruptSidecar = service.getWorktreeSessionPath(corruptId);
    fs.writeFileSync(corruptSidecar, '{not-valid-json');

    let releaseCorruptDone!: () => void;
    const corruptDone = new Promise<void>((r) => {
      releaseCorruptDone = r;
    });
    let markIndexBuilt!: () => void;
    const indexBuilt = new Promise<void>((r) => {
      markIndexBuilt = r;
    });
    const actualBuild = cleanup.buildWorktreeSidecarIndex;
    vi.spyOn(cleanup, 'buildWorktreeSidecarIndex').mockImplementation(
      async (dirs) => {
        const index = await actualBuild(dirs);
        markIndexBuilt();
        return index;
      },
    );
    const actualVerify = cleanup.verifyWorktreeCleanupOwnership;
    const verifySpy = vi
      .spyOn(cleanup, 'verifyWorktreeCleanupOwnership')
      .mockImplementation(async (...args) => {
        // Wait until the corrupt sibling in the same batch has deleted its
        // sidecar, AFTER buildWorktreeSidecarIndex already recorded it.
        if (args[2] !== undefined) {
          await corruptDone;
        }
        return actualVerify(...args);
      });

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [healthy.id, corruptId],
        service,
        bridge: {
          closeSession: async (id) => {
            if (id === corruptId) await indexBuilt;
          },
          deleteSessionAttachments: async (id) => {
            if (id === corruptId) {
              releaseCorruptDone();
            }
          },
        },
        coordinator: new SessionArchiveCoordinator(),
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.errors).toEqual([]);
    expect(result.removed.sort()).toEqual([healthy.id, corruptId].sort());
    expect(fs.existsSync(corruptSidecar)).toBe(false);
    // Indexed pre-check failed on stale invalidFiles, fresh fallback succeeded,
    // and final beforePhysicalRemoval also ran unindexed.
    const preDeleteCalls = verifySpy.mock.calls.filter(
      (args) => args[5] !== true,
    );
    expect(preDeleteCalls.some((args) => args[2] !== undefined)).toBe(true);
    expect(preDeleteCalls.some((args) => args[2] === undefined)).toBe(true);
    expect(fs.existsSync(healthy.worktreePath)).toBe(false);
  });

  it('still preserves a checkout fail-closed when an unreadable sibling sidecar survives the batch', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-batch-wt-failclosed-'),
    );
    extraRoots.push(root);
    const target = makeRetentionRepo(root, 'batch-failclosed');
    const healthy = await makeRetainedSession(target, {
      slug: 'wt-healthy',
      dirty: false,
    });
    const otherId = randomUUID();
    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const activeDir = service.getChatsDirForArchiveState('active');
    fs.writeFileSync(
      path.join(activeDir, `${otherId}.jsonl`),
      `${JSON.stringify({
        uuid: `u-${otherId}`,
        parentUuid: null,
        sessionId: otherId,
        timestamp: '2026-11-25T10:00:00.000Z',
        type: 'user',
        cwd: target.repo,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'other' }] },
      })}\n`,
    );
    // Unrelated session NOT in the batch has a corrupt sidecar that survives.
    const survivingCorruptSidecar =
      service.getWorktreeSessionPath(randomUUID());
    fs.writeFileSync(survivingCorruptSidecar, '{still-broken');

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [healthy.id, otherId],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator: new SessionArchiveCoordinator(),
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.errors).toEqual([]);
    expect(result.removed.sort()).toEqual([healthy.id, otherId].sort());
    expect(fs.existsSync(healthy.worktreePath)).toBe(true);
  });

  it('falls back to per-session unindexed scans when the shared sidecar index rejects', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-batch-wt-index-fail-'),
    );
    extraRoots.push(root);
    const target = makeRetentionRepo(root, 'batch-index-fail');
    const s1 = await makeRetainedSession(target, {
      slug: 'wt-fail-1',
      dirty: false,
    });
    const s2 = await makeRetainedSession(target, {
      slug: 'wt-fail-2',
      dirty: false,
    });
    vi.spyOn(cleanup, 'buildWorktreeSidecarIndex').mockRejectedValue(
      new Error('index build failed'),
    );
    const verifySpy = vi.spyOn(cleanup, 'verifyWorktreeCleanupOwnership');

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [s1.id, s2.id],
        service: createWorkspaceRuntimeSessionService(target.runtime),
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator: new SessionArchiveCoordinator(),
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.errors).toEqual([]);
    expect(result.removed.sort()).toEqual([s1.id, s2.id].sort());
    expect(verifySpy.mock.calls.every((args) => args[2] === undefined)).toBe(
      true,
    );
    expect(fs.existsSync(s1.worktreePath)).toBe(false);
    expect(fs.existsSync(s2.worktreePath)).toBe(false);
  });

  it('refreshes a stale sidecar index when a deleted sibling tombstone makes an older live superseded session refuse', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-batch-wt-superseded-'),
    );
    extraRoots.push(root);
    const target = makeRetentionRepo(root, 'batch-superseded');
    const current = await makeRetainedSession(target, {
      slug: 'wt-superseded',
      dirty: false,
    });
    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const firstId = randomUUID();
    const middleId = randomUUID();
    const base = current.sidecar;
    fs.writeFileSync(
      service.getWorktreeSessionPath(firstId),
      JSON.stringify({ ...base, supersededBy: middleId }),
    );
    fs.writeFileSync(
      service.getWorktreeSessionPath(middleId),
      JSON.stringify({
        ...base,
        supersedes: firstId,
        supersededBy: current.id,
      }),
    );
    writeTranscriptFile(
      path.join(
        service.getChatsDirForArchiveState('active'),
        `${firstId}.jsonl`,
      ),
      firstId,
      target.repo,
    );

    const actualBuild = cleanup.buildWorktreeSidecarIndex;
    let markIndexBuilt!: () => void;
    const indexBuilt = new Promise<void>((resolve) => {
      markIndexBuilt = resolve;
    });
    const buildSpy = vi
      .spyOn(cleanup, 'buildWorktreeSidecarIndex')
      .mockImplementation(async (dirs) => {
        const index = await actualBuild(dirs);
        markIndexBuilt();
        return index;
      });
    let releaseFirstDeleted!: () => void;
    const firstDeleted = new Promise<void>((resolve) => {
      releaseFirstDeleted = resolve;
    });
    const actualVerify = cleanup.verifyWorktreeCleanupOwnership;
    const verifySpy = vi
      .spyOn(cleanup, 'verifyWorktreeCleanupOwnership')
      .mockImplementation(async (...args) => {
        const plan = args[0];
        if (args[2] !== undefined && plan.sessionId === current.id) {
          await firstDeleted;
        }
        return actualVerify(...args);
      });

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [firstId, current.id],
        service,
        bridge: {
          closeSession: async (id) => {
            if (id === firstId) await indexBuilt;
          },
          deleteSessionAttachments: async (id) => {
            if (id === firstId) releaseFirstDeleted();
          },
          getSessionSummary: (id) => {
            if (id === middleId) return {} as never;
            throw new SessionNotFoundError(id);
          },
        },
        coordinator: new SessionArchiveCoordinator(),
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.errors).toEqual([]);
    expect(result.removed.sort()).toEqual([firstId, current.id].sort());
    expect(buildSpy).toHaveBeenCalledTimes(1);
    const currentPreDeleteCalls = verifySpy.mock.calls.filter(
      (args) => args[0].sessionId === current.id && args[5] !== true,
    );
    expect(currentPreDeleteCalls.some((args) => args[2] !== undefined)).toBe(
      true,
    );
    expect(currentPreDeleteCalls.some((args) => args[2] === undefined)).toBe(
      true,
    );
    expect(fs.existsSync(service.getWorktreeSessionPath(firstId))).toBe(false);
    expect(fs.existsSync(service.getWorktreeSessionPath(middleId))).toBe(true);
    expect(fs.existsSync(current.worktreePath)).toBe(false);
  });

  it('preserves a checkout when the unindexed fallback still sees a live superseded session', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-batch-wt-superseded-fail-'),
    );
    extraRoots.push(root);
    const target = makeRetentionRepo(root, 'batch-superseded-fail');
    const current = await makeRetainedSession(target, {
      slug: 'wt-superseded-fail',
      dirty: false,
    });
    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const activeDir = service.getChatsDirForArchiveState('active');
    const firstId = randomUUID();
    const middleId = randomUUID();
    const otherId = randomUUID();
    const base = current.sidecar;
    fs.writeFileSync(
      service.getWorktreeSessionPath(firstId),
      JSON.stringify({ ...base, supersededBy: middleId }),
    );
    fs.writeFileSync(
      service.getWorktreeSessionPath(middleId),
      JSON.stringify({
        ...base,
        supersedes: firstId,
        supersededBy: current.id,
      }),
    );
    writeTranscriptFile(
      path.join(activeDir, `${otherId}.jsonl`),
      otherId,
      target.repo,
    );
    const verifySpy = vi.spyOn(cleanup, 'verifyWorktreeCleanupOwnership');

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [current.id, otherId],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
          getSessionSummary: (id) => {
            if (id === middleId) return {} as never;
            throw new SessionNotFoundError(id);
          },
        },
        coordinator: new SessionArchiveCoordinator(),
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.errors).toEqual([]);
    expect(result.removed.sort()).toEqual([current.id, otherId].sort());
    const currentPreDeleteCalls = verifySpy.mock.calls.filter(
      (args) => args[0].sessionId === current.id && args[5] !== true,
    );
    expect(currentPreDeleteCalls).toHaveLength(2);
    expect(currentPreDeleteCalls.some((args) => args[2] !== undefined)).toBe(
      true,
    );
    expect(currentPreDeleteCalls.some((args) => args[2] === undefined)).toBe(
      true,
    );
    expect(fs.existsSync(service.getWorktreeSessionPath(middleId))).toBe(true);
    expect(fs.existsSync(current.worktreePath)).toBe(true);
  });

  it('keeps daemon archive-ledger writes bounded to four-way concurrency windows', async () => {
    const service = new SessionService(workspaceDir);
    const archivedDir = service.getChatsDirForArchiveState('archived');
    fs.mkdirSync(archivedDir, { recursive: true });
    const ids = Array.from({ length: 8 }, () => randomUUID());
    for (const id of ids) {
      writeMinimalTranscript(workspaceDir, id, 'archived');
      await recordSessionArchived(archivedDir, id, {
        archivedAt: '2026-11-25T10:00:00.000Z',
      });
    }

    const nodeFsReaddirSpy = vi.spyOn(fs.promises, 'readdir');
    fsObserver.enabled = true;
    fsObserver.appendFiles = [];
    fsObserver.readdirs = [];
    const result = await deleteDaemonSessions({
      sessionIds: ids,
      service,
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
      },
      coordinator: new SessionArchiveCoordinator(),
      runtimeWorkspaceCwd: workspaceDir,
    });
    fsObserver.enabled = false;

    expect(result.removed.sort()).toEqual([...ids].sort());
    expect(result.errors).toEqual([]);
    expect((await readArchiveMetadataMap(archivedDir)).size).toBe(0);
    const archivedReads =
      fsObserver.readdirs.filter(
        (dir) => path.resolve(String(dir)) === path.resolve(archivedDir),
      ).length +
      nodeFsReaddirSpy.mock.calls.filter(
        ([dir]) => path.resolve(String(dir)) === path.resolve(archivedDir),
      ).length;
    const ledgerAppends = fsObserver.appendFiles.filter((file) =>
      path.basename(String(file)).startsWith('archive-meta'),
    ).length;
    expect(ledgerAppends).toBeGreaterThanOrEqual(1);
    expect(ledgerAppends).toBeLessThanOrEqual(ids.length);
    expect(archivedReads).toBe(1 + ledgerAppends * 2);
  });

  it('coalesces an overlapping archive clear into the in-flight batch ledger write', async () => {
    const service = new SessionService(workspaceDir);
    const archivedDir = service.getChatsDirForArchiveState('archived');
    fs.mkdirSync(archivedDir, { recursive: true });
    const idA = randomUUID();
    const idB = randomUUID();
    for (const id of [idA, idB]) {
      await recordSessionArchived(archivedDir, id, {
        archivedAt: '2026-11-25T10:00:00.000Z',
      });
    }
    let releaseAccess!: () => void;
    const accessGate = new Promise<void>((resolve) => {
      releaseAccess = resolve;
    });
    let notifyAccess!: () => void;
    const accessEntered = new Promise<void>((resolve) => {
      notifyAccess = resolve;
    });
    fsObserver.enabled = true;
    fsObserver.appendFiles = [];
    fsObserver.beforeAccess = () => accessGate;
    fsObserver.onAccess = () => notifyAccess();
    try {
      const first = clearSessionArchived(archivedDir, idA);
      await accessEntered;
      const second = clearSessionArchived(archivedDir, idB);
      releaseAccess();
      await Promise.all([first, second]);
    } finally {
      fsObserver.enabled = false;
      fsObserver.beforeAccess = undefined;
      fsObserver.onAccess = undefined;
    }

    expect(
      fsObserver.appendFiles.filter((file) =>
        path.basename(String(file)).startsWith('archive-meta'),
      ),
    ).toHaveLength(1);
    expect((await readArchiveMetadataMap(archivedDir)).size).toBe(0);
  });
});
