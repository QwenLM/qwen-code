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
import { SessionService, Storage } from '@qwen-code/qwen-code-core';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import {
  InvalidCursorError,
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

function summary(minute: number): BridgeSessionSummary {
  return {
    sessionId: `00000000-0000-4000-8000-${String(minute + 1).padStart(12, '0')}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
  } as BridgeSessionSummary;
}

async function persist(
  session: BridgeSessionSummary,
  archived = false,
): Promise<string> {
  const project = new Storage(workspaceCwd, runtimeBaseDir).getProjectDir();
  const file = path.join(
    project,
    'chats',
    archived ? 'archive' : '',
    `${session.sessionId}.jsonl`,
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    `${JSON.stringify({
      type: 'user',
      uuid: `${session.sessionId}-user`,
      parentUuid: null,
      sessionId: session.sessionId,
      timestamp: session.createdAt,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'persisted' }] },
      cwd: workspaceCwd,
    })}\n`,
  );
  return file;
}

function bridgeFor(live: BridgeSessionSummary[]): {
  bridge: AcpSessionBridge;
  list: ReturnType<typeof vi.fn>;
} {
  const list = vi.fn(() => live);
  return {
    list,
    bridge: {
      listWorkspaceSessions: list,
    } as unknown as AcpSessionBridge,
  };
}

describe('session recency async cache', () => {
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-session-recency-'));
    runtimeBaseDir = path.join(root, 'runtime');
    workspaceCwd = path.join(root, 'workspace');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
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

  it.each([undefined, 'organized'] as const)(
    'pages family keys in %s view without changing source timestamps',
    async (view) => {
      const rootRow = summary(9);
      const middle = { ...summary(8), parentSessionId: rootRow.sessionId };
      const leaf = { ...summary(1), parentSessionId: middle.sessionId };
      const peer = summary(2);
      const rows = [leaf, middle, peer, rootRow].map((row, index) => ({
        ...row,
        updatedAt: summary([20, 4, 20, 3][index]!).createdAt,
        recencyAt: summary([15, 5, 11, 6][index]!).createdAt,
        lastUserPromptAt: summary([14, 14, 12, 7][index]!).createdAt,
      }));
      const { bridge } = bridgeFor(rows);
      for (const sortBy of [
        'recencyAt',
        'updatedAt',
        'lastUserPromptAt',
      ] as const) {
        const options = { view, sortBy, size: 1, sourceType: 'default' };
        const get = (cursor?: string, groupByParent = true) =>
          listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { ...options, cursor, groupByParent },
            { runtimeBaseDir },
          );
        const first = await get();
        expect(first.sessions).toMatchObject([
          { ...rows[3], groupSortAt: rows[0]![sortBy] },
        ]);
        await expect(get(first.nextCursor, false)).rejects.toThrow(
          InvalidCursorError,
        );
        let page = first;
        for (const row of [rows[1]!, rows[0]!, rows[2]!]) {
          expect(page.nextCursor).toBeTruthy();
          page = await get(page.nextCursor);
          expect(page.sessions).toMatchObject([row]);
          expect(page.sessions[0]?.groupSortAt).toBe(
            row === rows[1] && sortBy !== 'lastUserPromptAt'
              ? rows[0]![sortBy]
              : undefined,
          );
        }
        expect(page.nextCursor).toBeUndefined();
        expect((await get(undefined, false)).sessions[0]?.sessionId).toBe(
          leaf.sessionId,
        );
      }
      expect(rows.some((row) => 'groupSortAt' in row)).toBe(false);
    },
  );

  it('does not promote an unpinned parent from a pinned child', async () => {
    const parent = summary(1);
    const peer = summary(2);
    const child = {
      ...summary(3),
      parentSessionId: parent.sessionId,
      isPinned: true,
    };
    const { bridge } = bridgeFor([parent, peer, child]);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { groupByParent: true, size: 50, sourceType: 'default' },
      { runtimeBaseDir, mergeLive: true },
    );
    expect(page.sessions.map((row) => row.sessionId)).toEqual([
      child.sessionId,
      peer.sessionId,
      parent.sessionId,
    ]);
    expect(page.sessions[2]!.groupSortAt).toBeUndefined();
  });

  it('keeps archived parents at their own time', async () => {
    const parent = summary(1);
    const child = summary(2);
    await persist(parent, true);
    const file = await persist(child, true);
    await fs.appendFile(
      file,
      `${JSON.stringify({
        type: 'system',
        subtype: 'parent_session',
        sessionId: child.sessionId,
        timestamp: child.createdAt,
        systemPayload: { parentSessionId: parent.sessionId },
      })}\n`,
    );
    const { bridge } = bridgeFor([]);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {
        archiveState: 'archived',
        groupByParent: true,
        sortBy: 'lastUserPromptAt',
      },
      { runtimeBaseDir },
    );
    expect(page.sessions).toMatchObject([
      { sessionId: child.sessionId, parentSessionId: parent.sessionId },
      { sessionId: parent.sessionId },
    ]);
    expect(page.sessions[1]?.groupSortAt).toBeUndefined();
  });

  it('preserves pins, ignores filtered descendants and cycles, and leaves creation order alone', async () => {
    const parent = summary(1);
    const peer = summary(2);
    const pin = summary(0);
    const child = {
      ...summary(4),
      parentSessionId: parent.sessionId,
      sourceType: 'channel',
    };
    const { bridge } = bridgeFor([
      parent,
      peer,
      pin,
      child,
      { ...summary(5), parentSessionId: summary(6).sessionId },
      { ...summary(6), parentSessionId: summary(5).sessionId },
    ]);
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionOrganizationService(workspaceCwd).updateSessionOrganization(
        pin.sessionId,
        { isPinned: true },
      ),
    );
    const get = async (
      sortBy: 'createdAt' | 'updatedAt',
      sourceType?: string,
    ) =>
      (
        await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view: 'organized', sortBy, sourceType, groupByParent: true },
          { runtimeBaseDir },
        )
      ).sessions.map((row) => row.sessionId);
    expect(await get('updatedAt')).toEqual(
      [0, 6, 5, 1, 4, 2].map((i) => summary(i).sessionId),
    );
    expect(await get('updatedAt', 'default')).toEqual(
      [0, 6, 5, 2, 1].map((i) => summary(i).sessionId),
    );
    expect(await get('createdAt')).toEqual(
      [0, 6, 5, 4, 2, 1].map((i) => summary(i).sessionId),
    );
  });

  it.skipIf(process.platform === 'darwin')(
    'reuses recency entries and evicts only the session named by watcher events',
    async () => {
      const rows = [summary(1), summary(2)];
      await Promise.all(rows.map((row) => persist(row)));
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      for (const row of rows) {
        await fs.writeFile(
          path.join(chats, `${row.sessionId}.recency.json`),
          JSON.stringify({ version: 1, recencyAt: row.createdAt }),
        );
      }
      let emit = (_filename: string) => {};
      vi.spyOn(fsSync, 'watch').mockImplementation(((...args: unknown[]) => {
        const listener = args[2] as fsSync.WatchListener<string>;
        emit = (filename) => listener('rename', filename);
        return {
          on: vi.fn(),
          close: vi.fn(),
        } as unknown as fsSync.FSWatcher;
      }) as typeof fsSync.watch);
      const read = vi.spyOn(SessionService.prototype, 'getSessionRecencyAt');
      const scan = vi.spyOn(SessionService.prototype, 'listSessions');
      const { bridge } = bridgeFor([]);
      const options = {
        view: 'organized' as const,
        sortBy: 'recencyAt' as const,
        size: 10,
      };
      const request = () =>
        listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
          runtimeBaseDir,
        });

      const first = await request();
      expect(first.sessions.map((row) => row.sessionId)).toEqual([
        rows[1]!.sessionId,
        rows[0]!.sessionId,
      ]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(scan).toHaveBeenCalledOnce();
      await request();
      expect(read).toHaveBeenCalledTimes(2);

      await fs.writeFile(
        path.join(chats, `${rows[0]!.sessionId}.recency.json`),
        JSON.stringify({ version: 1, recencyAt: summary(10).createdAt }),
      );
      emit(`${rows[0]!.sessionId}.recency.json`);
      const changed = await request();
      expect(changed.sessions[0]?.sessionId).toBe(rows[0]!.sessionId);
      expect(changed.sessions[0]?.recencyAt).toBe(summary(10).createdAt);
      expect(read).toHaveBeenCalledTimes(3);
      expect(read.mock.calls[2]?.[0]).toBe(rows[0]!.sessionId);
      expect(scan).toHaveBeenCalledOnce();

      await fs.appendFile(
        path.join(chats, `${rows[1]!.sessionId}.jsonl`),
        `${JSON.stringify({
          type: 'system',
          subtype: 'turn_attempt',
          sessionId: rows[1]!.sessionId,
          timestamp: summary(20).createdAt,
        })}\n`,
      );
      emit(`${rows[1]!.sessionId}.jsonl`);
      await request();
      expect(read).toHaveBeenCalledTimes(4);
      expect(read.mock.calls[3]?.[0]).toBe(rows[1]!.sessionId);
      expect(scan).toHaveBeenCalledOnce();
    },
  );

  it('uses live recency for ordering and forbids writes on read-only runtimes', async () => {
    const rows = [summary(1), summary(2)];
    await Promise.all(rows.map((row) => persist(row)));
    const read = vi
      .spyOn(SessionService.prototype, 'getSessionRecencyAt')
      .mockImplementation(
        async (id) => rows.find((row) => row.sessionId === id)?.createdAt,
      );
    const { bridge, list } = bridgeFor([
      { ...rows[0]!, recencyAt: summary(10).createdAt },
    ]);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { sortBy: 'recencyAt' },
      { runtimeBaseDir, allowSidecarWrite: false },
    );
    expect(page.sessions.map((row) => row.sessionId)).toEqual([
      rows[0]!.sessionId,
      rows[1]!.sessionId,
    ]);
    expect(page.sessions[0]?.recencyAt).toBe(summary(10).createdAt);
    // Live row carrying authoritative recencyAt avoids disk reads; only the
    // persisted-only row queries getSessionRecencyAt with allowSidecarWrite:false.
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toBe(rows[1]!.sessionId);
    expect(
      read.mock.calls.every(
        ([, state, options]) =>
          state === 'active' && options?.allowSidecarWrite === false,
      ),
    ).toBe(true);

    list.mockReturnValue([{ ...rows[0]!, recencyAt: summary(20).createdAt }]);
    const warm = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { sortBy: 'recencyAt' },
      { runtimeBaseDir, allowSidecarWrite: false },
    );
    expect(warm.sessions[0]?.recencyAt).toBe(summary(20).createdAt);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not let a read-only cache entry skip later initialization', async () => {
    const session = summary(0);
    await persist(session);
    const { bridge } = bridgeFor([]);
    const sidecar = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
      `${session.sessionId}.recency.json`,
    );
    const read = vi.spyOn(SessionService.prototype, 'getSessionRecencyAt');
    const options = { sortBy: 'recencyAt' as const, size: 10 };
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir, allowSidecarWrite: false },
    );
    expect(first.sessions[0]?.recencyAt).toBe(session.createdAt);
    expect(read).toHaveBeenCalledOnce();
    await expect(fs.stat(sidecar)).rejects.toMatchObject({ code: 'ENOENT' });

    await listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
      runtimeBaseDir,
      allowSidecarWrite: false,
    });
    expect(read).toHaveBeenCalledOnce();

    const writable = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(writable.sessions[0]?.recencyAt).toBe(session.createdAt);
    expect(read).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await fs.readFile(sidecar, 'utf8'))).toMatchObject({
      version: 1,
      recencyAt: session.createdAt,
    });
  });

  it.skipIf(process.platform === 'darwin')(
    'suppresses the self-echo after a writable fallback initialization',
    async () => {
      const session = summary(0);
      await persist(session);
      const { bridge } = bridgeFor([]);
      let emit = (_filename: string) => {};
      vi.spyOn(fsSync, 'watch').mockImplementation(((...args: unknown[]) => {
        const listener = args[2] as fsSync.WatchListener<string>;
        emit = (filename) => listener('rename', filename);
        return {
          on: vi.fn(),
          close: vi.fn(),
        } as unknown as fsSync.FSWatcher;
      }) as typeof fsSync.watch);
      const read = vi.spyOn(SessionService.prototype, 'getSessionRecencyAt');
      const options = { sortBy: 'recencyAt' as const, size: 10 };

      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir },
      );
      expect(first.sessions[0]?.recencyAt).toBe(session.createdAt);
      expect(read).toHaveBeenCalledOnce();

      // The daemon's own initialization echo arrives inside the 500 ms window.
      emit(`${session.sessionId}.recency.json`);

      const second = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir },
      );
      expect(second.sessions[0]?.recencyAt).toBe(session.createdAt);
      expect(read).toHaveBeenCalledOnce();
    },
  );

  it('aborts enrichment without starting or caching later fallbacks', async () => {
    const rows = Array.from({ length: 18 }, (_, index) => summary(index + 1));
    await Promise.all(rows.map((row) => persist(row)));
    const { bridge } = bridgeFor([]);
    const pending: Array<(value: string | undefined) => void> = [];
    const read = vi
      .spyOn(SessionService.prototype, 'getSessionRecencyAt')
      .mockImplementation(
        () => new Promise((resolve) => pending.push(resolve)),
      );
    const controller = new AbortController();
    const options = { sortBy: 'recencyAt' as const, size: rows.length };
    const request = listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      {
        runtimeBaseDir,
        allowSidecarWrite: false,
        signal: controller.signal,
      },
    );
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(16));
    const reason = new Error('stop recency enrichment');
    controller.abort(reason);
    // Reject immediately even while underlying reads remain stalled.
    await expect(request).rejects.toBe(reason);
    pending.forEach((resolve) => resolve(summary(99).createdAt));
    await new Promise((resolve) => setImmediate(resolve));
    expect(read).toHaveBeenCalledTimes(16);

    read.mockImplementation(
      async (id) => rows.find((row) => row.sessionId === id)?.createdAt,
    );
    await listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
      runtimeBaseDir,
      allowSidecarWrite: false,
    });
    expect(read).toHaveBeenCalledTimes(34);
  });

  it.skipIf(process.platform === 'darwin')(
    'does not cache a stale in-flight recency read invalidated while pending',
    async () => {
      const row = summary(1);
      await persist(row);
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      const stale = summary(2).createdAt;
      const fresh = summary(10).createdAt;
      await fs.writeFile(
        path.join(chats, `${row.sessionId}.recency.json`),
        JSON.stringify({ version: 1, recencyAt: stale }),
      );
      let emit = (_filename: string) => {};
      vi.spyOn(fsSync, 'watch').mockImplementation(((...args: unknown[]) => {
        const listener = args[2] as fsSync.WatchListener<string>;
        emit = (filename) => listener('rename', filename);
        return {
          on: vi.fn(),
          close: vi.fn(),
        } as unknown as fsSync.FSWatcher;
      }) as typeof fsSync.watch);
      let releaseFirst: ((value: string | undefined) => void) | undefined;
      const realGet = SessionService.prototype.getSessionRecencyAt;
      const read = vi
        .spyOn(SessionService.prototype, 'getSessionRecencyAt')
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseFirst = resolve;
            }),
        )
        .mockImplementation(function (this: SessionService, ...args) {
          return realGet.apply(this, args);
        });
      const { bridge } = bridgeFor([]);
      const options = { sortBy: 'recencyAt' as const, size: 10 };

      const firstPromise = listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir },
      );
      await vi.waitFor(() => expect(releaseFirst).toBeDefined());
      await fs.writeFile(
        path.join(chats, `${row.sessionId}.recency.json`),
        JSON.stringify({ version: 1, recencyAt: fresh }),
      );
      emit(`${row.sessionId}.recency.json`);
      releaseFirst!(stale);
      const first = await firstPromise;
      expect(first.sessions[0]?.recencyAt).toBe(stale);

      const second = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir },
      );
      expect(second.sessions[0]?.recencyAt).toBe(fresh);
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it('does not pin transient undefined recency results in the snapshot cache', async () => {
    const row = summary(1);
    await persist(row);
    const { bridge } = bridgeFor([]);
    const fresh = summary(15).createdAt;
    let calls = 0;
    const read = vi
      .spyOn(SessionService.prototype, 'getSessionRecencyAt')
      .mockImplementation(async (_id, _state, opts) => {
        calls += 1;
        if (calls === 1) return undefined;
        opts?.onSidecarRead?.();
        return fresh;
      });
    const options = { sortBy: 'recencyAt' as const, size: 10 };

    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(first.sessions[0]?.recencyAt).toBe(row.createdAt);

    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(second.sessions[0]?.recencyAt).toBe(fresh);
    expect(read).toHaveBeenCalledTimes(2);

    const third = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(third.sessions[0]?.recencyAt).toBe(fresh);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform === 'darwin')(
    'reuses recency cache on default-sort warm requests',
    async () => {
      const rows = [summary(1), summary(2)];
      await Promise.all(rows.map((row) => persist(row)));
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      for (const row of rows) {
        await fs.writeFile(
          path.join(chats, `${row.sessionId}.recency.json`),
          JSON.stringify({ version: 1, recencyAt: row.createdAt }),
        );
      }
      let emit = (_filename: string) => {};
      vi.spyOn(fsSync, 'watch').mockImplementation(((...args: unknown[]) => {
        const listener = args[2] as fsSync.WatchListener<string>;
        emit = (filename) => listener('rename', filename);
        return {
          on: vi.fn(),
          close: vi.fn(),
        } as unknown as fsSync.FSWatcher;
      }) as typeof fsSync.watch);
      const { bridge } = bridgeFor([]);
      const read = vi.spyOn(SessionService.prototype, 'getSessionRecencyAt');
      const options = { size: 10 };

      await listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
        runtimeBaseDir,
      });
      expect(read).toHaveBeenCalledTimes(2);

      await listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
        runtimeBaseDir,
      });
      expect(read).toHaveBeenCalledTimes(2);

      emit(`${rows[0]!.sessionId}.recency.json`);
      await listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
        runtimeBaseDir,
      });
      expect(read).toHaveBeenCalledTimes(3);
    },
  );

  it('does not cache a write-enabled result whose initialization failed', async () => {
    const row = summary(1);
    await persist(row);
    const { bridge } = bridgeFor([]);
    const init = vi
      .spyOn(SessionService.prototype, 'initializeSessionRecencyAt')
      .mockReturnValue(undefined);
    const read = vi.spyOn(SessionService.prototype, 'getSessionRecencyAt');
    const options = { sortBy: 'recencyAt' as const, size: 10 };

    await listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
      runtimeBaseDir,
    });
    expect(read).toHaveBeenCalledOnce();

    // A subsequent read-only request must also miss — the failed write-enabled
    // lookup must not have stored a non-authoritative entry in the cache.
    await listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
      runtimeBaseDir,
      allowSidecarWrite: false,
    });
    expect(read).toHaveBeenCalledTimes(2);

    await listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
      runtimeBaseDir,
    });
    expect(read).toHaveBeenCalledTimes(3);
    init.mockRestore();
  });

  it('does not cache a read-only result after a transient sidecar read error', async () => {
    const row = summary(1);
    await persist(row);
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    const sidecarRecency = summary(30).createdAt;
    const sidecarPath = path.join(chats, `${row.sessionId}.recency.json`);
    await fs.writeFile(
      sidecarPath,
      JSON.stringify({ version: 1, recencyAt: sidecarRecency }),
    );
    const { bridge } = bridgeFor([]);
    const read = vi.spyOn(SessionService.prototype, 'getSessionRecencyAt');
    const realOpen = fs.open.bind(fs);
    let injected = false;
    const openSpy = vi
      .spyOn(fs, 'open')
      .mockImplementation(async (targetPath, ...args) => {
        if (!injected && String(targetPath) === sidecarPath) {
          injected = true;
          throw Object.assign(new Error('too many open files'), {
            code: 'EMFILE',
          });
        }
        return realOpen(targetPath, ...args);
      });
    const options = { sortBy: 'recencyAt' as const, size: 10 };

    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir, allowSidecarWrite: false },
    );
    expect(injected).toBe(true);
    expect(first.sessions[0]?.recencyAt).toBe(row.createdAt);
    expect(read).toHaveBeenCalledOnce();

    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir, allowSidecarWrite: false },
    );
    expect(second.sessions[0]?.recencyAt).toBe(sidecarRecency);
    expect(read).toHaveBeenCalledTimes(2);
    openSpy.mockRestore();
  });

  it.skipIf(process.platform === 'darwin')(
    'caches transcript fallback for persistently unreadable sidecars and evicts on repair',
    async () => {
      const malformed = summary(1);
      const empty = summary(2);
      const valid = summary(3);
      await Promise.all([persist(malformed), persist(empty), persist(valid)]);
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      await fs.writeFile(
        path.join(chats, `${malformed.sessionId}.recency.json`),
        '{not-json',
      );
      await fs.writeFile(
        path.join(chats, `${empty.sessionId}.recency.json`),
        '',
      );
      await fs.writeFile(
        path.join(chats, `${valid.sessionId}.recency.json`),
        JSON.stringify({ version: 1, recencyAt: summary(10).createdAt }),
      );
      let emit = (_filename: string) => {};
      vi.spyOn(fsSync, 'watch').mockImplementation(((...args: unknown[]) => {
        const listener = args[2] as fsSync.WatchListener<string>;
        emit = (filename) => listener('rename', filename);
        return {
          on: vi.fn(),
          close: vi.fn(),
        } as unknown as fsSync.FSWatcher;
      }) as typeof fsSync.watch);
      const read = vi.spyOn(SessionService.prototype, 'getSessionRecencyAt');
      const init = vi.spyOn(
        SessionService.prototype,
        'initializeSessionRecencyAt',
      );
      const { bridge } = bridgeFor([]);
      const options = {
        view: 'organized' as const,
        sortBy: 'recencyAt' as const,
        size: 10,
      };

      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir },
      );
      expect(first.sessions.map((s) => s.sessionId)).toEqual([
        valid.sessionId,
        empty.sessionId,
        malformed.sessionId,
      ]);
      expect(read).toHaveBeenCalledTimes(3);
      expect(init).not.toHaveBeenCalled();

      // Warm write-enabled request must reuse cached fallbacks with zero re-reads.
      const warm = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir },
      );
      expect(warm.sessions.map((s) => s.sessionId)).toEqual([
        valid.sessionId,
        empty.sessionId,
        malformed.sessionId,
      ]);
      expect(read).toHaveBeenCalledTimes(3);
      expect(init).not.toHaveBeenCalled();

      // Repairing the bad sidecar must evict immediately (no self-echo window).
      const repaired = summary(30).createdAt;
      await fs.writeFile(
        path.join(chats, `${malformed.sessionId}.recency.json`),
        JSON.stringify({ version: 1, recencyAt: repaired }),
      );
      emit(`${malformed.sessionId}.recency.json`);

      const afterRepair = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir },
      );
      expect(afterRepair.sessions[0]?.sessionId).toBe(malformed.sessionId);
      expect(afterRepair.sessions[0]?.recencyAt).toBe(repaired);
      expect(read).toHaveBeenCalledTimes(4);
    },
  );

  it('feeds the cursor floor from warm recency cache hits across page boundaries', async () => {
    // Session A has a newer transcript updatedAt (00:59) than its persisted
    // recency sidecar (00:10). It is emitted live on page 1 (at 00:55), then
    // retires to cache-served on page 2+. If the cache-hit path stopped
    // feeding persistedTimeById, page 2 would read A's updatedAt (00:59 >
    // page 2's 00:40 boundary), prematurely drop A from the cursor's emitted
    // set, and emit A a second time at the end of the walk.
    const a = summary(59);
    const b = summary(40);
    const c = summary(30);
    const d = summary(20);
    await Promise.all([persist(a), persist(b), persist(c), persist(d)]);
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    const sidecars: Array<[BridgeSessionSummary, string]> = [
      [a, summary(10).createdAt],
      [b, summary(40).createdAt],
      [c, summary(30).createdAt],
      [d, summary(20).createdAt],
    ];
    for (const [row, recencyAt] of sidecars) {
      await fs.writeFile(
        path.join(chats, `${row.sessionId}.recency.json`),
        JSON.stringify({ version: 1, recencyAt }),
      );
    }
    const { bridge, list } = bridgeFor([]);
    const read = vi.spyOn(SessionService.prototype, 'getSessionRecencyAt');

    // Warm the snapshot recency cache for all 4 sessions.
    await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', sortBy: 'recencyAt', size: 10 },
      { runtimeBaseDir },
    );
    expect(read).toHaveBeenCalledTimes(4);

    // Page 1: A is live at 00:55 so it is emitted first and carried in cursor.
    list.mockReturnValue([{ ...a, recencyAt: summary(55).createdAt }]);
    const page1 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', sortBy: 'recencyAt', size: 1 },
      { runtimeBaseDir },
    );
    expect(page1.sessions.map((s) => s.sessionId)).toEqual([a.sessionId]);
    expect(page1.nextCursor).toBeDefined();
    const readsAfterPage1 = read.mock.calls.length;

    // Page 2+: A retires to non-live so every row is served from cache hits.
    list.mockReturnValue([]);
    const seen = page1.sessions.map((s) => s.sessionId);
    let cursor = page1.nextCursor;
    while (cursor) {
      const next = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'recencyAt', size: 1, cursor },
        { runtimeBaseDir },
      );
      seen.push(...next.sessions.map((s) => s.sessionId));
      cursor = next.nextCursor;
    }

    expect(seen).toEqual([a.sessionId, b.sessionId, c.sessionId, d.sessionId]);
    expect(read).toHaveBeenCalledTimes(readsAfterPage1);
  });

  it('evicts the changed session recency via fingerprint refresh on darwin (no fs.watch)', async () => {
    const rows = [summary(1), summary(2)];
    await Promise.all(rows.map((row) => persist(row)));
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    for (const row of rows) {
      await fs.writeFile(
        path.join(chats, `${row.sessionId}.recency.json`),
        JSON.stringify({ version: 1, recencyAt: row.createdAt }),
      );
    }

    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('darwin');
    vi.resetModules();
    let darwinList: typeof listWorkspaceSessionsForResponse | undefined;
    let darwinInvalidate:
      | typeof invalidateWorkspaceSessionListCache
      | undefined;
    let nowSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const coreMod = await import('@qwen-code/qwen-code-core');
      const listMod = await import('./session-list.js');
      darwinList = listMod.listWorkspaceSessionsForResponse;
      darwinInvalidate = listMod.invalidateWorkspaceSessionListCache;

      const read = vi.spyOn(
        coreMod.SessionService.prototype,
        'getSessionRecencyAt',
      );
      const scan = vi.spyOn(coreMod.SessionService.prototype, 'listSessions');
      const { bridge } = bridgeFor([]);
      const options = {
        view: 'organized' as const,
        sortBy: 'recencyAt' as const,
        size: 10,
      };

      const baseNow = Date.now();
      let fakeNow = baseNow;
      nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

      const first = await darwinList(bridge, workspaceCwd, options, {
        runtimeBaseDir,
      });
      expect(first.sessions.map((row) => row.sessionId)).toEqual([
        rows[1]!.sessionId,
        rows[0]!.sessionId,
      ]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(scan).toHaveBeenCalledOnce();

      // Advance past the 2s coarse/full-stat window while staying inside the 30s
      // watched TTL: an unchanged directory must still hit cache.
      fakeNow += 3_000;
      await darwinList(bridge, workspaceCwd, options, { runtimeBaseDir });
      expect(read).toHaveBeenCalledTimes(2);
      expect(scan).toHaveBeenCalledOnce();

      // External turn updates rows[0]'s transcript + recency sidecar.
      const updatedRecency = summary(20).createdAt;
      const transcriptPath = path.join(chats, `${rows[0]!.sessionId}.jsonl`);
      await fs.appendFile(
        transcriptPath,
        `${JSON.stringify({
          type: 'user',
          uuid: `${rows[0]!.sessionId}-user-2`,
          parentUuid: `${rows[0]!.sessionId}-user`,
          sessionId: rows[0]!.sessionId,
          timestamp: updatedRecency,
          version: '1.0.0',
          message: { role: 'user', parts: [{ text: 'follow-up' }] },
          cwd: workspaceCwd,
        })}\n`,
      );
      await fs.writeFile(
        path.join(chats, `${rows[0]!.sessionId}.recency.json`),
        JSON.stringify({ version: 1, recencyAt: updatedRecency }),
      );
      // Force distinct file & directory mtime so fingerprinting reliably sees
      // the change regardless of coarse filesystem clock granularity.
      const bumped = new Date(baseNow + 10_000);
      await fs.utimes(transcriptPath, bumped, bumped);
      await fs.utimes(chats, bumped, bumped);
      fakeNow += 3_000;

      const refreshed = await darwinList(bridge, workspaceCwd, options, {
        runtimeBaseDir,
      });
      expect(refreshed.sessions[0]?.sessionId).toBe(rows[0]!.sessionId);
      expect(refreshed.sessions[0]?.recencyAt).toBe(updatedRecency);
      expect(read).toHaveBeenCalledTimes(3);
      expect(read.mock.calls[2]?.[0]).toBe(rows[0]!.sessionId);
      expect(scan).toHaveBeenCalledOnce();
    } finally {
      nowSpy?.mockRestore();
      darwinInvalidate?.({
        runtimeBaseDir,
        workspaceCwd,
        archiveStates: ['active', 'archived'],
      });
      platformSpy.mockRestore();
      vi.resetModules();
    }
  });
});
