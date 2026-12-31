/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import request from 'supertest';
import { readDaemonDiscoveries } from './daemon-discovery.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';
import { createBootstrapServeApp, runQwenServe } from './run-qwen-serve.js';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import type { ServiceInfo } from './support/commands/channel/pidfile.js';

const mockManagerConstruction = vi.hoisted(() => ({ calls: 0 }));

vi.mock('./channel-worker-manager.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./channel-worker-manager.js')>();
  return {
    ...actual,
    createChannelWorkerManager: (
      ...args: Parameters<typeof actual.createChannelWorkerManager>
    ) => {
      mockManagerConstruction.calls += 1;
      return actual.createChannelWorkerManager(...args);
    },
  };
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

const CHANNEL_CAPABILITIES = [
  'channel_reload',
  'channel_control',
  'channel_management',
  'channel_delete_config_loss_convergence',
];

describe('runQwenServe trusted-local admission', () => {
  let tmpDir: string | undefined;
  let qwenHome: string | undefined;
  let previousQwenHome: string | undefined;

  beforeEach(() => {
    mockManagerConstruction.calls = 0;
    previousQwenHome = process.env['QWEN_HOME'];
    qwenHome = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-trusted-local-home-')),
    );
    process.env['QWEN_HOME'] = qwenHome;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
    if (qwenHome) {
      fs.rmSync(qwenHome, { recursive: true, force: true });
      qwenHome = undefined;
    }
    if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previousQwenHome;
    previousQwenHome = undefined;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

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
      getDaemonStatusSnapshot: vi.fn().mockReturnValue(BASE_BRIDGE_SNAPSHOT),
      isChannelLive: vi.fn().mockReturnValue(true),
    } as unknown as HttpAcpBridge;
  }

  function makePidfileDeps() {
    return {
      readServiceInfo: vi.fn<() => ServiceInfo | null>(() => null),
      writeServeServiceInfo: vi.fn(),
      reserveServeServiceInfo: vi.fn(),
      removeServiceInfo: vi.fn(),
      removeServeServiceInfo: vi.fn(() => true),
    };
  }

  function writeSettings(settings: Record<string, unknown>) {
    fs.mkdirSync(path.join(tmpDir!, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir!, '.qwen', 'settings.json'),
      JSON.stringify(settings),
    );
  }

  function newTmpDir(prefix: string) {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    return tmpDir;
  }

  function baseOptions(workspace: string | string[]) {
    return {
      port: 0,
      hostname: '127.0.0.1',
      mode: 'http-bridge' as const,
      workspace,
      token: 'secret',
      serveWebShell: false,
    };
  }

  function makeBootstrapInput(
    workspace: string,
    options: {
      executionSandboxEnabled?: boolean;
      disableChannels?: boolean;
    } = {},
  ) {
    const daemonLog = {
      getStatus: () => ({
        runId: 'run-test',
        mode: 'stable',
        health: 'ok',
        issues: [],
        droppedRecords: 0,
        droppedBytes: 0,
      }),
      getDaemonId: () => undefined,
      getLogPath: () => undefined,
      warn: () => {},
    };
    return {
      opts: {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge' as const,
        workspace,
        maxRegisteredWorkspaces: 1,
        eventRingMaxBytes: 8 * 1024 * 1024,
      },
      getPort: () => 0,
      boundWorkspace: workspace,
      hostCapabilities: {
        nativeDirectoryPickerAvailable: false,
        localPathOpenAvailable: false,
        localTerminalOpenAvailable: false,
      },
      startup: {
        processStartedAt: '2026-12-10T08:00:00.000Z',
        preheat: { status: 'not_scheduled' },
      },
      daemonLog,
      qwenCodeVersion: 'test-version',
      sessionShellCommandEnabled: false,
      sessionArtifactsPersistenceAvailable: false,
      workspaceRuntimeAvailable: true,
      currentSessionSchedulingAvailable: false,
      getWorkspaceGenerationOptionsAvailable: async () => false,
      permissionPolicy: undefined,
      multiWorkspaceCapabilitiesRequireRuntime: false,
      getRuntimeError: () => undefined,
      getChannelWorkerSnapshot: () => ({
        enabled: false,
        state: 'disabled',
        channels: [],
      }),
      getChannelWorkerSnapshots: () => [],
      getChannelRestoreFailures: () => [],
      executionSandboxEnabled: options.executionSandboxEnabled === true,
      disableChannels: options.disableChannels !== false,
    } as unknown as Parameters<typeof createBootstrapServeApp>[0];
  }

  it('refuses configured serve.channels when Channels are disabled', async () => {
    newTmpDir('qws-trusted-channels-disabled-');
    writeSettings({
      channels: { telegram: { type: 'telegram' } },
      serve: { channels: ['telegram'] },
    });
    await expect(
      runQwenServe(baseOptions(tmpDir!), {
        bridge: makeFakeBridge(),
        channelServicePidfile: makePidfileDeps(),
        disableChannels: true,
      }),
    ).rejects.toThrow('trusted-local does not support Channels.');
    expect(mockManagerConstruction.calls).toBe(0);
  });

  it('allows an empty primary serve.channels array when Channels are disabled', async () => {
    newTmpDir('qws-trusted-channels-empty-');
    writeSettings({ serve: { channels: [] } });
    const handle = await runQwenServe(baseOptions(tmpDir!), {
      bridge: makeFakeBridge(),
      channelServicePidfile: makePidfileDeps(),
      disableChannels: true,
      resolveOnListen: true,
    });
    try {
      expect(handle.server.listening).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it.each([
    ['owner/repo', true],
    ['github.com/owner/repo', false],
  ])('reports invalid operator PR repository keys (%s)', async (key, warns) => {
    const workspace = newTmpDir('qws-pr-task-settings-');
    const userSettingsPath = path.join(qwenHome!, 'settings.json');
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({
        serve: {
          eventInbox: { githubPrTasks: { repositories: { [key]: 'ws' } } },
        },
      }),
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await runQwenServe(baseOptions(workspace), {
      bridge: makeFakeBridge(),
      channelServicePidfile: makePidfileDeps(),
      disableChannels: true,
    });
    try {
      await handle.runtimeReady;
      const diagnostics = stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) =>
          line.includes('serve.eventInbox.githubPrTasks.repositories'),
        );
      expect(diagnostics).toEqual(
        warns ? [expect.stringContaining(userSettingsPath)] : [],
      );
    } finally {
      await handle.close();
    }
  });

  it('allows empty serve.channels arrays on secondary startup workspaces', async () => {
    const root = newTmpDir('qws-trusted-channels-secondary-empty-');
    const primary = path.join(root, 'primary');
    const secondary = path.join(root, 'secondary');
    for (const dir of [primary, secondary]) {
      fs.mkdirSync(path.join(dir, '.qwen'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.qwen', 'settings.json'),
        JSON.stringify({ serve: { channels: [] } }),
      );
    }
    fs.writeFileSync(
      path.join(qwenHome!, 'trustedFolders.json'),
      JSON.stringify({
        [primary]: 'TRUST_FOLDER',
        [secondary]: 'TRUST_FOLDER',
      }),
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeFakeBridge(),
    );
    const handle = await runQwenServe(baseOptions([primary, secondary]), {
      daemonLogBaseDir: path.join(root, 'debug'),
      channelServicePidfile: makePidfileDeps(),
      disableChannels: true,
      resolveOnListen: true,
    });
    try {
      await handle.runtimeReady;
      expect(handle.server.listening).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it('rejects non-empty serve.channels on a secondary startup workspace', async () => {
    const root = newTmpDir('qws-trusted-channels-secondary-blocked-');
    const primary = path.join(root, 'primary');
    const secondary = path.join(root, 'secondary');
    fs.mkdirSync(path.join(primary, '.qwen'), { recursive: true });
    fs.mkdirSync(path.join(secondary, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(primary, '.qwen', 'settings.json'),
      JSON.stringify({ serve: { channels: [] } }),
    );
    fs.writeFileSync(
      path.join(secondary, '.qwen', 'settings.json'),
      JSON.stringify({
        channels: { feishu: { type: 'feishu' } },
        serve: { channels: ['feishu'] },
      }),
    );
    fs.writeFileSync(
      path.join(qwenHome!, 'trustedFolders.json'),
      JSON.stringify({
        [primary]: 'TRUST_FOLDER',
        [secondary]: 'TRUST_FOLDER',
      }),
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeFakeBridge(),
    );
    await expect(
      runQwenServe(baseOptions([primary, secondary]), {
        daemonLogBaseDir: path.join(root, 'debug'),
        channelServicePidfile: makePidfileDeps(),
        disableChannels: true,
      }),
    ).rejects.toThrow('trusted-local does not support Channels.');
  });

  it('refuses enabling Channels and hides capabilities during bootstrap and runtime', async () => {
    newTmpDir('qws-trusted-capabilities-');
    const bootstrap = createBootstrapServeApp(makeBootstrapInput(tmpDir!));
    const bootstrapCapabilities = await request(bootstrap)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0');
    expect(bootstrapCapabilities.status).toBe(200);
    expect(bootstrapCapabilities.body.features).toEqual(expect.any(Array));
    for (const feature of CHANNEL_CAPABILITIES) {
      expect(bootstrapCapabilities.body.features).not.toContain(feature);
    }
    const bootstrapStatus = await request(bootstrap)
      .get('/daemon/status?detail=summary')
      .set('Host', '127.0.0.1:0');
    expect(bootstrapStatus.status).toBe(200);
    expect(bootstrapStatus.body.runtime.loading).toBe(true);
    for (const feature of CHANNEL_CAPABILITIES) {
      expect(bootstrapStatus.body.capabilities.features).not.toContain(feature);
    }

    const runtime = await runQwenServe(baseOptions(tmpDir!), {
      bridge: makeFakeBridge(),
      channelServicePidfile: makePidfileDeps(),
      disableChannels: true,
    });
    try {
      const response = await fetch(`${runtime.url}/capabilities`, {
        headers: { Authorization: 'Bearer secret' },
      });
      expect(response.status).toBe(200);
      const capabilities = (await response.json()) as { features: string[] };
      for (const feature of CHANNEL_CAPABILITIES) {
        expect(capabilities.features).not.toContain(feature);
      }
      const statusResponse = await fetch(
        `${runtime.url}/daemon/status?detail=summary`,
        { headers: { Authorization: 'Bearer secret' } },
      );
      expect(statusResponse.status).toBe(200);
      const status = (await statusResponse.json()) as {
        capabilities: { features: string[] };
      };
      for (const feature of CHANNEL_CAPABILITIES) {
        expect(status.capabilities.features).not.toContain(feature);
      }
      const enable = await fetch(`${runtime.url}/workspace/channel`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          selection: { mode: 'names', names: ['telegram'] },
        }),
      });
      expect(enable.status).toBe(409);
      expect(await enable.json()).toMatchObject({
        code: 'channel_worker_not_enabled',
      });
      expect(mockManagerConstruction.calls).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it('keeps sandbox capabilities hidden independently during bootstrap', async () => {
    newTmpDir('qws-trusted-sandbox-bootstrap-');
    const bootstrap = createBootstrapServeApp(
      makeBootstrapInput(tmpDir!, {
        executionSandboxEnabled: true,
        disableChannels: false,
      }),
    );
    const capabilities = await request(bootstrap)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0');
    expect(capabilities.status).toBe(200);
    const status = await request(bootstrap)
      .get('/daemon/status?detail=summary')
      .set('Host', '127.0.0.1:0');
    expect(status.status).toBe(200);
    for (const features of [
      capabilities.body.features,
      status.body.capabilities.features,
    ]) {
      expect(features).toEqual(expect.any(Array));
      expect(features).not.toContain('workspace_settings');
      expect(features).not.toContain('channel_control');
      expect(features).not.toContain('git_workspace_clone');
    }
  });

  it('rejects a mismatched bound address before listening output or discovery', async () => {
    const root = newTmpDir('qws-trusted-bound-mismatch-');
    const runtimeDir = path.join(root, 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    const stdoutWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutWrites.push(String(chunk));
      return true;
    });
    const closeSpy = vi.spyOn(net.Server.prototype, 'close');
    try {
      await expect(
        runQwenServe(baseOptions(root), {
          bridge: makeFakeBridge(),
          channelServicePidfile: makePidfileDeps(),
          expectedBoundAddress: '::1',
        }),
      ).rejects.toThrow(
        'trusted-local could not confirm the bound loopback address.',
      );
      expect(stdoutWrites.join('')).not.toContain('qwen serve listening on');
      expect(closeSpy).toHaveBeenCalled();
      expect(
        readDaemonDiscoveries(path.join(runtimeDir, 'daemon')).entries,
      ).toEqual([]);
    } finally {
      if (previousRuntimeDir === undefined)
        delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
    }
  });
});
