/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionArchivingError,
  SessionBusyError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import {
  deleteDaemonSessions,
  SessionArchiveCoordinator,
  sessionMoveIds,
} from './session-archive.js';

function sessionPath(
  workspaceDir: string,
  sessionId: string,
  state: 'active' | 'archived' = 'active',
): string {
  const service = new SessionService(workspaceDir);
  return path.join(
    service.getChatsDirForArchiveState(state),
    `${sessionId}.jsonl`,
  );
}

function writeTranscriptFile(
  filePath: string,
  defaultCwd: string,
  sessionId: string,
  options: {
    parentSessionId?: string;
    prompt?: string;
    cwd?: string;
  } = {},
): string {
  const { parentSessionId, prompt = 'hello', cwd = defaultCwd } = options;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines: string[] = [];
  if (parentSessionId) {
    lines.push(
      JSON.stringify({
        uuid: `sys-${sessionId}`,
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-22T00:00:00.000Z',
        type: 'system',
        subtype: 'parent_session',
        cwd,
        version: '0.31.0',
        systemPayload: { parentSessionId },
      }),
    );
  }
  lines.push(
    JSON.stringify({
      uuid: `msg-${sessionId}`,
      parentUuid: parentSessionId ? `sys-${sessionId}` : null,
      sessionId,
      timestamp: '2026-12-22T00:00:01.000Z',
      type: 'user',
      cwd,
      version: '0.31.0',
      message: { role: 'user', parts: [{ text: prompt }] },
    }),
  );
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

function writeSessionFile(
  workspaceDir: string,
  sessionId: string,
  options: {
    state?: 'active' | 'archived';
    parentSessionId?: string;
    prompt?: string;
    cwd?: string;
  } = {},
): string {
  const { state = 'active', ...rest } = options;
  return writeTranscriptFile(
    sessionPath(workspaceDir, sessionId, state),
    workspaceDir,
    sessionId,
    rest,
  );
}

describe('deleteDaemonSessions includeChildren', () => {
  let runtimeDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-del-child-rt-'));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-del-child-ws-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('defaults includeChildren to false and preserves child sessions', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440001';
    const childId = '550e8400-e29b-41d4-a716-446655440002';
    writeSessionFile(workspaceDir, parentId);
    writeSessionFile(workspaceDir, childId, { parentSessionId: parentId });

    const closeSession = vi.fn().mockResolvedValue(undefined);
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);

    const result = await deleteDaemonSessions({
      sessionIds: [parentId],
      service: new SessionService(workspaceDir),
      bridge: { closeSession, deleteSessionAttachments },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toEqual({
      removed: [parentId],
      notFound: [],
      errors: [],
    });
    expect(fs.existsSync(sessionPath(workspaceDir, parentId))).toBe(false);
    expect(fs.existsSync(sessionPath(workspaceDir, childId))).toBe(true);
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledWith(parentId, undefined, {
      forDeletion: true,
    });
  });

  it('deletes active, archived, multi-level, and live-only descendants when includeChildren is true', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440010';
    const activeChildId = '550e8400-e29b-41d4-a716-446655440011';
    const archivedChildId = '550e8400-e29b-41d4-a716-446655440012';
    const grandchildId = '550e8400-e29b-41d4-a716-446655440013';
    const liveOnlyChildId = '550e8400-e29b-41d4-a716-446655440014';
    const unrelatedId = '550e8400-e29b-41d4-a716-446655440015';

    writeSessionFile(workspaceDir, parentId);
    writeSessionFile(workspaceDir, activeChildId, {
      parentSessionId: parentId,
    });
    writeSessionFile(workspaceDir, archivedChildId, {
      state: 'archived',
      parentSessionId: parentId,
    });
    writeSessionFile(workspaceDir, grandchildId, {
      parentSessionId: activeChildId,
    });
    writeSessionFile(workspaceDir, unrelatedId);

    const closeSession = vi.fn().mockImplementation(async (id: string) => {
      if (id !== liveOnlyChildId) throw new SessionNotFoundError(id);
    });
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);
    const listWorkspaceSessions = vi.fn().mockReturnValue([
      {
        sessionId: liveOnlyChildId,
        parentSessionId: parentId,
        workspaceCwd: workspaceDir,
      },
    ]);

    const result = await deleteDaemonSessions({
      sessionIds: [parentId],
      service: new SessionService(workspaceDir),
      bridge: {
        closeSession,
        deleteSessionAttachments,
        listWorkspaceSessions,
      },
      coordinator: new SessionArchiveCoordinator(),
      includeChildren: true,
    });

    expect(new Set(result.removed)).toEqual(
      new Set([parentId, activeChildId, archivedChildId, grandchildId]),
    );
    expect(result.notFound).toEqual([liveOnlyChildId]);
    expect(result.errors).toEqual([]);
    expect(fs.existsSync(sessionPath(workspaceDir, parentId))).toBe(false);
    expect(fs.existsSync(sessionPath(workspaceDir, activeChildId))).toBe(false);
    expect(
      fs.existsSync(sessionPath(workspaceDir, archivedChildId, 'archived')),
    ).toBe(false);
    expect(fs.existsSync(sessionPath(workspaceDir, grandchildId))).toBe(false);
    expect(fs.existsSync(sessionPath(workspaceDir, unrelatedId))).toBe(true);
  });

  it('always enforces requireIdle on auto-expanded descendants even when the seed request does not', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440020';
    const busyChildId = '550e8400-e29b-41d4-a716-446655440021';
    const idleChildId = '550e8400-e29b-41d4-a716-446655440022';

    writeSessionFile(workspaceDir, parentId);
    writeSessionFile(workspaceDir, busyChildId, { parentSessionId: parentId });
    writeSessionFile(workspaceDir, idleChildId, { parentSessionId: parentId });

    const closeSession = vi
      .fn()
      .mockImplementation(
        async (
          id: string,
          _ctx: unknown,
          opts?: { forDeletion?: boolean; requireIdle?: boolean },
        ) => {
          if (id === busyChildId && opts?.requireIdle) {
            throw new SessionBusyError(id);
          }
        },
      );
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);

    const result = await deleteDaemonSessions({
      sessionIds: [parentId],
      service: new SessionService(workspaceDir),
      bridge: { closeSession, deleteSessionAttachments },
      coordinator: new SessionArchiveCoordinator(),
      requireIdle: false,
      includeChildren: true,
    });

    expect(new Set(result.removed)).toEqual(new Set([parentId, idleChildId]));
    expect(result.errors).toEqual([
      { sessionId: busyChildId, error: expect.stringContaining(busyChildId) },
    ]);
    expect(closeSession).toHaveBeenCalledWith(parentId, undefined, {
      forDeletion: true,
    });
    expect(closeSession).toHaveBeenCalledWith(busyChildId, undefined, {
      forDeletion: true,
      requireIdle: true,
    });
    expect(closeSession).toHaveBeenCalledWith(idleChildId, undefined, {
      forDeletion: true,
      requireIdle: true,
    });
    expect(fs.existsSync(sessionPath(workspaceDir, parentId))).toBe(false);
    expect(fs.existsSync(sessionPath(workspaceDir, idleChildId))).toBe(false);
    expect(fs.existsSync(sessionPath(workspaceDir, busyChildId))).toBe(true);
  });

  it('skips protected Live Voice descendants into errors without aborting parent or sibling deletion', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440030';
    const liveChildId = '550e8400-e29b-41d4-a716-446655440031';
    const idleChildId = '550e8400-e29b-41d4-a716-446655440032';

    writeSessionFile(workspaceDir, parentId);
    writeSessionFile(workspaceDir, liveChildId, { parentSessionId: parentId });
    writeSessionFile(workspaceDir, idleChildId, { parentSessionId: parentId });

    const closeSession = vi.fn().mockResolvedValue(undefined);
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);

    const result = await deleteDaemonSessions({
      sessionIds: [parentId],
      service: new SessionService(workspaceDir),
      bridge: { closeSession, deleteSessionAttachments },
      coordinator: new SessionArchiveCoordinator(),
      includeChildren: true,
      isProtectedLiveSession: (id) => id === liveChildId,
    });

    expect(new Set(result.removed)).toEqual(new Set([parentId, idleChildId]));
    expect(result.errors).toEqual([
      {
        sessionId: liveChildId,
        error: expect.stringContaining('Live Voice'),
      },
    ]);
    expect(closeSession.mock.calls.map(([id]) => id)).not.toContain(
      liveChildId,
    );
    expect(fs.existsSync(sessionPath(workspaceDir, liveChildId))).toBe(true);
  });

  it('rescues descendants whose catalog head fails to parse via creation metadata', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440050';
    const childId = '550e8400-e29b-41d4-a716-446655440051';

    writeSessionFile(workspaceDir, parentId);
    writeSessionFile(workspaceDir, childId, { parentSessionId: parentId });

    const service = new SessionService(workspaceDir);
    const realReadCatalogItem = service.readCatalogSessionItem.bind(service);
    vi.spyOn(service, 'readCatalogSessionItem').mockImplementation(
      async (id, state, opts) =>
        id === childId ? undefined : realReadCatalogItem(id, state, opts),
    );
    const readCreationMetadata = vi.spyOn(
      service,
      'readCreationMetadataIfReadable',
    );

    const result = await deleteDaemonSessions({
      sessionIds: [parentId],
      service,
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
      },
      coordinator: new SessionArchiveCoordinator(),
      includeChildren: true,
    });

    expect(new Set(result.removed)).toEqual(new Set([parentId, childId]));
    expect(result.errors).toEqual([]);
    expect(fs.existsSync(sessionPath(workspaceDir, childId))).toBe(false);
    expect(readCreationMetadata).toHaveBeenCalledWith(childId, 'active');
  });

  it('skips archive-transitioning auto-descendants per session while still rejecting transitioning seeds', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440040';
    const lockedChildId = '550e8400-e29b-41d4-a716-446655440041';
    const freeChildId = '550e8400-e29b-41d4-a716-446655440042';

    writeSessionFile(workspaceDir, parentId);
    writeSessionFile(workspaceDir, lockedChildId, {
      parentSessionId: parentId,
    });
    writeSessionFile(workspaceDir, freeChildId, { parentSessionId: parentId });

    const coordinator = new SessionArchiveCoordinator();
    let releaseChildLock!: () => void;
    const childLockHeld = new Promise<void>((resolve) => {
      releaseChildLock = resolve;
    });
    const lockEntered = new Promise<void>((resolve) => {
      void coordinator.runExclusiveMany([lockedChildId], async () => {
        resolve();
        await childLockHeld;
      });
    });
    await lockEntered;

    try {
      await expect(
        deleteDaemonSessions({
          sessionIds: [lockedChildId],
          service: new SessionService(workspaceDir),
          bridge: {
            closeSession: vi.fn().mockResolvedValue(undefined),
            deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
          },
          coordinator,
        }),
      ).rejects.toBeInstanceOf(SessionArchivingError);

      const result = await deleteDaemonSessions({
        sessionIds: [parentId],
        service: new SessionService(workspaceDir),
        bridge: {
          closeSession: vi.fn().mockResolvedValue(undefined),
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator,
        includeChildren: true,
      });

      expect(new Set(result.removed)).toEqual(new Set([parentId, freeChildId]));
      expect(result.errors).toEqual([
        {
          sessionId: lockedChildId,
          error: expect.stringContaining(lockedChildId),
        },
      ]);
      expect(fs.existsSync(sessionPath(workspaceDir, lockedChildId))).toBe(
        true,
      );
    } finally {
      releaseChildLock();
    }
  });

  it('locks only automatic descendants when the caller already locked explicit parent and child seeds', async () => {
    const parent = '550e8400-e29b-41d4-a716-446655440080';
    const child = '550e8400-e29b-41d4-a716-446655440081';
    const locked = '550e8400-e29b-41d4-a716-446655440082';
    writeSessionFile(workspaceDir, parent);
    writeSessionFile(workspaceDir, child, { parentSessionId: parent });
    const lockedFile = writeSessionFile(workspaceDir, locked, {
      parentSessionId: child,
    });
    const coordinator = new SessionArchiveCoordinator();
    const closeSession = vi.fn().mockResolvedValue(undefined);
    const sessionIds = [parent, child];
    const result = await coordinator.runExclusiveMany([locked], () =>
      coordinator.runExclusiveMany(sessionIds, () =>
        deleteDaemonSessions({
          service: new SessionService(workspaceDir),
          bridge: { closeSession, deleteSessionAttachments: vi.fn() },
          coordinator,
          sessionIds,
          coordinatorLockHeld: true,
          includeChildren: true,
        }),
      ),
    );
    expect(result.removed).toEqual([parent, child]);
    expect(result.notFound).toEqual([]);
    expect(result.errors).toEqual([
      { sessionId: locked, error: expect.stringContaining(locked) },
    ]);
    expect(closeSession).toHaveBeenCalledTimes(2);
    expect(closeSession).toHaveBeenCalledWith(child, undefined, {
      forDeletion: true,
    });
    expect(fs.existsSync(lockedFile)).toBe(true);
  });

  it('distinguishes missing storage from an unreadable project or chats directory during move', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440090';
    const service = new SessionService(workspaceDir);
    const move = () =>
      sessionMoveIds(id, service, { listWorkspaceSessions: () => [] });
    const dir = service.getChatsDirForArchiveState('active');
    const project = path.dirname(dir);
    await expect(move()).resolves.toEqual([id]);
    fs.mkdirSync(project, { recursive: true });
    fs.symlinkSync(dir, dir, 'dir');
    await expect(move()).rejects.toMatchObject({
      sessionId: id,
      reason: 'unreadable_session',
    });
    fs.unlinkSync(dir);
    fs.rmSync(project, { recursive: true });
    fs.symlinkSync(project, project, 'dir');
    await expect(move()).rejects.toMatchObject({
      sessionId: id,
      reason: 'unreadable_session',
    });
  });

  it('skips a linked transcript without reading it or closing a session for it', async () => {
    const parent = '550e8400-e29b-41d4-a716-446655440091';
    const child = '550e8400-e29b-41d4-a716-446655440092';
    writeSessionFile(workspaceDir, parent);
    const external = writeTranscriptFile(
      path.join(workspaceDir, `${child}.jsonl`),
      workspaceDir,
      child,
      { parentSessionId: parent },
    );
    const link = sessionPath(workspaceDir, child);
    fs.symlinkSync(external, link, 'file');
    const service = new SessionService(workspaceDir);
    const read = vi.spyOn(service, 'readCatalogSessionItem');
    const closeSession = vi.fn().mockResolvedValue(undefined);
    const result = await deleteDaemonSessions({
      sessionIds: [parent],
      service,
      bridge: { closeSession, deleteSessionAttachments: vi.fn() },
      coordinator: new SessionArchiveCoordinator(),
      includeChildren: true,
    });
    expect(result).toEqual({ removed: [parent], errors: [], notFound: [] });
    expect(read.mock.calls.map(([id]) => id)).not.toContain(child);
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(external)).toBe(true);
  });

  it('bounds concurrent transcript reads with independent buffers and reuses the archive ledger', async () => {
    const parent = '550e8400-e29b-41d4-a716-446655440100';
    writeSessionFile(workspaceDir, parent);
    for (let n = 101; n <= 120; n++) {
      writeSessionFile(workspaceDir, `550e8400-e29b-41d4-a716-446655440${n}`, {
        state: 'archived',
      });
    }
    const service = new SessionService(workspaceDir);
    const read = service.readCatalogSessionItem.bind(service);
    const buffers = new Set<Buffer>();
    const ledgers = new Set<unknown>();
    let peak = 0;
    vi.spyOn(service, 'readCatalogSessionItem').mockImplementation(
      async (id, state, opts) => {
        if (state !== 'archived') return read(id, state, opts);
        const buffer = opts!.scratchBuffer!;
        expect(buffer).toBeInstanceOf(Buffer);
        expect(buffers.has(buffer)).toBe(false);
        buffers.add(buffer);
        peak = Math.max(peak, buffers.size);
        ledgers.add(opts?.archiveMetadata);
        try {
          return await read(id, state, opts);
        } finally {
          buffers.delete(buffer);
        }
      },
    );
    await deleteDaemonSessions({
      sessionIds: [parent],
      service,
      bridge: { closeSession: vi.fn(), deleteSessionAttachments: vi.fn() },
      coordinator: new SessionArchiveCoordinator(),
      includeChildren: true,
    });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    expect([...ledgers]).toEqual([expect.any(Map)]);
  });

  it('does not follow a symlinked archived chats directory outside the project when scanning descendants', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440060';
    const foreignChildId = '550e8400-e29b-41d4-a716-446655440061';
    const foreignWorkspace = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-del-foreign-'),
    );
    try {
      writeSessionFile(workspaceDir, parentId);
      const foreignChildPath = writeSessionFile(
        foreignWorkspace,
        foreignChildId,
        {
          parentSessionId: parentId,
          // Spoof cwd to the source workspace so the containment guard, not
          // the project-ownership filter, is what keeps this transcript safe.
          cwd: workspaceDir,
        },
      );
      const primaryArchiveDir = path.dirname(
        sessionPath(workspaceDir, parentId, 'archived'),
      );
      fs.rmSync(primaryArchiveDir, { recursive: true, force: true });
      const foreignChatsDir = path.dirname(foreignChildPath);
      fs.symlinkSync(foreignChatsDir, primaryArchiveDir, 'dir');
      const localChildPath = writeSessionFile(
        workspaceDir,
        '550e8400-e29b-41d4-a716-446655440062',
        {
          parentSessionId: parentId,
        },
      );

      const result = await deleteDaemonSessions({
        sessionIds: [parentId],
        service: new SessionService(workspaceDir),
        bridge: {
          closeSession: vi.fn().mockResolvedValue(undefined),
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator: new SessionArchiveCoordinator(),
        includeChildren: true,
      });

      expect(result.removed).toEqual([parentId]);
      expect(result.errors).toEqual([]);
      expect(fs.existsSync(localChildPath)).toBe(true);
      expect(fs.existsSync(foreignChildPath)).toBe(true);
      expect(fs.existsSync(sessionPath(workspaceDir, parentId))).toBe(false);
    } finally {
      fs.rmSync(foreignWorkspace, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked archived chats directory whose path shares the project directory prefix', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440070';
    const siblingChildId = '550e8400-e29b-41d4-a716-446655440071';
    const chatsDir = path.dirname(sessionPath(workspaceDir, parentId));
    const projectDir = path.dirname(chatsDir);
    const siblingDir = `${projectDir}-evil`;
    try {
      writeSessionFile(workspaceDir, parentId);
      const siblingChildPath = writeTranscriptFile(
        path.join(siblingDir, `${siblingChildId}.jsonl`),
        workspaceDir,
        siblingChildId,
        { parentSessionId: parentId, cwd: workspaceDir },
      );
      const primaryArchiveDir = path.dirname(
        sessionPath(workspaceDir, parentId, 'archived'),
      );
      fs.rmSync(primaryArchiveDir, { recursive: true, force: true });
      fs.symlinkSync(siblingDir, primaryArchiveDir, 'dir');

      const result = await deleteDaemonSessions({
        sessionIds: [parentId],
        service: new SessionService(workspaceDir),
        bridge: {
          closeSession: vi.fn().mockResolvedValue(undefined),
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator: new SessionArchiveCoordinator(),
        includeChildren: true,
      });

      expect(result.removed).toEqual([parentId]);
      expect(result.errors).toEqual([]);
      expect(fs.existsSync(siblingChildPath)).toBe(true);
      expect(fs.existsSync(sessionPath(workspaceDir, parentId))).toBe(false);
    } finally {
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  });
});
