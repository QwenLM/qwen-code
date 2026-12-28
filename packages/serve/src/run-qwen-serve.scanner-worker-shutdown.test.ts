/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import * as diskSpaceModule from './disk-space-monitor.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';

const mocks = vi.hoisted(() => ({
  acquireLifecycle: vi.fn(),
  cleanup: vi.fn(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/session-scanner-worker-lifecycle.js',
  () => ({
    acquireSessionScannerWorkerLifecycle: mocks.acquireLifecycle,
  }),
);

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

const DISK_SNAPSHOT: DiskSpaceSnapshot = {
  enabled: false,
  level: 'ok',
  sampledAtMs: 0,
  mounts: [],
};

function bridge(): HttpAcpBridge {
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

describe('runQwenServe scanner worker lifecycle ownership', () => {
  let tmpDir: string;
  let handle: RunHandle | undefined;

  beforeEach(() => {
    mocks.acquireLifecycle.mockReset().mockReturnValue(mocks.cleanup);
    mocks.cleanup.mockReset().mockResolvedValue(undefined);
    vi.spyOn(diskSpaceModule, 'createManagedDiskSpaceSource').mockReturnValue({
      getSnapshot: () => DISK_SNAPSHOT,
      dispose: vi.fn(),
    });
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
  });

  afterEach(async () => {
    await handle?.close().catch(() => undefined);
    handle = undefined;
    vi.restoreAllMocks();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function start(): Promise<void> {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-scanner-shutdown-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace, { recursive: true });
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );
  }

  it('acquires the shared lifecycle once and defers its cleanup until close', async () => {
    await start();

    expect(mocks.acquireLifecycle).toHaveBeenCalledTimes(1);
    expect(mocks.acquireLifecycle).toHaveBeenCalledWith();
    expect(mocks.cleanup).not.toHaveBeenCalled();

    await handle!.close();
    handle = undefined;

    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
  });

  it('runs the lifecycle cleanup only once across repeated closes', async () => {
    await start();
    const closing = handle!;
    handle = undefined;

    await closing.close();
    await closing.close();

    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
  });

  it('surfaces a rejecting lifecycle cleanup from close', async () => {
    mocks.cleanup.mockRejectedValue(new Error('scanner shutdown failed'));
    await start();
    const closing = handle!;
    handle = undefined;

    await expect(closing.close()).rejects.toThrow('scanner shutdown failed');
  });
});
