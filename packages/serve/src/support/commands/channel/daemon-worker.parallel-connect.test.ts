/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Topic sibling of daemon-worker.test.ts for concurrent channel connect:
// parallelism, deterministic connected order, serialized failure reporting and
// abort propagation. The shared worker preamble is replicated here so the
// oversized sibling does not keep growing.

const mockLoadChannelsConfig = vi.hoisted(() => vi.fn());
const mockLoadChannelsFromExtensions = vi.hoisted(() => vi.fn());
const mockParseConfiguredChannels = vi.hoisted(() => vi.fn());
const mockCreateChannel = vi.hoisted(() => vi.fn());
const mockResolveChannelLocale = vi.hoisted(() =>
  vi.fn(() => ({ language: 'zh', source: 'settings' })),
);
const mockRegisterToolCallDispatch = vi.hoisted(() => vi.fn());
const mockRegisterBackgroundResponseRelay = vi.hoisted(() => vi.fn());
const mockRegisterPermissionRelay = vi.hoisted(() => vi.fn());
const mockRegisterSessionCleanup = vi.hoisted(() => vi.fn());
const mockSelectFirstModel = vi.hoisted(() =>
  vi.fn(() => ({ modelServiceId: 'qwen-plus' })),
);
const mockSessionsPath = vi.hoisted(() => vi.fn(() => '/tmp/sessions.json'));
const mockDaemonSessionRoutesPath = vi.hoisted(() =>
  vi.fn(() => '/tmp/session-routes.json'),
);
const mockDaemonChannelLoopPath = vi.hoisted(() =>
  vi.fn(() => '/tmp/channel-loop.json'),
);
const mockDaemonObservedContactsPath = vi.hoisted(() =>
  vi.fn(() => '/tmp/observed-contacts.json'),
);
const mockDaemonChannelStateDir = vi.hoisted(() =>
  vi.fn(() => '/tmp/channel-state'),
);
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLineSafe = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockLoadSettings = vi.hoisted(() =>
  vi.fn(() => ({ merged: { channels: {} }, workspace: { settings: {} } })),
);
const mockResolveProxyUrl = vi.hoisted(() => vi.fn(() => undefined));
const mockCanonicalizeWorkspace = vi.hoisted(() => vi.fn((p: string) => p));
const mockSanitizeLogText = vi.hoisted(() =>
  vi.fn((text: string) => String(text)),
);
const mockIsChannelProactiveDeliveryError = vi.hoisted(() =>
  vi.fn(() => false),
);
const mockBridgeStart = vi.hoisted(() => vi.fn());
const mockBridgeStop = vi.hoisted(() => vi.fn());
const mockRouterRestoreRoutes = vi.hoisted(() =>
  vi.fn(() => ({ restored: 0, dropped: 0 })),
);
const mockRouterDispose = vi.hoisted(() => vi.fn());
const mockSessionRouter = vi.hoisted(() =>
  vi.fn(() => ({
    setChannelScope: vi.fn(),
    setChannelApprovalMode: vi.fn(),
    setChannelLoopsEnabled: vi.fn(),
    clearAll: vi.fn(),
    restoreRoutes: mockRouterRestoreRoutes,
    dispose: mockRouterDispose,
  })),
);
const mockDaemonChannelBridge = vi.hoisted(() =>
  vi.fn(() => ({
    get availableCommands() {
      return [];
    },
    getAvailableCommands: vi.fn(() => []),
    on: vi.fn(),
    off: vi.fn(),
    newSession: vi.fn(),
    loadSession: vi.fn(),
    prompt: vi.fn(),
    btw: vi.fn(),
    cancelSession: vi.fn(),
    discardSession: vi.fn(),
    respondToPermission: vi.fn(),
    shellCommand: vi.fn(),
    registerChannelLoopToolHandler: vi.fn(),
    start: mockBridgeStart,
    stop: mockBridgeStop,
  })),
);
const mockChannelLoopStore = vi.hoisted(() =>
  vi.fn(() => ({
    create: vi.fn(),
    createForTarget: vi.fn(),
    list: vi.fn().mockResolvedValue([]),
    listForTarget: vi.fn().mockResolvedValue([]),
    disable: vi.fn(),
  })),
);
const mockChannelLoopScheduler = vi.hoisted(() =>
  vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
);

vi.mock('@qwen-code/acp-bridge/workspacePaths', () => ({
  canonicalizeWorkspace: mockCanonicalizeWorkspace,
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
  writeStderrLineSafe: mockWriteStderrLineSafe,
  writeStdoutLine: mockWriteStdoutLine,
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: mockLoadSettings,
}));

