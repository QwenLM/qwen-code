/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readPidfileProcessToken } from '@qwen-code/serve/support/commands/channel/pidfile.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import * as refreshModule from './server/session-pr-refresh.js';
import {
  buildPrWatchOwnerRecord,
  claimPrWatchOwnership,
  defaultPrWatchDir,
  defaultPrWatchUiDir,
  prWatchOwnerPath,
  releaseOwnedPrWatch,
} from './server/pr-watch-store.js';

const SNAPSHOT: BridgeDaemonStatusSnapshot = {
  limits: {
    maxSessions: 20,
    maxPendingPromptsPerSession: 5,
    eventRingSize: 8_000,
    eventRingMaxBytes: 8 * 1024 * 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    journalGrowth: null,
    channelIdleTimeoutMs: 0,
    sessionIdleTimeoutMs: 1_800_000,
    sessionPromptSettledCloseGraceMs: 0,
  },
  sessionCount: 0,
  pendingPermissionCount: 0,
  channelLive: true,
  permissionPolicy: 'first-responder',
  sessions: [],
};

function makeFakeBridge(): HttpAcpBridge {
  return {
    mandatoryLeaseAttested: true,
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    invokeWorkspaceCommand: vi.fn().mockResolvedValue({ configsFailed: 0 }),
    sessionCount: 0,
    pendingPermissionCount: 0,
    activePromptCount: 0,
    activeWork: false,
    activeWorkCoverage: {
      total: 0,
      covered: 0,
      onNegotiatedChannel: 0,
      oldestCoveredReportAt: null,
    },
    lastActivityAt: null,
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(SNAPSHOT),
    isChannelLive: vi.fn().mockReturnValue(true),
  } as unknown as HttpAcpBridge;
}

describe('runQwenServe Managed Local PR-watch UI directory isolation', () => {
  let tmpDir: string | undefined;
  let handle: RunHandle | undefined;
  const claimedDirs: string[] = [];

  afterEach(async () => {
    for (const dir of claimedDirs.splice(0)) {
      await releaseOwnedPrWatch(dir).catch(() => {});
    }
    await handle?.close();
    handle = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  async function bootManagedServe(options: {
    workspace: string;
    dataDirectory?: string;
    productScope: string;
    watchEventsEnv?: string;
  }) {
    vi.stubEnv('QWEN_SESSION_PR_WATCH_EVENTS', options.watchEventsEnv ?? '');
    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (opts) => {
        timerOptions = opts;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          whenIdle: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
          isRefreshAvailable: vi.fn(() => true),
          refreshNow: vi.fn(),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () =>
        makeFakeBridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: options.workspace,
        maxSessions: 1,
        token: 'secret-token',
        requireAuth: true,
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
        installSignalHandlers: false,
        managedLocalWeb: {
          javaUrl: 'http://127.0.0.1:5011',
          signingKey: 'private-signing-key',
          tenantId: 'local',
          actorId: 'owner',
          agentId: 'qwen-code',
          productScope: options.productScope,
          ...(options.dataDirectory !== undefined
            ? { dataDirectory: options.dataDirectory }
            : {}),
        },
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(
      () => expect(timerOptions?.getPrWatchDeps?.()).toBeDefined(),
      {
        timeout: 15_000,
      },
    );
    return timerOptions!.getPrWatchDeps!()!;
  }

  it('isolates observation-only pr-watch-ui under managed dataDirectory so a standalone owner on the same workspace does not block it', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-managed-pr-watch-')),
    );
    const fakeHome = path.join(tmpDir, 'home-qwen');
    const workspace = path.join(tmpDir, 'project');
    const managedDataDir = path.join(tmpDir, 'managed-local');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(managedDataDir, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const standaloneDir = defaultPrWatchUiDir(workspace);
    fs.mkdirSync(standaloneDir, { recursive: true, mode: 0o700 });
    const sleeper = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { stdio: 'ignore' },
    );
    try {
      const childPid = sleeper.pid!;
      fs.writeFileSync(
        prWatchOwnerPath(standaloneDir),
        JSON.stringify({
          ...buildPrWatchOwnerRecord(),
          pid: childPid,
          procStart: readPidfileProcessToken(childPid),
        }),
      );

      const deps = await bootManagedServe({
        workspace,
        dataDirectory: managedDataDir,
        productScope: 'local:install-1',
      });

      expect(deps.drainEnabled).toBe(false);
      expect(deps.watchDir).not.toBe(standaloneDir);
      expect(path.dirname(deps.watchDir)).toBe(
        path.join(managedDataDir, 'pr-watch-ui'),
      );

      const claim = await claimPrWatchOwnership(deps.watchDir, () => {});
      expect(claim.kind).toBe('claimed');
      claimedDirs.push(deps.watchDir);
    } finally {
      sleeper.kill('SIGTERM');
    }
  });

  it('still isolates observation-only pr-watch-ui via productScope when managedLocalWeb omits dataDirectory', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-managed-pr-watch-scope-')),
    );
    const fakeHome = path.join(tmpDir, 'home-qwen');
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const deps = await bootManagedServe({
      workspace,
      productScope: 'local:embedder-only',
    });

    expect(deps.drainEnabled).toBe(false);
    expect(deps.watchDir).not.toBe(defaultPrWatchUiDir(workspace));
    expect(path.dirname(deps.watchDir)).toBe(
      path.join(fakeHome, 'serve', 'pr-watch-ui'),
    );
  });

  it('keeps the shared global pr-watch directory when prompt drain is enabled on Managed Local', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-managed-pr-watch-drain-')),
    );
    const fakeHome = path.join(tmpDir, 'home-qwen');
    const workspace = path.join(tmpDir, 'project');
    const managedDataDir = path.join(tmpDir, 'managed-local');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(managedDataDir, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const deps = await bootManagedServe({
      workspace,
      dataDirectory: managedDataDir,
      productScope: 'local:install-drain',
      watchEventsEnv: 'head_change',
    });

    expect(deps.drainEnabled).not.toBe(false);
    expect(deps.watchDir).toBe(defaultPrWatchDir());
  });
});
