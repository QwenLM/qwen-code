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
import {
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

async function persist(session: BridgeSessionSummary): Promise<void> {
  const project = new Storage(workspaceCwd, runtimeBaseDir).getProjectDir();
  const file = path.join(project, 'chats', `${session.sessionId}.jsonl`);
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
}

function bridgeFor(live: Array<Record<string, unknown>>): {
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
    expect(read).toHaveBeenCalledTimes(2);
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
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[2]?.[0]).toBe(rows[0]!.sessionId);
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

    await listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
      runtimeBaseDir,
    });
    expect(read).toHaveBeenCalledTimes(2);
    init.mockRestore();
  });
});