vi.mock('./proxy.js', () => ({
  resolveProxyUrl: mockResolveProxyUrl,
}));

vi.mock('./runtime.js', () => ({
  createChannel: mockCreateChannel,
  daemonChannelLoopPath: mockDaemonChannelLoopPath,
  daemonChannelStateDir: mockDaemonChannelStateDir,
  daemonObservedContactsPath: mockDaemonObservedContactsPath,
  daemonSessionRoutesPath: mockDaemonSessionRoutesPath,
  loadChannelsConfig: mockLoadChannelsConfig,
  loadChannelsFromExtensions: mockLoadChannelsFromExtensions,
  parseConfiguredChannels: mockParseConfiguredChannels,
  registerBackgroundResponseRelay: mockRegisterBackgroundResponseRelay,
  registerPermissionRelay: mockRegisterPermissionRelay,
  registerSessionCleanup: mockRegisterSessionCleanup,
  registerToolCallDispatch: mockRegisterToolCallDispatch,
  resolveChannelLocale: mockResolveChannelLocale,
  selectFirstModel: mockSelectFirstModel,
  sessionsPath: mockSessionsPath,
}));

vi.mock('@qwen-code/channel-base', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/channel-base')>();
  return {
    ...actual,
    ChannelLoopScheduler: mockChannelLoopScheduler,
    ChannelLoopStore: mockChannelLoopStore,
    DaemonChannelBridge: mockDaemonChannelBridge,
    isChannelProactiveDeliveryError: mockIsChannelProactiveDeliveryError,
    sanitizeLogText: mockSanitizeLogText,
    SessionRouter: mockSessionRouter,
  };
});

import { runChannelDaemonWorker } from './daemon-worker.js';

const parsedTelegram = {
  name: 'telegram',
  config: {
    type: 'telegram',
    cwd: '/workspace',
    model: 'qwen-plus',
    sessionScope: 'thread',
  },
};

const parsedFeishu = {
  name: 'feishu',
  config: { type: 'feishu', cwd: '/workspace', sessionScope: 'single' },
};

function createSdk() {
  const client = {
    capabilities: vi.fn().mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/workspace',
    }),
    requestRest: vi.fn(),
    workspaceByCwd: vi.fn(() => ({
      deleteSessionsData: vi.fn().mockResolvedValue({
        removed: [],
        notFound: [],
        errors: [],
      }),
    })),
  };
  return {
    client,
    DaemonClient: vi.fn(() => client),
    DaemonSessionClient: {
      createOrAttach: vi.fn(),
      resume: vi.fn(),
      resetWorktree: vi.fn(),
    },
  };
}

function configuredChannels(names: readonly string[]) {
  mockLoadChannelsConfig.mockReturnValueOnce(
    Object.fromEntries(names.map((name) => [name, { type: 'test' }])),
  );
  mockParseConfiguredChannels.mockResolvedValueOnce(
    names.map((name) => ({
      name,
      config: { type: 'test', cwd: '/workspace', sessionScope: 'thread' },
    })),
  );
}

