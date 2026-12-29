/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import {
  recordWorkspaceSourcedEnvKeys,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from '@qwen-code/settings/config/shared-env-keys.js';
import type { ServiceInfo } from './support/commands/channel/pidfile.js';
import type {
  ChannelWorkerSnapshot,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';

const capturedRestarter = vi.hoisted(() => ({
  close: undefined as (() => Promise<void>) | undefined,
  env: undefined as Readonly<NodeJS.ProcessEnv> | undefined,
}));

vi.mock('./daemon-update-restart.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./daemon-update-restart.js')>();
  return {
    ...actual,
    createDaemonUpdateRestarter: vi.fn((options) => {
      capturedRestarter.close = options.close;
      capturedRestarter.env = options.env;
      return actual.createDaemonUpdateRestarter(options);
    }),
  };
});

const capturedChannelManager = vi.hoisted(() => ({
  manager: undefined as { state(): { enabled: boolean } } | undefined,
}));

vi.mock('./channel-worker-manager.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./channel-worker-manager.js')>();
  return {
    ...actual,
    createChannelWorkerManager: (
      ...args: Parameters<typeof actual.createChannelWorkerManager>
    ) => {
      const manager = actual.createChannelWorkerManager(...args);
      capturedChannelManager.manager = manager;
      return manager;
    },
  };
});

import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
// Preload modules that runQwenServe dynamically imports so Vitest transforms
// them during collection instead of inside the first test body.
import './server.js';
import './core-runtime.js';
import './channel-worker-manager.js';
import '@qwen-code/settings/config/settings.js';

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

function makeWorker(snapshot: ChannelWorkerSnapshot) {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    restart: vi.fn().mockResolvedValue(snapshot),
    killAllSync: vi.fn(),
    snapshot: vi.fn(() => snapshot),
    enqueueWebhookTask: vi
      .fn()
      .mockRejectedValue(new Error('Channel worker is not running.')),
    deliverChannelMessage: vi
      .fn()
      .mockRejectedValue(new Error('Channel worker is not running.')),
  };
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

