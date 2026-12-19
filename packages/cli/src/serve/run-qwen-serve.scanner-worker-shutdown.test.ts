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
  acquire: vi.fn(),
  isEnabled: vi.fn(),
  hasActiveOwners: vi.fn(),
  shutdown: vi.fn(),
  release: vi.fn(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/session-scanner-worker.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/session-scanner-worker.js')
      >();
    return {
      ...actual,
      acquireSessionScannerWorkerMode: mocks.acquire,
      isSessionScannerWorkerEnabled: mocks.isEnabled,
      hasActiveSessionScannerWorkerOwners: mocks.hasActiveOwners,
      shutdownSessionScannerWorkers: mocks.shutdown,
    };
  },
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

describe('runQwenServe scanner-worker lifecycle wiring', () => {
  let tmpDir: string;
  let handle: RunHandle | undefined;
  let dispose: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mocks.acquire.mockReset().mockReturnValue(mocks.release);
    mocks.isEnabled.mockReset().mockReturnValue(false);
    mocks.hasActiveOwners.mockReset().mockReturnValue(false);
    mocks.shutdown.mockReset().mockResolvedValue(undefined);
    mocks.release.mockReset();
    dispose = vi.fn();
    vi.spyOn(diskSpaceModule, 'createManagedDiskSpaceSource').mockReturnValue({
      getSnapshot: () => DISK_SNAPSHOT,
      dispose,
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

  async function start(): Promise<RunHandle> {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-scanner-worker-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    const started = await runQwenServe(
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
    handle = started;
    return started;
  }

  it('acquires worker mode at startup and releases it with a worker shutdown on close', async () => {
    await start();
    expect(mocks.acquire).toHaveBeenCalledTimes(1);
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.shutdown).not.toHaveBeenCalled();

    await handle!.close();
    handle = undefined;

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.shutdown).toHaveBeenCalledTimes(1);
  });

  it('still shuts down scanner workers when the first app drain throws', async () => {
    dispose.mockImplementation(() => {
      throw new Error('disk space dispose failed');
    });
    await start();

    // The worker cleanup lives in its own addAppDrain entry, so a rejection in
    // the disk-space/PR-watch drain must not skip it.
    await expect(handle!.close()).rejects.toThrow('disk space dispose failed');
    handle = undefined;

    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.shutdown).toHaveBeenCalledTimes(1);
  });

  it('leaves workers running while another owner still holds worker mode', async () => {
    mocks.isEnabled.mockReturnValue(true);
    mocks.hasActiveOwners.mockReturnValue(true);
    await start();

    await handle!.close();
    handle = undefined;

    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.shutdown).not.toHaveBeenCalled();
  });

  it('shuts down on the last owner release even when QWEN_SESSION_SCAN_WORKER keeps the mode enabled', async () => {
    // Forced env keeps isSessionScannerWorkerEnabled() true after the final
    // release, so the drain must key off remaining owners instead.
    mocks.isEnabled.mockReturnValue(true);
    mocks.hasActiveOwners.mockReturnValue(false);
    await start();

    await handle!.close();
    handle = undefined;

    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.shutdown).toHaveBeenCalledTimes(1);
  });
});
