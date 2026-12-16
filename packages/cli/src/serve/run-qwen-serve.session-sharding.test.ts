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
import * as telemetryConfig from '@qwen-code/qwen-code-core/telemetry/config.js';
import { runQwenServe } from './run-qwen-serve.js';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import * as trustedFoldersRuntime from '@qwen-code/settings/config/trustedFolders.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';

// Topic sibling of run-qwen-serve.test.ts for the per-child session cap: the
// default sharding budget a runtime is built with, and the
// `--max-sessions-per-child 0` rollback lever.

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

describe('runQwenServe per-child session cap', () => {
  let tmpDir: string | undefined;
  let previousQwenHome: string | undefined;
  let previousQwenRuntimeDir: string | undefined;

  beforeEach(() => {
    previousQwenHome = process.env['QWEN_HOME'];
    previousQwenRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-shard-cap-')),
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

  async function bridgeOptionsFor(maxSessionsPerChild?: number) {
    const root = tmpDir!;
    fs.mkdirSync(path.join(root, '.qwen'), { recursive: true });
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
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: root,
        token: 'shard-cap-token',
        serveWebShell: false,
        ...(maxSessionsPerChild !== undefined ? { maxSessionsPerChild } : {}),
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: path.join(root, 'debug'),
      },
    );
    try {
      return createBridge.mock.calls.map(([options]) => options);
    } finally {
      await handle.close();
    }
  }

  // The first boot pays for the cold run-qwen-serve module graph, which can
  // exceed the default testTimeout on a loaded runner.
  it('builds the runtime with the default cap and an RSS high-water', async () => {
    const options = await bridgeOptionsFor();
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      expect(option.maxSessionsPerChild).toBe(8);
      expect(option.shardMemoryHighWaterBytes).toBeGreaterThan(0);
    }
  }, 30_000);

  it('honours --max-sessions-per-child 0 as the single-channel rollback lever', async () => {
    const options = await bridgeOptionsFor(0);
    // An operator rolling back during an incident must get one child per
    // workspace, not the default cap with an RSS high-water. A regression
    // mapping 0 to the default would otherwise ship green.
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      expect(option.maxSessionsPerChild).toBeUndefined();
      expect(option.shardMemoryHighWaterBytes).toBeUndefined();
    }
  });
});
