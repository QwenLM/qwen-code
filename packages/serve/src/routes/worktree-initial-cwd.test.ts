/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  armBranchFence,
  cleanupOrPreservePostSpawnWorktree,
  cleanupWorktreeAfterFailedSpawn,
  finalizeWorktreeEntryAfterSpawn,
  getWorktreeInitialCwdRejectionKind,
  registerKeptWorktreeAfterDisconnect,
  resolveWorktreeCreateAllowedRoots,
  retireUnusedWorktreePreheat,
  sendWorktreeInitialCwdRejectionResponse,
  startColdWorktreePreheat,
} from './worktree-initial-cwd.js';

describe('worktree-initial-cwd helpers', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-initial-cwd-')),
    );
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('resolves canonical allowed roots for workspace and distinct repo top-level', async () => {
    const repoTop = path.join(tmpRoot, 'repo');
    const subWorkspace = path.join(repoTop, 'packages', 'app');
    const wsWtRoot = path.join(subWorkspace, '.qwen', 'worktrees');
    const topWtRoot = path.join(repoTop, '.qwen', 'worktrees');
    await fs.mkdir(wsWtRoot, { recursive: true });
    await fs.mkdir(topWtRoot, { recursive: true });

    const roots = await resolveWorktreeCreateAllowedRoots(
      subWorkspace,
      ['.qwen', 'worktrees'],
      async () => repoTop,
    );
    expect(roots).toEqual([wsWtRoot, topWtRoot]);
  });

  it('falls back gracefully when getRepoTopLevel rejects or matches workspace', async () => {
    const ws = path.join(tmpRoot, 'ws');
    await fs.mkdir(ws, { recursive: true });

    const sameTop = await resolveWorktreeCreateAllowedRoots(
      ws,
      ['.qwen', 'worktrees'],
      async () => ws,
    );
    expect(sameTop).toEqual([path.join(ws, '.qwen', 'worktrees')]);

    const failedTop = await resolveWorktreeCreateAllowedRoots(
      ws,
      ['.qwen', 'worktrees'],
      async () => {
        throw new Error('git unavailable');
      },
    );
    expect(failedTop).toEqual([path.join(ws, '.qwen', 'worktrees')]);
  });

  it('classifies only known initialCwd rejection errorKinds', () => {
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'directory_not_found' },
      }),
    ).toBe('directory_not_found');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'directory_not_trusted' },
      }),
    ).toBe('directory_not_trusted');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'restrictive_sandbox' },
      }),
    ).toBe('restrictive_sandbox');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'containment_violation' },
      }),
    ).toBe('containment_violation');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'auth_type_enforced' },
      }),
    ).toBeUndefined();
    expect(getWorktreeInitialCwdRejectionKind(null)).toBeUndefined();
    expect(
      getWorktreeInitialCwdRejectionKind(new Error('boom')),
    ).toBeUndefined();
  });

  it('gates cold preheat on isWorkspaceControlLive before isChannelLive and retires only the newly booted channel', async () => {
    const preheat = vi.fn(async () => {});
    const reclaimIdleChannel = vi.fn(async () => true);
    let currentCandidate:
      | { channelId: string; runtimeEpoch: number; lastUsedAt: number }
      | undefined = {
      channelId: 'managed-1',
      runtimeEpoch: 1,
      lastUsedAt: 10,
    };

    const handle = startColdWorktreePreheat({
      isWorkspaceControlLive: () => false,
      isChannelLive: () => true,
      preheat,
      getIdleChannelCandidate: () => currentCandidate,
    });
    expect(handle).toBeDefined();
    expect(preheat).toHaveBeenCalledTimes(1);

    // Must not reclaim the pre-existing idle managed channel.
    retireUnusedWorktreePreheat(
      {
        getIdleChannelCandidate: () => currentCandidate,
        reclaimIdleChannel,
      },
      handle,
    );
    await handle!.promise;
    await Promise.resolve();
    expect(reclaimIdleChannel).not.toHaveBeenCalled();

    // Must reclaim a newly booted workspace-control channel (fresh handle:
    // retirement is idempotent per handle).
    currentCandidate = {
      channelId: 'legacy-2',
      runtimeEpoch: 2,
      lastUsedAt: 20,
    };
    const freshHandle = startColdWorktreePreheat({
      isWorkspaceControlLive: () => false,
      isChannelLive: () => true,
      preheat,
      getIdleChannelCandidate: () => undefined,
    });
    retireUnusedWorktreePreheat(
      {
        getIdleChannelCandidate: () => currentCandidate,
        reclaimIdleChannel,
      },
      freshHandle,
    );
    await freshHandle!.promise;
    await new Promise((r) => setTimeout(r, 0));
    expect(reclaimIdleChannel).toHaveBeenCalledWith(currentCandidate);
  });

  it('registers one reclaim callback when the same preheat handle is retired twice', async () => {
    const preheat = vi.fn(async () => {});
    const reclaimIdleChannel = vi.fn(async () => true);
    const handle = startColdWorktreePreheat({
      isWorkspaceControlLive: () => false,
      isChannelLive: () => false,
      preheat,
      getIdleChannelCandidate: () => undefined,
    });
    const bridge = {
      getIdleChannelCandidate: () => ({
        channelId: 'concurrent-preheat',
        runtimeEpoch: 9,
        lastUsedAt: 99,
      }),
      reclaimIdleChannel,
    };

    // Per-handle idempotency only: a second retire of the SAME handle must not
    // register a second callback. This says nothing about a concurrent
    // request's channel — that race is #19590 and is not closed here.
    retireUnusedWorktreePreheat(bridge, handle);
    retireUnusedWorktreePreheat(bridge, handle);
    await handle!.promise;
    await new Promise((r) => setTimeout(r, 0));
    expect(reclaimIdleChannel).toHaveBeenCalledTimes(1);
    expect(handle!.retired).toBe(true);
  });

  it('defers failed-spawn worktree removal until teardown settles and preserves with warning on inconclusive teardown', async () => {
    const removeWorktree = vi.fn(async () => {});
    const warn = vi.fn();
    const daemonLog = { warn } as unknown as DaemonLogger;
    const worktreeMeta = {
      slug: 'wt-1',
      path: '/repo/.qwen/worktrees/wt-1',
      branch: 'worktree-wt-1',
    };

    let resolveTeardown!: (closed: boolean) => void;
    const deferred = new Promise<boolean>((r) => {
      resolveTeardown = r;
    });

    await cleanupWorktreeAfterFailedSpawn({
      err: new Error('timeout'),
      worktreeMeta,
      removeWorktree,
      failedSpawnTeardowns: [deferred],
      startupConfigRemoved: undefined,
      removalFailureMessage: 'removal failed',
      daemonLog,
    });
    expect(removeWorktree).not.toHaveBeenCalled();

    resolveTeardown(true);
    await deferred;
    await new Promise((r) => setTimeout(r, 0));
    expect(removeWorktree).toHaveBeenCalledTimes(1);

    removeWorktree.mockClear();
    await cleanupWorktreeAfterFailedSpawn({
      err: new Error('timeout'),
      worktreeMeta,
      removeWorktree,
      failedSpawnTeardowns: [Promise.resolve(false)],
      startupConfigRemoved: undefined,
      removalFailureMessage: 'removal failed',
      daemonLog,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('preserving worktree'),
      expect.objectContaining(worktreeMeta),
    );

    // Definitive startupConfigRemoved=true overrides an earlier failed-spawn teardown=false.
    removeWorktree.mockClear();
    await cleanupWorktreeAfterFailedSpawn({
      err: new Error('startup_config_rejected'),
      worktreeMeta,
      removeWorktree,
      failedSpawnTeardowns: [Promise.resolve(false)],
      startupConfigRemoved: true,
      removalFailureMessage: 'removal failed',
      daemonLog,
    });
    expect(removeWorktree).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: 'resolves { success: false } (the real service contract)',
      removeWorktree: async () => ({
        success: false as const,
        error: 'Failed to remove worktree: index.lock held',
      }),
      expectedError: 'Failed to remove worktree: index.lock held',
    },
    {
      label: 'rejects',
      removeWorktree: async () => {
        throw new Error('index.lock held');
      },
      expectedError: 'index.lock held',
    },
  ])(
    'names slug/path/branch when a failed-spawn checkout removal $label',
    async ({ removeWorktree, expectedError }) => {
      const warn = vi.fn();
      const daemonLog = { warn } as unknown as DaemonLogger;
      const worktreeMeta = {
        slug: 'wt-orphan',
        path: '/repo/.qwen/worktrees/wt-orphan',
        branch: 'worktree-wt-orphan',
      };

      await cleanupWorktreeAfterFailedSpawn({
        err: new Error('spawn failed'),
        worktreeMeta,
        removeWorktree,
        failedSpawnTeardowns: [],
        startupConfigRemoved: undefined,
        removalFailureMessage: 'worktree removal failed during rollback',
        daemonLog,
      });

      expect(warn).toHaveBeenCalledWith(
        'worktree removal failed during rollback',
        expect.objectContaining({
          slug: 'wt-orphan',
          path: '/repo/.qwen/worktrees/wt-orphan',
          branch: 'worktree-wt-orphan',
          error: expectedError,
        }),
      );
    },
  );

  it('treats a void or successful removal result as success and logs nothing', async () => {
    for (const removeWorktree of [
      async () => undefined,
      async () => ({ success: true as const }),
    ]) {
      const warn = vi.fn();
      await cleanupWorktreeAfterFailedSpawn({
        err: new Error('spawn failed'),
        worktreeMeta: {
          slug: 'ok',
          path: '/repo/.qwen/worktrees/ok',
          branch: '',
        },
        removeWorktree,
        failedSpawnTeardowns: [],
        startupConfigRemoved: undefined,
        removalFailureMessage: 'worktree removal failed during rollback',
        daemonLog: { warn } as unknown as DaemonLogger,
      });
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it.each([
    {
      label: 'reports { success: false }',
      rejects: false,
      expectedError: 'index.lock held',
    },
    { label: 'rejects', rejects: true, expectedError: 'index.lock held' },
  ])(
    'names the checkout when relocation rollback removal $label',
    async ({ rejects, expectedError }) => {
      const warn = vi.fn();
      const daemonLog = { warn } as unknown as DaemonLogger;
      const wtDir = path.join(tmpRoot, 'wt-reloc-fail');
      await fs.mkdir(wtDir, { recursive: true });
      let statusCode = 0;
      const res = {
        status: (code: number) => {
          statusCode = code;
          return { json: () => {} };
        },
      };

      const result = await finalizeWorktreeEntryAfterSpawn({
        bridge: {
          changeSessionCwd: vi.fn(async () => {
            throw new Error('cd timed out');
          }),
          setSessionWorktree: vi.fn(),
        },
        session: { sessionId: 'sess-reloc-fail', workspaceCwd: tmpRoot },
        workspaceCwd: tmpRoot,
        worktreeMeta: {
          slug: 'wt-reloc-fail',
          path: wtDir,
          branch: 'worktree-x',
        },
        allowedRoots: [tmpRoot],
        deleteOrphanSession: async () => true,
        removeWorktree: async () => {
          if (rejects) throw new Error('index.lock held');
          return { success: false as const, error: 'index.lock held' };
        },
        res,
        daemonLog,
      });

      expect(result).toBeUndefined();
      expect(statusCode).toBe(500);
      expect(warn).toHaveBeenCalledWith(
        'worktree removal failed during relocation rollback',
        expect.objectContaining({
          sessionId: 'sess-reloc-fail',
          slug: 'wt-reloc-fail',
          path: wtDir,
          branch: 'worktree-x',
          error: expectedError,
        }),
      );
    },
  );

  it('registers a kept worktree after disconnect without touching any response or rollback path', async () => {
    const wtDir = path.join(tmpRoot, 'wt-kept-ok');
    await fs.mkdir(wtDir, { recursive: true });
    const warn = vi.fn();
    const setSessionWorktree = vi.fn();
    const persist = vi.fn(async () => {});
    const session = {
      sessionId: 'sess-kept-ok',
      workspaceCwd: tmpRoot,
      currentCwd: wtDir,
    };

    const canonical = await registerKeptWorktreeAfterDisconnect({
      bridge: {
        changeSessionCwd: vi.fn(),
        setSessionWorktree,
      },
      session,
      workspaceCwd: tmpRoot,
      worktreeMeta: { slug: 'wt-kept-ok', path: wtDir, branch: 'worktree-ok' },
      allowedRoots: [tmpRoot],
      persist,
      daemonLog: { warn } as unknown as DaemonLogger,
    });

    expect(canonical.path).toBe(wtDir);
    expect(setSessionWorktree).toHaveBeenCalledWith('sess-kept-ok', canonical);
    expect(persist).toHaveBeenCalledWith(canonical);
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      'preserving worktree because the disconnected session is still in use',
    ]);
  });

  it('logs and preserves a kept worktree when relocation fails instead of tearing it down', async () => {
    const wtDir = path.join(tmpRoot, 'wt-kept-reloc-fail');
    await fs.mkdir(wtDir, { recursive: true });
    const warn = vi.fn();
    const setSessionWorktree = vi.fn();
    const persist = vi.fn(async () => {});

    const canonical = await registerKeptWorktreeAfterDisconnect({
      bridge: {
        changeSessionCwd: vi.fn(async () => {
          throw new Error('cd refused');
        }),
        setSessionWorktree,
      },
      session: { sessionId: 'sess-kept-fail', workspaceCwd: tmpRoot },
      workspaceCwd: tmpRoot,
      worktreeMeta: {
        slug: 'wt-kept-fail',
        path: wtDir,
        branch: 'worktree-fail',
      },
      allowedRoots: [tmpRoot],
      persist,
      daemonLog: { warn } as unknown as DaemonLogger,
    });

    expect(canonical.path).toBe(wtDir);
    expect(setSessionWorktree).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      'kept worktree registration failed after disconnect',
      'preserving worktree because the disconnected session is still in use',
    ]);
    expect(warn).toHaveBeenCalledWith(
      'kept worktree registration failed after disconnect',
      {
        sessionId: 'sess-kept-fail',
        slug: 'wt-kept-fail',
        error: 'cd refused',
      },
    );
  });

  it('preserves the canonical checkout warning when kept persistence fails', async () => {
    const wtDir = path.join(tmpRoot, 'wt-kept-persist-fail');
    await fs.mkdir(wtDir, { recursive: true });
    const warn = vi.fn();

    await registerKeptWorktreeAfterDisconnect({
      bridge: {
        changeSessionCwd: vi.fn(),
        setSessionWorktree: vi.fn(),
      },
      session: {
        sessionId: 'sess-kept-persist',
        workspaceCwd: tmpRoot,
        currentCwd: wtDir,
      },
      workspaceCwd: tmpRoot,
      worktreeMeta: {
        slug: 'wt-kept-persist',
        path: wtDir,
        branch: 'worktree-persist',
      },
      allowedRoots: [tmpRoot],
      persist: async () => {
        throw new Error('disk full');
      },
      daemonLog: { warn } as unknown as DaemonLogger,
    });

    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      'kept worktree registration failed after disconnect',
      'preserving worktree because the disconnected session is still in use',
    ]);
    expect(warn).toHaveBeenCalledWith(
      'kept worktree registration failed after disconnect',
      {
        sessionId: 'sess-kept-persist',
        slug: 'wt-kept-persist',
        error: 'disk full',
      },
    );
  });

  it.each([
    { label: 'reports { success: false }', rejects: false },
    { label: 'rejects', rejects: true },
  ])(
    'names the checkout when a post-spawn rollback removal $label',
    async ({ rejects }) => {
      const warn = vi.fn();
      const worktreeMeta = {
        slug: 'wt-post',
        path: '/repo/.qwen/worktrees/wt-post',
        branch: 'worktree-wt-post',
        sessionId: 'sess-post',
      };

      await cleanupOrPreservePostSpawnWorktree({
        worktreeMeta,
        enteredWorktreeDuringSpawn: true,
        removedSession: true,
        removeWorktree: async () => {
          if (rejects) throw new Error('permission denied');
          return { success: false as const, error: 'permission denied' };
        },
        preserveMessage: 'preserving worktree',
        removalFailureMessage:
          'worktree removal failed during post-spawn rollback',
        daemonLog: { warn } as unknown as DaemonLogger,
      });

      expect(warn).toHaveBeenCalledWith(
        'worktree removal failed during post-spawn rollback',
        expect.objectContaining({
          sessionId: 'sess-post',
          slug: 'wt-post',
          path: '/repo/.qwen/worktrees/wt-post',
          branch: 'worktree-wt-post',
          error: 'permission denied',
        }),
      );
    },
  );

  it('treats a rejected teardown settlement as inconclusive and preserves the checkout', async () => {
    const removeWorktree = vi.fn(async () => {});
    const warn = vi.fn();
    const daemonLog = { warn } as unknown as DaemonLogger;
    const worktreeMeta = {
      slug: 'wt-reject',
      path: '/repo/.qwen/worktrees/wt-reject',
      branch: '',
    };

    await cleanupWorktreeAfterFailedSpawn({
      err: new Error('spawn failed'),
      worktreeMeta,
      removeWorktree,
      failedSpawnTeardowns: [Promise.reject(new Error('kill prefix threw'))],
      startupConfigRemoved: undefined,
      removalFailureMessage: 'removal failed',
      daemonLog,
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(removeWorktree).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('preserving worktree after failed spawn'),
      expect.objectContaining(worktreeMeta),
    );
  });

  it('maps user-actionable initialCwd rejections to 403/400/403 and the containment fallback to 500, with paths matching error-response.ts (R2-5)', () => {
    const warn = vi.fn();
    const daemonLog = { warn } as unknown as DaemonLogger;
    const captureRes = () => {
      let statusCode = 0;
      let payload: unknown;
      const res = {
        status: (code: number) => {
          statusCode = code;
          return {
            json: (body: unknown) => {
              payload = body;
            },
          };
        },
      };
      return { res, getResult: () => ({ statusCode, payload }) };
    };

    const cases = [
      {
        // Plain JSON-RPC error object (not `instanceof Error`) as emitted over ACP stdio.
        err: {
          code: -32001,
          message: 'Directory not trusted: /wt/a',
          data: { errorKind: 'directory_not_trusted', path: '/wt/a' },
        },
        expectedStatus: 403,
        expectedPayload: {
          error: 'Directory not trusted: /wt/a',
          code: 'directory_not_trusted',
          path: '/wt/a',
        },
      },
      {
        err: Object.assign(new Error('Directory not found: /wt/missing'), {
          data: { errorKind: 'directory_not_found', path: '/wt/missing' },
        }),
        expectedStatus: 400,
        expectedPayload: {
          error: 'Directory not found: /wt/missing',
          code: 'directory_not_found',
          path: '/wt/missing',
        },
      },
      {
        err: Object.assign(new Error('Restrictive sandbox mode active'), {
          data: { errorKind: 'restrictive_sandbox' },
        }),
        expectedStatus: 403,
        expectedPayload: {
          error: 'Restrictive sandbox mode active',
          code: 'restrictive_sandbox',
        },
      },
      {
        err: Object.assign(new Error('Path outside allowed roots'), {
          data: { errorKind: 'containment_violation', path: '/outside' },
        }),
        expectedStatus: 500,
        expectedPayload: {
          error: 'Failed to relocate session into worktree',
          code: 'worktree_relocate_failed',
        },
      },
    ];

    for (const c of cases) {
      const cap = captureRes();
      expect(
        sendWorktreeInitialCwdRejectionResponse(
          cap.res,
          { slug: 'wt-1' },
          c.err,
          daemonLog,
        ),
      ).toBe(true);
      expect(cap.getResult()).toEqual({
        statusCode: c.expectedStatus,
        payload: c.expectedPayload,
      });
    }
  });

  it('logs slug/path/branch warning when relocation rollback preserves checkout due to inconclusive session delete (R2-2)', async () => {
    const warn = vi.fn();
    const daemonLog = { warn } as unknown as DaemonLogger;
    const removeWorktree = vi.fn(async () => {});
    const wtDir = path.join(tmpRoot, 'wt-reloc-preserve');
    await fs.mkdir(wtDir, { recursive: true });
    let statusCode = 0;
    const res = {
      status: (code: number) => {
        statusCode = code;
        return { json: () => {} };
      },
    };

    const result = await finalizeWorktreeEntryAfterSpawn({
      bridge: {
        changeSessionCwd: vi.fn(async () => {
          throw new Error('cd timed out');
        }),
        setSessionWorktree: vi.fn(),
      },
      session: { sessionId: 'sess-reloc', workspaceCwd: tmpRoot },
      workspaceCwd: tmpRoot,
      worktreeMeta: { slug: 'wt-reloc', path: wtDir, branch: '' },
      allowedRoots: [tmpRoot],
      deleteOrphanSession: async () => false,
      removeWorktree,
      res,
      daemonLog,
    });

    expect(result).toBeUndefined();
    expect(statusCode).toBe(500);
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('preserving worktree after relocation failure'),
      expect.objectContaining({
        sessionId: 'sess-reloc',
        slug: 'wt-reloc',
        path: wtDir,
        branch: '',
      }),
    );
  });

  it.each([
    {
      label: 'an initialCwd rejection',
      err: Object.assign(new Error('Path outside allowed roots'), {
        data: { errorKind: 'containment_violation', path: '/outside' },
      }),
      startupConfigRemoved: undefined,
    },
    {
      label: 'a definite startup-config removal',
      err: new Error('startup_config_rejected'),
      startupConfigRemoved: true,
    },
  ])(
    'names the checkout when removal fails after $label',
    async ({ err, startupConfigRemoved }) => {
      const warn = vi.fn();
      const worktreeMeta = {
        slug: 'wt-early',
        path: '/repo/.qwen/worktrees/wt-early',
        branch: 'worktree-wt-early',
      };

      await cleanupWorktreeAfterFailedSpawn({
        err,
        worktreeMeta,
        removeWorktree: async () => ({
          success: false as const,
          error: 'Failed to remove worktree: index.lock held',
        }),
        failedSpawnTeardowns: [],
        startupConfigRemoved,
        removalFailureMessage: 'worktree removal failed during rollback',
        daemonLog: { warn } as unknown as DaemonLogger,
      });

      expect(warn).toHaveBeenCalledWith(
        'worktree removal failed during rollback',
        expect.objectContaining({
          slug: 'wt-early',
          path: '/repo/.qwen/worktrees/wt-early',
          branch: 'worktree-wt-early',
          error: 'Failed to remove worktree: index.lock held',
        }),
      );
    },
  );

  describe('branch reset-pending fence helpers', () => {
    it('arms an owned fence and releases only its own token', () => {
      const tokens = new Set<symbol>();
      const bridge = {
        getSessionSummary: () => ({
          hasActivePrompt: false,
          hasActiveSideRequest: false,
          pendingPromptCount: 0,
        }),
        isSessionResetPending: () => tokens.size > 0,
        acquireSessionResetPending: () => {
          const token = Symbol('fence');
          tokens.add(token);
          return () => tokens.delete(token);
        },
        setSessionResetPending: vi.fn(),
        clearSessionResetPending: vi.fn(),
      };

      const release = armBranchFence(bridge, 'session-1');
      expect(tokens.size).toBe(1);
      release();
      expect(tokens.size).toBe(0);
      release();
      expect(tokens.size).toBe(0);
      expect(bridge.setSessionResetPending).not.toHaveBeenCalled();
      expect(bridge.clearSessionResetPending).not.toHaveBeenCalled();
    });

    it('releases its fence when the post-arm busy recheck fails', () => {
      const tokens = new Set<symbol>();
      let busy = false;
      const bridge = {
        getSessionSummary: () => ({
          hasActivePrompt: false,
          hasActiveSideRequest: busy,
          pendingPromptCount: 0,
        }),
        isSessionResetPending: () => tokens.size > 0,
        acquireSessionResetPending: () => {
          const token = Symbol('fence');
          tokens.add(token);
          busy = true;
          return () => tokens.delete(token);
        },
      };

      expect(() => armBranchFence(bridge, 'session-1')).toThrow();
      expect(tokens.size).toBe(0);
    });

    it('rejects before arming when a reset barrier is already pending', () => {
      const acquire = vi.fn();
      const bridge = {
        getSessionSummary: () => ({
          hasActivePrompt: false,
          pendingPromptCount: 0,
        }),
        isSessionResetPending: () => true,
        acquireSessionResetPending: acquire,
      };

      expect(() => armBranchFence(bridge, 'session-1')).toThrow();
      expect(acquire).not.toHaveBeenCalled();
    });
  });
});
