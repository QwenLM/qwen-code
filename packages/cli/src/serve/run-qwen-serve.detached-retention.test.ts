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
import { DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS } from '@qwen-code/acp-bridge/sessionAttachFastPath';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import * as telemetryConfig from '@qwen-code/qwen-code-core/telemetry/config.js';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import * as trustedFoldersRuntime from '@qwen-code/settings/config/trustedFolders.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';
import { runQwenServe } from './run-qwen-serve.js';
import { validateServeTuningBounds } from './serve-option-validation.js';

const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
  limits: {
    maxSessions: 128,
    maxPendingPromptsPerSession: 5,
    eventRingSize: 8_000,
    eventRingMaxBytes: 8 * 1024 * 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    journalGrowth: null,
    channelIdleTimeoutMs: 0,
    sessionIdleTimeoutMs: 1_800_000,
    sessionPromptSettledCloseGraceMs: 300_000,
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
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(BASE_BRIDGE_SNAPSHOT),
    isChannelLive: vi.fn().mockReturnValue(true),
  } as unknown as HttpAcpBridge;
}

describe('validateServeTuningBounds maxDetachedRetainedSessions', () => {
  it.each([0, 4, 16, Number.POSITIVE_INFINITY])('accepts %p', (value) => {
    expect(() =>
      validateServeTuningBounds({ maxDetachedRetainedSessions: value }),
    ).not.toThrow();
  });

  it.each([-1, 2.5, Number.NaN, Number.NEGATIVE_INFINITY])(
    'rejects invalid %p',
    (value) => {
      expect(() =>
        validateServeTuningBounds({ maxDetachedRetainedSessions: value }),
      ).toThrow(/Invalid maxDetachedRetainedSessions/u);
    },
  );
});

describe('runQwenServe detached retention and attach fast-path wiring', () => {
  let tmpDir: string | undefined;
  let previousQwenHome: string | undefined;
  let previousQwenRuntimeDir: string | undefined;

  beforeEach(() => {
    previousQwenHome = process.env['QWEN_HOME'];
    previousQwenRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-detached-cap-')),
    );
    process.env['QWEN_HOME'] = path.join(tmpDir, 'qwen-home');
    delete process.env['QWEN_RUNTIME_DIR'];
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
    if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previousQwenHome;
    previousQwenHome = undefined;
    if (previousQwenRuntimeDir === undefined)
      delete process.env['QWEN_RUNTIME_DIR'];
    else process.env['QWEN_RUNTIME_DIR'] = previousQwenRuntimeDir;
    previousQwenRuntimeDir = undefined;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  function setupServeSpies() {
    const root = tmpDir!;
    const workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace, { recursive: true });
    vi.spyOn(telemetryConfig, 'resolveTelemetrySettings').mockResolvedValue({
      enabled: false,
      sensitiveSpanAttributeMaxLength: 1024 * 1024,
    });
    vi.spyOn(trustedFoldersRuntime, 'getWorkspaceTrustStatus').mockReturnValue({
      effective: { state: 'trusted' },
    } as ReturnType<typeof trustedFoldersRuntime.getWorkspaceTrustStatus>);
    const createBridge = vi
      .spyOn(acpBridge, 'createAcpSessionBridge')
      .mockImplementation(() => makeFakeBridge());
    return { root, workspace, createBridge };
  }

  it('wires 300s default grace, adaptive detached retention cap (16), and generatedUi TTL', async () => {
    const { root, workspace, createBridge } = setupServeSpies();
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        token: 'detached-wiring-token',
        serveWebShell: false,
      },
      { preheatBridge: false, daemonLogBaseDir: path.join(root, 'debug') },
    );
    try {
      expect(createBridge).toHaveBeenCalledTimes(1);
      const bridgeOpts = createBridge.mock.calls[0]![0];
      expect(bridgeOpts.sessionPromptSettledCloseGraceMs).toBe(300_000);
      expect(bridgeOpts.maxDetachedRetainedSessions).toBe(16);
      expect(bridgeOpts.generatedUiRefreshCacheTtlMs).toBe(
        DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS,
      );
    } finally {
      await handle.close();
    }
  });

  it('scales adaptive cap with maxSessions and honors explicit maxDetachedRetainedSessions overrides', async () => {
    const { root, workspace, createBridge } = setupServeSpies();
    const handle32 = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 32,
        token: 'detached-wiring-token',
        serveWebShell: false,
      },
      { preheatBridge: false, daemonLogBaseDir: path.join(root, 'debug-32') },
    );
    try {
      expect(createBridge.mock.calls[0]![0].maxDetachedRetainedSessions).toBe(
        8,
      );
    } finally {
      await handle32.close();
    }

    const handleExplicit = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 64,
        maxDetachedRetainedSessions: 0,
        sessionPromptSettledCloseGraceMs: 60_000,
        token: 'detached-wiring-token',
        serveWebShell: false,
      },
      { preheatBridge: false, daemonLogBaseDir: path.join(root, 'debug-0') },
    );
    try {
      const explicitOpts = createBridge.mock.calls[1]![0];
      expect(explicitOpts.maxDetachedRetainedSessions).toBe(0);
      expect(explicitOpts.sessionPromptSettledCloseGraceMs).toBe(60_000);
    } finally {
      await handleExplicit.close();
    }
  });
});
