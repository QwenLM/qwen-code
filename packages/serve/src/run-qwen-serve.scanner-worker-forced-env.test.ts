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
import {
  fingerprintCatalogDirWithRust,
  resolveSessionScanner,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  getSessionScannerWorkerStatsForTesting,
  hasActiveSessionScannerWorkerOwners,
  isSessionScannerWorkerEnabled,
  type SessionScannerWorkerStats,
} from '@qwen-code/qwen-code-core/services/session-scanner-worker.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import * as diskSpaceModule from './disk-space-monitor.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';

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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const nativeBinary = resolveSessionScanner();

describe.skipIf(!nativeBinary)(
  'runQwenServe daemon drain reaps the real scanner worker under forced env',
  () => {
    let tmpDir: string;
    let handle: RunHandle | undefined;
    let previousForcedEnv: string | undefined;

    beforeEach(() => {
      previousForcedEnv = process.env['QWEN_SESSION_SCAN_WORKER'];
      process.env['QWEN_SESSION_SCAN_WORKER'] = '1';
      vi.spyOn(diskSpaceModule, 'createManagedDiskSpaceSource').mockReturnValue(
        {
          getSnapshot: () => DISK_SNAPSHOT,
          dispose: vi.fn(),
        },
      );
      vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
        () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
      );
    });

    afterEach(async () => {
      await handle?.close().catch(() => undefined);
      handle = undefined;
      if (previousForcedEnv === undefined) {
        delete process.env['QWEN_SESSION_SCAN_WORKER'];
      } else {
        process.env['QWEN_SESSION_SCAN_WORKER'] = previousForcedEnv;
      }
      vi.restoreAllMocks();
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('spawns one real worker lazily and leaves no live PID after close', async () => {
      tmpDir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qws-forced-env-')),
      );
      const workspace = path.join(tmpDir, 'project');
      const chatsDir = path.join(workspace, 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });
      const sessionId = '44444444-4444-4444-8444-444444444444';
      fs.writeFileSync(
        path.join(chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId,
          cwd: workspace,
          version: '0.30.6',
          timestamp: '2026-12-19T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        })}\n`,
      );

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

      // Forced env keeps the mode enabled, but nothing spawned before a scan.
      expect(isSessionScannerWorkerEnabled()).toBe(true);
      expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);

      const fingerprint = await fingerprintCatalogDirWithRust(chatsDir, {
        maxFiles: 10,
      });
      expect(fingerprint?.kind).toBe('fingerprinted');

      const stats = getSessionScannerWorkerStatsForTesting(
        nativeBinary!,
      ) as SessionScannerWorkerStats;
      expect(stats.spawnCount).toBe(1);
      expect(stats.alive).toBe(true);
      const workerPid = stats.pid;
      if (workerPid === null) {
        throw new Error('expected the persistent worker to expose a live PID');
      }

      await handle.close();
      handle = undefined;

      expect(hasActiveSessionScannerWorkerOwners()).toBe(false);
      expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);
      expect(pidAlive(workerPid)).toBe(false);
    }, 60_000);
  },
);