describe('runQwenServe update-restart shutdown recovery', () => {
  let tmpDir: string;
  let handle: RunHandle | undefined;

  beforeEach(() => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-update-restart-close-')),
    );
    capturedRestarter.close = undefined;
    capturedRestarter.env = undefined;
    capturedChannelManager.manager = undefined;
    vi.stubEnv('QWEN_HOME', path.join(tmpDir, '.qwen'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(tmpDir, 'runtime'));
  });

  afterEach(async () => {
    await handle?.close().catch(() => undefined);
    handle = undefined;
    resetEnvironmentTrackingForTesting();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('allows update restart to proceed after an ACP process-registry shutdown error once the listener closes', async () => {
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    vi.stubEnv('TEST_WORKSPACE_COLOR', 'blue');
    recordWorkspaceSourcedEnvKeys(['TEST_WORKSPACE_COLOR']);
    const bridge = makeFakeBridge();
    const registryError = new AggregateError(
      [
        new Error(
          'ACP child pid=914784 process-tree snapshot exceeded 4096 processes or depth 32',
        ),
      ],
      'ACP child process shutdown failed',
    );
    vi.spyOn(ProcessRegistry.prototype, 'shutdown').mockRejectedValue(
      registryError,
    );
    const registryKillSpy = vi
      .spyOn(ProcessRegistry.prototype, 'killAllSync')
      .mockImplementation(() => undefined);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        serveWebShell: false,
      },
      {
        bridge,
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
        updateRestartArgv: ['serve'],
      },
    );

    expect(capturedRestarter.env?.['TEST_WORKSPACE_COLOR']).toBe('blue');
    expect(
      JSON.parse(capturedRestarter.env![PRIVATE_RELAUNCH_ENV_PROVENANCE]!),
    ).toMatchObject({ workspace: ['TEST_WORKSPACE_COLOR'] });
    expect(capturedRestarter.close).toBeTypeOf('function');
    await expect(capturedRestarter.close!()).resolves.toBeUndefined();
    expect(handle.server.listening).toBe(false);
    expect(registryKillSpy).toHaveBeenCalledOnce();
    expect(bridge.killAllSync).toHaveBeenCalledOnce();
    const stderrText = stderr.mock.calls
      .map(([chunk]) => String(chunk))
      .join('');
    expect(stderrText).toContain(
      'qwen serve: continuing update restart after incomplete shutdown: ACP child process shutdown failed: ACP child pid=914784 process-tree snapshot exceeded 4096 processes or depth 32',
    );
    handle = undefined;
  });

  it('continues update restart when a configured channel worker stopped cleanly', async () => {
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ channels: { telegram: { type: 'telegram' } } }),
    );
    const worker = makeWorker({
      enabled: true,
      state: 'running',
      pid: 4321,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    const workerFactory = vi.fn(
      (opts: CreateChannelWorkerSupervisorOptions) => {
        worker.start.mockImplementation(async () => {
          opts.onReady?.(worker.snapshot());
        });
        return worker;
      },
    );
    const bridge = makeFakeBridge();
    vi.spyOn(ProcessRegistry.prototype, 'shutdown').mockRejectedValue(
      new AggregateError(
        [
          new Error(
            'ACP child pid=914784 process-tree snapshot exceeded 4096 processes or depth 32',
          ),
        ],
        'ACP child process shutdown failed',
      ),
    );
    const registryKillSpy = vi
      .spyOn(ProcessRegistry.prototype, 'killAllSync')
      .mockImplementation(() => undefined);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        serveWebShell: false,
        channelSelection: { mode: 'names', names: ['telegram'] },
      },
      {
        bridge,
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
        updateRestartArgv: ['serve'],
        channelWorkerSupervisorFactory: workerFactory,
        channelServicePidfile: makePidfileDeps(),
      },
    );

    expect(capturedChannelManager.manager).toBeDefined();
    expect(capturedChannelManager.manager!.state().enabled).toBe(true);

    await expect(capturedRestarter.close!()).resolves.toBeUndefined();

    // A clean stop clears committedSelection, group and leaseReserved, so the
    // guard must read false here — regressing it to "a manager exists" would
    // restore this PR's bug for exactly the channel-hosting users.
    expect(capturedChannelManager.manager!.state().enabled).toBe(false);
    expect(worker.stop).toHaveBeenCalled();
    expect(registryKillSpy).toHaveBeenCalledOnce();
    expect(bridge.killAllSync).toHaveBeenCalledOnce();
    const stderrText = stderr.mock.calls
      .map(([chunk]) => String(chunk))
      .join('');
    expect(stderrText).toContain(
      'continuing update restart after incomplete shutdown',
    );
    handle = undefined;
  });

  it('aborts update restart when an enabled channel worker fails to stop', async () => {
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ channels: { telegram: { type: 'telegram' } } }),
    );
    const worker = makeWorker({
      enabled: true,
      state: 'running',
      pid: 4321,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    const workerFactory = vi.fn(
      (opts: CreateChannelWorkerSupervisorOptions) => {
        worker.start.mockImplementation(async () => {
          opts.onReady?.(worker.snapshot());
        });
        return worker;
      },
    );
    worker.stop.mockRejectedValue(new Error('channel worker still alive'));
    const registryKillSpy = vi
      .spyOn(ProcessRegistry.prototype, 'killAllSync')
      .mockImplementation(() => undefined);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        serveWebShell: false,
        channelSelection: { mode: 'names', names: ['telegram'] },
      },
      {
        bridge: makeFakeBridge(),
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
        updateRestartArgv: ['serve'],
        channelWorkerSupervisorFactory: workerFactory,
        channelServicePidfile: makePidfileDeps(),
      },
    );

    try {
      expect(capturedRestarter.close).toBeTypeOf('function');
      await expect(capturedRestarter.close!()).rejects.toThrow(
        'channel worker still alive',
      );
      expect(registryKillSpy).not.toHaveBeenCalled();
      const stderrText = stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .join('');
      expect(stderrText).not.toContain(
        'continuing update restart after incomplete shutdown',
      );
    } finally {
      worker.stop.mockResolvedValue(undefined);
    }
  });

  it('aborts update restart when the HTTP listener does not confirm shutdown', async () => {
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    const registryKillSpy = vi
      .spyOn(ProcessRegistry.prototype, 'killAllSync')
      .mockImplementation(() => undefined);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
        updateRestartArgv: ['serve'],
      },
    );

    const originalClose = handle.server.close.bind(handle.server);
    const closeSpy = vi.spyOn(handle.server, 'close').mockImplementation(((
      cb?: (err?: Error) => void,
    ) => {
      cb?.(new Error('listener close failed'));
      return handle!.server;
    }) as typeof handle.server.close);

    try {
      expect(capturedRestarter.close).toBeTypeOf('function');
      await expect(capturedRestarter.close!()).rejects.toThrow(
        'listener close failed',
      );
      expect(registryKillSpy).not.toHaveBeenCalled();
      const stderrText = stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .join('');
      expect(stderrText).not.toContain(
        'continuing update restart after incomplete shutdown',
      );
    } finally {
      closeSpy.mockRestore();
      if (handle?.server.listening) {
        await new Promise<void>((resolve) => originalClose(() => resolve()));
      }
      handle = undefined;
    }
  });
});
