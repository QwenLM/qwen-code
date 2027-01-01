/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runQwenServe } from './run-qwen-serve.js';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';

// Keep the SessionService chain out of this fast unit suite.
vi.mock('./server/session-pr-refresh.js', () => {
  throw new Error('Cannot find module session-pr-refresh (test isolation)');
});

const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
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
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    isChannelLive: vi.fn().mockReturnValue(true),
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(BASE_BRIDGE_SNAPSHOT),
  } as unknown as HttpAcpBridge;
}

describe('runQwenServe sub-session prepare wiring (#19254)', () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it('wires onClientDetached and sessionLifecycle removed cleanup into the primary bridge (#19254 R5-12)', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-startup-prepare-wiring-')),
    );
    const bridge = makeFakeBridge();
    const bridgeSpy = vi
      .spyOn(acpBridge, 'createAcpSessionBridge')
      .mockReturnValue(
        bridge as ReturnType<typeof acpBridge.createAcpSessionBridge>,
      );

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        maxSessions: 1,
        serveWebShell: false,
        subSessionPrepareTimeoutMs: 5_000,
      },
      { preheatBridge: false },
    );

    try {
      await handle.runtimeReady;
      const bridgeOpts = bridgeSpy.mock.calls.at(-1)?.[0];
      expect(bridgeOpts?.onClientDetached).toBeTypeOf('function');
      expect(bridgeOpts?.sessionLifecycle).toBeTypeOf('function');
      expect(() =>
        bridgeOpts?.onClientDetached?.('parent-1', 'client-owner'),
      ).not.toThrow();
      expect(() =>
        bridgeOpts?.sessionLifecycle?.({
          type: 'removed',
          sessionId: 'parent-1',
          workspaceCwd: tmpDir!,
          reason: 'closed',
        }),
      ).not.toThrow();
    } finally {
      await handle.close();
    }
  });
});
