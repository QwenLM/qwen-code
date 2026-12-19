/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { upsertSessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { readPidfileProcessToken } from '@qwen-code/serve/support/commands/channel/pidfile.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { resolvePrWatchSubscription } from './pr-watch-config.js';
import {
  createPrWatchDeps,
  resolveManagedLocalPrWatchUiDirOptions,
} from './pr-watch-deps.js';
import {
  buildPrWatchOwnerRecord,
  claimPrWatchOwnership,
  defaultPrWatchDir,
  defaultPrWatchUiDir,
  prWatchOwnerPath,
} from './pr-watch-store.js';
import { refreshBoundSessionPr } from './session-pr-refresh.js';

const SESSION_ID = '00000000-0000-4000-8000-000000000911';
const ALLOWED_HOSTS = new Set(['github.com']);
const PR_URL = 'https://github.com/o/r/pull/42';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.realpath(
    await fsp.mkdtemp(path.join(os.tmpdir(), prefix)),
  );
  tempDirs.push(dir);
  return dir;
}

async function seedSessionBinding(
  workspaceCwd: string,
  runtimeBaseDir: string,
): Promise<WorkspaceRuntime> {
  const runtime = {
    workspaceId: 'ws-owner-blocked',
    workspaceCwd,
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: runtimeBaseDir,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: {
      markSessionCatalogChanged: vi.fn(),
      listWorkspaceSessions: vi.fn(() => []),
      detachClient: vi.fn(async () => {}),
      killSession: vi.fn(async () => {}),
    },
  } as unknown as WorkspaceRuntime;

  const service = createWorkspaceRuntimeSessionService(runtime);
  const prPath = service.getPrSessionPathForArchiveState(SESSION_ID, 'active');
  const chatsDir = path.dirname(prPath);
  await fsp.mkdir(chatsDir, { recursive: true });
  await fsp.writeFile(
    path.join(chatsDir, `${SESSION_ID}.jsonl`),
    `${JSON.stringify({
      uuid: `${SESSION_ID}-u1`,
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-12-18T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hi' }] },
      cwd: workspaceCwd,
    })}\n`,
    'utf8',
  );
  await upsertSessionPr(prPath, {
    number: 42,
    url: PR_URL,
    state: 'open',
  });
  return runtime;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('PR watch UI directory isolation and owner-blocked diagnostics', () => {
  it('keeps defaultPrWatchUiDir backward-compatible and isolates scoped/baseDir paths', async () => {
    const fakeHome = await makeTempDir('qwen-pr-watch-home-');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);
    const workspace = '/Users/example/repo';
    const legacyDigest = createHash('sha256')
      .update(workspace)
      .digest('hex')
      .slice(0, 16);

    const standaloneDir = defaultPrWatchUiDir(workspace);
    expect(standaloneDir).toBe(
      path.join(fakeHome, 'serve', 'pr-watch-ui', legacyDigest),
    );
    // Whitespace-only options collapse back to the unscoped default.
    expect(
      defaultPrWatchUiDir(workspace, { baseDir: '   ', scopeKey: '  ' }),
    ).toBe(standaloneDir);

    const managedDataDir = await makeTempDir('qwen-managed-data-');
    const managedDir = defaultPrWatchUiDir(
      workspace,
      resolveManagedLocalPrWatchUiDirOptions({
        dataDirectory: managedDataDir,
        productScope: 'local:inst-1',
      }),
    );
    expect(path.dirname(managedDir)).toBe(
      path.join(managedDataDir, 'pr-watch-ui'),
    );
    expect(managedDir).not.toBe(standaloneDir);

    // Even if baseDir somehow points at <globalQwenDir>/serve, scopeKey keeps
    // the digest distinct from the standalone daemon's directory.
    const sameBaseManaged = defaultPrWatchUiDir(
      workspace,
      resolveManagedLocalPrWatchUiDirOptions({
        dataDirectory: path.join(fakeHome, 'serve'),
        productScope: 'local:inst-1',
      }),
    );
    expect(sameBaseManaged).not.toBe(standaloneDir);

    // Without dataDirectory, productScope still isolates managed instances from
    // standalone and from each other.
    const scopeA = defaultPrWatchUiDir(
      workspace,
      resolveManagedLocalPrWatchUiDirOptions({ productScope: 'local:inst-a' }),
    );
    const scopeB = defaultPrWatchUiDir(
      workspace,
      resolveManagedLocalPrWatchUiDirOptions({ productScope: 'local:inst-b' }),
    );
    expect(scopeA).not.toBe(standaloneDir);
    expect(scopeB).not.toBe(standaloneDir);
    expect(scopeA).not.toBe(scopeB);
  });

  it('uses uiWatchDirOptions for observation-only deps while keeping global pr-watch for drain', async () => {
    const fakeHome = await makeTempDir('qwen-pr-watch-deps-home-');
    const managedDataDir = await makeTempDir('qwen-pr-watch-deps-managed-');
    const workspace = await makeTempDir('qwen-pr-watch-deps-ws-');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const runtime = {
      workspaceCwd: workspace,
      workspaceId: 'ws-1',
      primary: true,
      trusted: true,
      bridge: {
        listWorkspaceSessions: vi.fn(() => []),
        detachClient: vi.fn(async () => {}),
        killSession: vi.fn(async () => {}),
      },
    } as unknown as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([runtime]);
    const common = {
      workspaceRegistry: registry,
      wakeDormant: false,
      archiveCoordinator: () => undefined,
      restore: vi.fn(),
      hostedGithubChannels: () => [],
      log: () => {},
    };
    const emptySub = resolvePrWatchSubscription(
      {
        events: new Set(),
        explicit: false,
        wakeDormant: false,
        actions: undefined,
      },
      [],
    );
    const managedOpts = resolveManagedLocalPrWatchUiDirOptions({
      dataDirectory: managedDataDir,
      productScope: 'local:test',
    });

    const standalone = createPrWatchDeps({
      ...common,
      subscription: emptySub,
    });
    const managed = createPrWatchDeps({
      ...common,
      subscription: emptySub,
      uiWatchDirOptions: managedOpts,
    });

    expect(managed.drainEnabled).toBe(false);
    expect(managed.watch.watchDir).not.toBe(standalone.watch.watchDir);
    expect(path.dirname(managed.watch.watchDir)).toBe(
      path.join(managedDataDir, 'pr-watch-ui'),
    );

    const activeSub = resolvePrWatchSubscription(
      {
        events: new Set(['ci_failure']),
        explicit: true,
        wakeDormant: false,
        actions: undefined,
      },
      [],
    );
    const managedDraining = createPrWatchDeps({
      ...common,
      subscription: activeSub,
      uiWatchDirOptions: managedOpts,
    });
    expect(managedDraining.drainEnabled).toBe(true);
    expect(managedDraining.watch.watchDir).toBe(defaultPrWatchDir());
  });

  it('reports the live owner PID without leaking filesystem paths when refresh is blocked', async () => {
    const workspace = await makeTempDir('qwen-refresh-live-ws-');
    const runtimeBase = await makeTempDir('qwen-refresh-live-rt-');
    const watchDir = await makeTempDir('qwen-refresh-live-watch-');
    const runtime = await seedSessionBinding(workspace, runtimeBase);

    const sleeper = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { stdio: 'ignore' },
    );
    try {
      const childPid = sleeper.pid!;
      await fsp.writeFile(
        prWatchOwnerPath(watchDir),
        JSON.stringify({
          ...buildPrWatchOwnerRecord(),
          pid: childPid,
          procStart: readPidfileProcessToken(childPid),
        }),
      );

      const claim = await claimPrWatchOwnership(watchDir, () => {});
      expect(claim).toMatchObject({
        kind: 'blocked',
        ownerPid: childPid,
      });

      const view = vi.fn();
      const result = await refreshBoundSessionPr(runtime, SESSION_ID, 42, {
        prWatch: {
          watchDir,
          locks: new PathMutexRegistry(),
          allowedHosts: ALLOWED_HOSTS,
          viewPullRequest: view,
          log: () => {},
        },
        onClaimed: vi.fn(),
      });

      expect(result).toEqual({
        kind: 'error',
        status: 503,
        code: 'pr_watch_owner_blocked',
        message: `The PR watch is owned by another daemon (PID ${childPid}); stop that daemon or try again later.`,
        retryable: true,
      });
      if (result.kind === 'error') {
        expect(result.message).not.toContain(watchDir);
      }
      expect(view).not.toHaveBeenCalled();
    } finally {
      sleeper.kill('SIGTERM');
    }
  });

  it('distinguishes an unverified owner record from a live local PID', async () => {
    const workspace = await makeTempDir('qwen-refresh-unverified-ws-');
    const runtimeBase = await makeTempDir('qwen-refresh-unverified-rt-');
    const watchDir = await makeTempDir('qwen-refresh-unverified-watch-');
    const runtime = await seedSessionBinding(workspace, runtimeBase);

    await fsp.writeFile(
      prWatchOwnerPath(watchDir),
      JSON.stringify({
        pid: 424242,
        procStart: '00000000-0000-0000-0000-000000000000:12345',
        pidNs: 999999999,
        startedAt: '2026-12-01T00:00:00.000Z',
      }),
    );

    const claim = await claimPrWatchOwnership(watchDir, () => {});
    expect(claim.kind).toBe('blocked');
    if (claim.kind === 'blocked') {
      expect(claim.unverifiedOwner).toBe(true);
      expect(claim.ownerPid).toBeUndefined();
    }

    const result = await refreshBoundSessionPr(runtime, SESSION_ID, 42, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
        viewPullRequest: vi.fn(),
        log: () => {},
      },
      onClaimed: vi.fn(),
    });

    expect(result).toEqual({
      kind: 'error',
      status: 503,
      code: 'pr_watch_owner_blocked',
      message:
        'The PR watch has an unverified owner record from a previous boot or another host; check the daemon log for recovery steps.',
      retryable: true,
    });
    if (result.kind === 'error') {
      expect(result.message).not.toContain('424242');
      expect(result.message).not.toContain(watchDir);
    }
  });

  it('reports a generic lock-claim message when owner.pid cannot be read as a regular file', async () => {
    const workspace = await makeTempDir('qwen-refresh-io-ws-');
    const runtimeBase = await makeTempDir('qwen-refresh-io-rt-');
    const watchDir = await makeTempDir('qwen-refresh-io-watch-');
    const runtime = await seedSessionBinding(workspace, runtimeBase);

    await fsp.mkdir(prWatchOwnerPath(watchDir));

    const claim = await claimPrWatchOwnership(watchDir, () => {});
    expect(claim.kind).toBe('blocked');
    if (claim.kind === 'blocked') {
      expect(claim.ownerPid).toBeUndefined();
      expect(claim.unverifiedOwner).toBeUndefined();
    }

    const result = await refreshBoundSessionPr(runtime, SESSION_ID, 42, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
        viewPullRequest: vi.fn(),
        log: () => {},
      },
      onClaimed: vi.fn(),
    });

    expect(result).toEqual({
      kind: 'error',
      status: 503,
      code: 'pr_watch_owner_blocked',
      message:
        'The PR watch lock could not be claimed; check the daemon log and try again later.',
      retryable: true,
    });
    if (result.kind === 'error') {
      expect(result.message).not.toContain(watchDir);
    }
  });

  it('allows a managed-local refresh to succeed on the same primary workspace while standalone owns pr-watch-ui', async () => {
    const fakeHome = await makeTempDir('qwen-coexist-home-');
    const managedDataDir = await makeTempDir('qwen-coexist-managed-');
    const workspace = await makeTempDir('qwen-coexist-ws-');
    const runtimeBase = await makeTempDir('qwen-coexist-rt-');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);
    const runtime = await seedSessionBinding(workspace, runtimeBase);

    const standaloneDir = defaultPrWatchUiDir(workspace);
    const managedDir = defaultPrWatchUiDir(
      workspace,
      resolveManagedLocalPrWatchUiDirOptions({
        dataDirectory: managedDataDir,
        productScope: 'local:coexist',
      }),
    );

    const sleeper = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { stdio: 'ignore' },
    );
    try {
      const childPid = sleeper.pid!;
      await fsp.mkdir(standaloneDir, { recursive: true, mode: 0o700 });
      await fsp.writeFile(
        prWatchOwnerPath(standaloneDir),
        JSON.stringify({
          ...buildPrWatchOwnerRecord(),
          pid: childPid,
          procStart: readPidfileProcessToken(childPid),
        }),
      );

      const onClaimed = vi.fn();
      const viewPullRequest = vi.fn(async () => ({
        kind: 'ok' as const,
        view: {
          url: PR_URL,
          title: 'Managed coexist PR',
          headSha: 'abc1234',
          headRefName: 'fix/coexist',
          baseRefName: 'main',
          state: 'open' as const,
          isDraft: false,
          mergeStateStatus: 'clean' as const,
          checks: 'passing' as const,
          failingChecks: [],
        },
      }));

      const result = await refreshBoundSessionPr(runtime, SESSION_ID, 42, {
        prWatch: {
          watchDir: managedDir,
          locks: new PathMutexRegistry(),
          allowedHosts: ALLOWED_HOSTS,
          viewPullRequest,
          log: () => {},
        },
        onClaimed,
      });

      expect(result.kind).toBe('ok');
      expect(onClaimed).toHaveBeenCalledTimes(1);
      expect(viewPullRequest).toHaveBeenCalledTimes(1);
      expect(
        JSON.parse(await fsp.readFile(prWatchOwnerPath(standaloneDir), 'utf8'))
          .pid,
      ).toBe(childPid);
      expect(
        JSON.parse(await fsp.readFile(prWatchOwnerPath(managedDir), 'utf8'))
          .pid,
      ).toBe(process.pid);
    } finally {
      sleeper.kill('SIGTERM');
    }
  });
});