describe('runChannelDaemonWorker concurrent connect', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBridgeStart.mockResolvedValue(undefined);
    mockBridgeStop.mockResolvedValue(undefined);
    mockLoadChannelsFromExtensions.mockResolvedValue(0);
    mockLoadChannelsConfig.mockReturnValue({
      telegram: { type: 'telegram' },
      feishu: { type: 'feishu' },
    });
    mockParseConfiguredChannels.mockResolvedValue([parsedTelegram]);
    mockCreateChannel.mockImplementation((name: string) => ({
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      name,
      runLoopPrompt: vi.fn().mockResolvedValue('done'),
      validateWebhookTask: vi.fn(),
    }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('stops startup and rolls back siblings when a failure report cannot be acknowledged', async () => {
    const sdk = createSdk();
    const firstDisconnect = vi.fn();
    const secondDisconnect = vi.fn();
    const secondConnect = vi.fn(
      () =>
        new Promise<void>(() => {
          // hangs unless the fatal report failure aborts remaining connects
        }),
    );
    mockParseConfiguredChannels.mockResolvedValueOnce([
      parsedTelegram,
      parsedFeishu,
    ]);
    mockCreateChannel
      .mockResolvedValueOnce({
        connect: vi.fn().mockRejectedValue(new Error('first failed')),
        disconnect: firstDisconnect,
        name: 'telegram',
      })
      .mockResolvedValueOnce({
        connect: secondConnect,
        disconnect: secondDisconnect,
        name: 'feishu',
      });

    await expect(
      runChannelDaemonWorker({
        daemonUrl: 'http://127.0.0.1:4170',
        workspace: '/workspace',
        selection: { mode: 'names', names: ['telegram', 'feishu'] },
        loadDaemonSdk: async () => sdk,
        reportStartup: vi
          .fn()
          .mockRejectedValue(new Error('startup report failed')),
      }),
    ).rejects.toThrow('startup report failed');
    expect(secondConnect).toHaveBeenCalledOnce();
    expect(firstDisconnect).toHaveBeenCalled();
    expect(secondDisconnect).toHaveBeenCalled();
  });

  it('connects every channel before any settles and preserves configured order', async () => {
    const sdk = createSdk();
    const names = ['alpha', 'beta', 'gamma'];
    configuredChannels(names);
    const resolvers = new Map<string, () => void>();
    const started: string[] = [];
    const completionOrder: string[] = [];
    let allStarted!: () => void;
    const everyConnectStarted = new Promise<void>((resolve) => {
      allStarted = resolve;
    });
    mockCreateChannel.mockImplementation(async (name: string) => ({
      connect: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            started.push(name);
            resolvers.set(name, () => {
              completionOrder.push(name);
              resolve();
            });
            if (started.length === names.length) allStarted();
          }),
      ),
      disconnect: vi.fn(),
      name,
    }));

    const sendReady = vi.fn();
    const startup = runChannelDaemonWorker({
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names },
      loadDaemonSdk: async () => sdk,
      sendReady,
    });

    // Causal parallelism witness: all three connects are in flight before the
    // first one is allowed to settle. A serial loop can never reach this point.
    await everyConnectStarted;
    expect(started).toEqual(names);
    expect(completionOrder).toEqual([]);

    // Settle out of configured order to prove `connected` is not completion-ordered.
    resolvers.get('gamma')!();
    resolvers.get('alpha')!();
    resolvers.get('beta')!();

    const handle = await startup;
    try {
      expect(completionOrder).toEqual(['gamma', 'alpha', 'beta']);
      expect(handle.channels).toEqual(names);
      expect(sendReady).toHaveBeenCalledWith(
        expect.objectContaining({
          channels: names,
          requestedChannels: names,
        }),
      );
    } finally {
      await handle.close();
    }
  });

  it('serializes concurrent startup failure reports one ack at a time and keeps partial successes ordered', async () => {
    const sdk = createSdk();
    const names = [
      'ok-first',
      ...Array.from({ length: 65 }, (_, index) => `fail-${index}`),
      'ok-last',
    ];
    configuredChannels(names);
    const failedDisconnects: Array<ReturnType<typeof vi.fn>> = [];
    mockCreateChannel.mockImplementation(async (name: string) => {
      if (name === 'ok-first' || name === 'ok-last') {
        return {
          connect: vi.fn().mockResolvedValue(undefined),
          disconnect: vi.fn(),
          name,
        };
      }
      const disconnect = vi.fn();
      failedDisconnects.push(disconnect);
      return {
        connect: vi.fn().mockRejectedValue(new Error(`${name} down`)),
        disconnect,
        name,
      };
    });

    let reportsInFlight = 0;
    let maxReportsInFlight = 0;
    const reportTypes: string[] = [];
    let releaseAck!: () => void;
    const reportStartup = vi.fn(async (msg: { type: string }) => {
      reportsInFlight += 1;
      maxReportsInFlight = Math.max(maxReportsInFlight, reportsInFlight);
      reportTypes.push(msg.type);
      // Yield a macrotask so any unserialized reporter would overlap here.
      await new Promise<void>((resolve) => {
        releaseAck = resolve;
        setTimeout(resolve, 0);
      });
      releaseAck();
      reportsInFlight -= 1;
    });

    const handle = await runChannelDaemonWorker({
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names },
      loadDaemonSdk: async () => sdk,
      reportStartup,
    });

    try {
      expect(maxReportsInFlight).toBe(1);
      expect(reportTypes).toHaveLength(65);
      expect(
        reportTypes.slice(0, 64).every((t) => t === 'channel_startup_failure'),
      ).toBe(true);
      expect(reportTypes[64]).toBe('channel_startup_failures_truncated');
      expect(handle.channels).toEqual(['ok-first', 'ok-last']);
      for (const disconnect of failedDisconnects) {
        expect(disconnect).toHaveBeenCalledOnce();
      }
    } finally {
      await handle.close();
    }
  });

  it('does not report a connect that fails after startup was aborted', async () => {
    const sdk = createSdk();
    const controller = new AbortController();
    configuredChannels(['alpha']);
    let rejectConnect!: (err: Error) => void;
    let connectStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      connectStarted = resolve;
    });
    const disconnect = vi.fn();
    mockCreateChannel.mockImplementation(async (name: string) => ({
      connect: vi.fn(
        () =>
          new Promise<void>((_, reject) => {
            rejectConnect = reject;
            connectStarted();
          }),
      ),
      disconnect,
      name,
    }));
    const reportStartup = vi.fn().mockResolvedValue(undefined);

    const startup = runChannelDaemonWorker({
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['alpha'] },
      loadDaemonSdk: async () => sdk,
      startupSignal: controller.signal,
      reportStartup,
    });
    await started;
    controller.abort();
    // The adapter only fails after the abort: an aborted attempt is not a
    // channel startup failure and must never reach the supervisor.
    rejectConnect(new Error('connect failed after abort'));

    await expect(startup).rejects.toThrow('Daemon worker startup aborted.');
    expect(reportStartup).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalled();
    // The catch-entry abort check is what keeps an aborted attempt from
    // printing an operator-facing connect-failure banner.
    expect(
      mockWriteStderrLine.mock.calls.some(([line]) =>
        String(line).includes('Failed to connect'),
      ),
    ).toBe(false);
  });

  it('does not report a failure whose adapter cleanup was interrupted by an abort', async () => {
    const sdk = createSdk();
    const controller = new AbortController();
    configuredChannels(['alpha']);
    let finishDisconnect!: () => void;
    let disconnectStarted!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => {
      disconnectStarted = resolve;
    });
    mockCreateChannel.mockImplementation(async (name: string) => ({
      connect: vi.fn().mockRejectedValue(new Error('connect refused')),
      disconnect: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishDisconnect = resolve;
            disconnectStarted();
          }),
      ),
      name,
    }));
    const reportStartup = vi.fn().mockResolvedValue(undefined);

    const startup = runChannelDaemonWorker({
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['alpha'] },
      loadDaemonSdk: async () => sdk,
      startupSignal: controller.signal,
      reportStartup,
    });
    // The failure is already past the catch-entry abort check; the abort lands
    // while adapter cleanup runs, so only the report lane can suppress it.
    await cleanupStarted;
    controller.abort();
    finishDisconnect();

    await expect(startup).rejects.toThrow('Daemon worker startup aborted.');
    expect(reportStartup).not.toHaveBeenCalled();
  });

  it('aborts all in-flight concurrent connects when startupSignal aborts', async () => {
    const sdk = createSdk();
    const controller = new AbortController();
    const names = ['alpha', 'beta', 'gamma'];
    configuredChannels(names);
    let startedCount = 0;
    const disconnects: Array<ReturnType<typeof vi.fn>> = [];
    mockCreateChannel.mockImplementation(async (name: string) => {
      const disconnect = vi.fn();
      disconnects.push(disconnect);
      return {
        connect: vi.fn(() => {
          startedCount += 1;
          return new Promise<void>(() => {});
        }),
        disconnect,
        name,
      };
    });

    const startup = runChannelDaemonWorker({
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names },
      loadDaemonSdk: async () => sdk,
      startupSignal: controller.signal,
    });
    await vi.waitFor(() => expect(startedCount).toBe(3));
    controller.abort();

    await expect(startup).rejects.toThrow('Daemon worker startup aborted.');
    for (const disconnect of disconnects) {
      expect(disconnect).toHaveBeenCalled();
    }
  });

  it('accepts standby-only object-form capabilities.features without throwing', async () => {
    const sdk = createSdk();
    sdk.client.capabilities.mockResolvedValueOnce({
      v: 1,
      mode: 'http-bridge',
      features: {
        session_attachments: true,
        session_permission_vote: false,
        session_worktree_persistence_v1: true,
      },
      modelServices: [],
      workspaceCwd: '/workspace',
    });
    const handle = await runChannelDaemonWorker({
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      loadDaemonSdk: async () => sdk,
    });
    expect(mockDaemonChannelBridge).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionAttachments: true,
        sessionPermissionVote: false,
        sessionWorktreePersistence: true,
      }),
    );
    await handle.close();
  });
});
