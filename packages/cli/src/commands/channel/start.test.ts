import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChannelBaseOptions } from '@qwen-code/channel-base';

const mockSetGlobalDispatcher = vi.hoisted(() => vi.fn());
const mockEnvHttpProxyAgent = vi.hoisted(() =>
  vi.fn((opts: { httpProxy: string; httpsProxy: string }) => ({
    proxyUrl: opts.httpProxy,
  })),
);
const mockStorageGetGlobalQwenDir = vi.hoisted(() =>
  vi.fn(() => '/tmp/qwen-home'),
);
const mockReadChannelMemory = vi.hoisted(() => vi.fn());
const mockGetChannelMemoryRevision = vi.hoisted(() => vi.fn());
const mockListChannelMemoryEntries = vi.hoisted(() => vi.fn());
const mockAddChannelMemoryEntries = vi.hoisted(() => vi.fn());
const mockUpdateChannelMemoryEntry = vi.hoisted(() => vi.fn());
const mockRemoveChannelMemoryEntries = vi.hoisted(() => vi.fn());
const mockClearChannelMemory = vi.hoisted(() => vi.fn());
const mockRecordChannelMemoryRecallMetrics = vi.hoisted(() => vi.fn());
const mockParseCron = vi.hoisted(() => vi.fn());
const mockNextFireTime = vi.hoisted(() =>
  vi.fn((cron: string) => {
    if (cron === '0 0 31 2 *') {
      throw new Error('No next fire time');
    }
    return new Date('2026-01-01T00:00:00.000Z');
  }),
);
const mockLoadSettings = vi.hoisted(() => vi.fn());
const mockGetExtensionManager = vi.hoisted(() => vi.fn());
const mockReadServiceInfo = vi.hoisted(() => vi.fn());
const mockWriteServiceInfo = vi.hoisted(() => vi.fn());
const mockRemoveServiceInfo = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStdoutLineSafe = vi.hoisted(() => vi.fn());
const mockIgnoreBrokenPipe = vi.hoisted(() => vi.fn());
const mockFindCliEntryPath = vi.hoisted(() => vi.fn());
const mockParseChannelConfig = vi.hoisted(() => vi.fn());
const mockGetPlugin = vi.hoisted(() => vi.fn());
const mockRegisterPlugin = vi.hoisted(() => vi.fn());
const mockChannelConnect = vi.hoisted(() => vi.fn());
const mockChannelDisconnect = vi.hoisted(() => vi.fn());
const mockChannelSetBridge = vi.hoisted(() => vi.fn());
const mockChannelOnToolCall = vi.hoisted(() => vi.fn());
const mockChannelDispatchToolCall = vi.hoisted(() => vi.fn());
const mockChannelOnSessionDied = vi.hoisted(() => vi.fn());
const mockChannelOnBridgeDisconnected = vi.hoisted(() => vi.fn());
const mockCreateChannel = vi.hoisted(() => vi.fn());
const mockBridgeStart = vi.hoisted(() => vi.fn());
const mockBridgeStop = vi.hoisted(() => vi.fn());
const mockBridgeOn = vi.hoisted(() => vi.fn());
const mockAcpBridge = vi.hoisted(() =>
  vi.fn(() => ({
    on: mockBridgeOn,
    start: mockBridgeStart,
    stop: mockBridgeStop,
  })),
);
const mockSanitizeLogText = vi.hoisted(() =>
  vi.fn((text: string, maxLen: number) =>
    String(text).slice(0, maxLen).replace(/\n/g, '\\n').replace(/\r/g, ' '),
  ),
);
const mockRouterClearAll = vi.hoisted(() => vi.fn());
const mockRouterGetTarget = vi.hoisted(() => vi.fn());
const mockRouterHandleSessionDied = vi.hoisted(() => vi.fn());
const mockRouterRestoreSessions = vi.hoisted(() => vi.fn());
const mockRouterSetBridge = vi.hoisted(() => vi.fn());
const mockRouterSetChannelApprovalMode = vi.hoisted(() => vi.fn());
const mockRouterSetChannelScope = vi.hoisted(() => vi.fn());
const mockChannelLoopStoreCreate = vi.hoisted(() => vi.fn());
const mockChannelLoopStoreCreateForTarget = vi.hoisted(() => vi.fn());
const mockChannelLoopStoreListForTarget = vi.hoisted(() => vi.fn());
const mockChannelLoopStoreDisable = vi.hoisted(() => vi.fn());
const mockChannelLoopStore = vi.hoisted(() =>
  vi.fn(() => ({
    create: mockChannelLoopStoreCreate,
    createForTarget: mockChannelLoopStoreCreateForTarget,
    listForTarget: mockChannelLoopStoreListForTarget,
    disable: mockChannelLoopStoreDisable,
  })),
);
const mockChannelLoopSchedulerStart = vi.hoisted(() => vi.fn());
const mockChannelLoopSchedulerStop = vi.hoisted(() => vi.fn());
const mockChannelLoopSchedulerMarkRecovery = vi.hoisted(() => vi.fn());
const mockChannelLoopScheduler = vi.hoisted(() =>
  vi.fn((_options?: unknown) => ({
    start: mockChannelLoopSchedulerStart,
    stop: mockChannelLoopSchedulerStop,
    markBridgeRecovery: mockChannelLoopSchedulerMarkRecovery,
  })),
);
const mockSessionRouter = vi.hoisted(() =>
  vi.fn(() => ({
    clearAll: mockRouterClearAll,
    getTarget: mockRouterGetTarget,
    handleSessionDied: mockRouterHandleSessionDied,
    restoreSessions: mockRouterRestoreSessions,
    setBridge: mockRouterSetBridge,
    setChannelApprovalMode: mockRouterSetChannelApprovalMode,
    setChannelScope: mockRouterSetChannelScope,
  })),
);

vi.mock('undici', () => ({
  EnvHttpProxyAgent: mockEnvHttpProxyAgent,
  setGlobalDispatcher: mockSetGlobalDispatcher,
}));

vi.mock('@qwen-code/qwen-code-core/memory/channel-memory.js', () => ({
  addChannelMemoryEntries: mockAddChannelMemoryEntries,
  clearChannelMemory: mockClearChannelMemory,
  getChannelMemoryRevision: mockGetChannelMemoryRevision,
  listChannelMemoryEntries: mockListChannelMemoryEntries,
  readChannelMemory: mockReadChannelMemory,
  removeChannelMemoryEntries: mockRemoveChannelMemoryEntries,
  updateChannelMemoryEntry: mockUpdateChannelMemoryEntry,
}));

vi.mock('@qwen-code/qwen-code-core/telemetry/metrics.js', () => ({
  recordChannelMemoryRecallMetrics: mockRecordChannelMemoryRecallMetrics,
}));

vi.mock('@qwen-code/qwen-code-core/config/storage.js', () => ({
  Storage: {
    getGlobalQwenDir: mockStorageGetGlobalQwenDir,
  },
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/cronParser.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/cronParser.js')
    >()),
    nextFireTime: mockNextFireTime,
    parseCron: mockParseCron,
  }),
);

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: mockLoadSettings,
}));

vi.mock('../extensions/utils.js', () => ({
  getExtensionManager: mockGetExtensionManager,
}));

vi.mock('@qwen-code/serve/support/commands/channel/pidfile.js', () => ({
  readServiceInfo: mockReadServiceInfo,
  removeServiceInfo: mockRemoveServiceInfo,
  writeServiceInfo: mockWriteServiceInfo,
}));

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  ignoreBrokenPipe: mockIgnoreBrokenPipe,
  writeStderrLine: mockWriteStderrLine,
  writeStdoutLine: mockWriteStdoutLine,
  writeStdoutLineSafe: mockWriteStdoutLineSafe,
}));

vi.mock('@qwen-code/serve/support/commands/channel/config-utils.js', () => ({
  findCliEntryPath: mockFindCliEntryPath,
  parseChannelConfig: mockParseChannelConfig,
}));

vi.mock(
  '@qwen-code/serve/support/commands/channel/channel-registry.js',
  () => ({
    getPlugin: mockGetPlugin,
    registerPlugin: mockRegisterPlugin,
  }),
);

vi.mock('@qwen-code/channel-base', () => ({
  AcpBridge: mockAcpBridge,
  ChannelLoopScheduler: mockChannelLoopScheduler,
  ChannelLoopStore: mockChannelLoopStore,
  sanitizeLogText: mockSanitizeLogText,
  SessionRouter: mockSessionRouter,
}));

vi.mock('@qwen-code/channel-base/sanitize', () => ({
  sanitizeLogText: mockSanitizeLogText,
}));

import {
  BRIDGE_SESSION_RESTORE_TIMEOUT_MS,
  CHANNEL_DISCONNECT_DRAIN_MS,
  resolveExtensionChannelEntrySpecifier,
  resolveProxy,
  startCommand,
} from './start.js';
import { installCliServeHost } from '../../serve-host.js';

beforeEach(() => {
  installCliServeHost();
});

type StartCommandArgs = Parameters<NonNullable<typeof startCommand.handler>>[0];

const invokeStartHandler = async (
  args: Partial<StartCommandArgs>,
): Promise<void> => {
  const handler = startCommand.handler;
  if (!handler) {
    throw new Error('startCommand handler is missing');
  }
  await handler({ _: [], $0: 'qwen', ...args } as StartCommandArgs);
};

const mockParsedChannelConfig = {
  cwd: '/tmp/qwen-channel-test',
  model: 'qwen-test-model',
  sessionScope: 'user',
  type: 'telegram',
};

const mockChannel = {
  connect: mockChannelConnect,
  disconnect: mockChannelDisconnect,
  onSessionDied: mockChannelOnSessionDied,
  onToolCall: mockChannelOnToolCall,
  dispatchToolCall: mockChannelDispatchToolCall,
  onBridgeDisconnected: mockChannelOnBridgeDisconnected,
  setBridge: mockChannelSetBridge,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockBridgeStart.mockResolvedValue(undefined);
  mockChannelConnect.mockRejectedValue(new Error('stop after channel setup'));
  mockCreateChannel.mockReturnValue(mockChannel);
  mockFindCliEntryPath.mockReturnValue('/tmp/qwen-cli-entry.js');
  mockGetExtensionManager.mockResolvedValue({ getLoadedExtensions: () => [] });
  mockGetPlugin.mockResolvedValue({ createChannel: mockCreateChannel });
  mockLoadSettings.mockReturnValue({ merged: { channels: {} } });
  mockNextFireTime.mockImplementation((cron: string) => {
    if (cron === '0 0 31 2 *') {
      throw new Error('No next fire time');
    }
    return new Date('2026-01-01T00:00:00.000Z');
  });
  mockParseChannelConfig.mockResolvedValue(mockParsedChannelConfig);
  mockReadServiceInfo.mockReturnValue(null);
  mockRouterGetTarget.mockReturnValue(undefined);
  mockRouterRestoreSessions.mockResolvedValue({ failed: 0, restored: 0 });
  mockStorageGetGlobalQwenDir.mockReturnValue('/tmp/qwen-home');
  mockChannelLoopStoreCreate.mockResolvedValue({ id: 'job-1' });
  mockChannelLoopStoreCreateForTarget.mockResolvedValue({ id: 'job-1' });
  mockChannelLoopStoreListForTarget.mockResolvedValue([]);
  mockChannelLoopStoreDisable.mockResolvedValue(true);
  delete process.env['HTTPS_PROXY'];
  delete process.env['https_proxy'];
  delete process.env['HTTP_PROXY'];
  delete process.env['http_proxy'];
  delete process.env['QWEN_CODE_DISABLE_CRON'];
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('resolveProxy', () => {
  it('prefers the CLI proxy over settings and environment proxies', async () => {
    process.env['HTTPS_PROXY'] = 'http://env.example.com:8080';

    const proxy = await resolveProxy(
      'http://cli.example.com:8080',
      'http://settings.example.com:8080',
    );

    expect(proxy).toBe('http://cli.example.com:8080');
    expect(mockEnvHttpProxyAgent).toHaveBeenCalledWith({
      httpProxy: 'http://cli.example.com:8080',
      httpsProxy: 'http://cli.example.com:8080',
    });
    expect(mockSetGlobalDispatcher).toHaveBeenCalledWith({
      proxyUrl: 'http://cli.example.com:8080',
    });
  });

  it('prefers settings.proxy over environment proxies', async () => {
    process.env['HTTPS_PROXY'] = 'http://env.example.com:8080';

    const proxy = await resolveProxy(
      undefined,
      'http://settings.example.com:8080',
    );

    expect(proxy).toBe('http://settings.example.com:8080');
    expect(mockEnvHttpProxyAgent).toHaveBeenCalledWith({
      httpProxy: 'http://settings.example.com:8080',
      httpsProxy: 'http://settings.example.com:8080',
    });
  });

  it('falls back to proxy environment variables', async () => {
    process.env['HTTP_PROXY'] = 'http://env.example.com:8080';

    const proxy = await resolveProxy();

    expect(proxy).toBe('http://env.example.com:8080');
    expect(mockEnvHttpProxyAgent).toHaveBeenCalledWith({
      httpProxy: 'http://env.example.com:8080',
      httpsProxy: 'http://env.example.com:8080',
    });
  });
});

describe('resolveExtensionChannelEntrySpecifier', () => {
  it('returns a file URL for extension channel entry paths', () => {
    const extensionPath = join('/tmp', 'qwen extension');
    const entry = join('dist', 'channel.js');

    expect(resolveExtensionChannelEntrySpecifier(extensionPath, entry)).toBe(
      pathToFileURL(join(extensionPath, entry)).href,
    );
  });
});

describe('startCommand.handler', () => {
  it('installs single-channel shutdown before connect finishes', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    const connect = new Promise<void>(() => {});
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn(() => connect),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(channel.connect).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGINT',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(shutdown).toBeDefined();

      const closing = shutdown!();
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(channel.disconnect).toHaveBeenCalledOnce();
      expect(channel.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
        channel.waitForDisconnect.mock.invocationCallOrder[0]!,
      );
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await closing;

      expect(mockIgnoreBrokenPipe).toHaveBeenCalledOnce();
      expect(mockWriteStdoutLineSafe).toHaveBeenCalledWith(
        '\n[Channel] Shutting down...',
      );
      expect(mockWriteServiceInfo).not.toHaveBeenCalled();
      expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('keeps single-channel startup pending until signal shutdown drains', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    let rejectConnect!: (error: Error) => void;
    const connect = new Promise<void>((_resolve, reject) => {
      rejectConnect = reject;
    });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn(() => connect),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      let settled = false;
      const starting = invokeStartHandler({ name: 'telegram' }).finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(channel.connect).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGINT',
      )?.[1] as (() => Promise<void>) | undefined;

      const closing = shutdown!();
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );
      rejectConnect(new Error('connection cancelled'));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(settled).toBe(false);
      expect(mockBridgeStop).not.toHaveBeenCalled();

      releaseDrain();
      await Promise.all([closing, starting]);

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(settled).toBe(true);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('bounds standalone shutdown when a channel drain never settles', async () => {
    vi.useFakeTimers();
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => new Promise<void>(() => undefined)),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      const closing = shutdown!();
      await vi.advanceTimersByTimeAsync(CHANNEL_DISCONNECT_DRAIN_MS - 1);
      expect(mockBridgeStop).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await closing;

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        `[Channel] disconnect drain exceeded ${CHANNEL_DISCONNECT_DRAIN_MS}ms; continuing shutdown.`,
      );
      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(mockRouterClearAll).toHaveBeenCalledOnce();
      expect(mockRemoveServiceInfo).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('installs start-all shutdown while a later channel is connecting', async () => {
    const configuredChannels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    mockLoadSettings.mockReturnValue({
      merged: { channels: configuredChannels },
    });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
    }));
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    let releaseSecondDrain!: () => void;
    const secondDrain = new Promise<void>((resolve) => {
      releaseSecondDrain = resolve;
    });
    const first = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    const second = {
      ...mockChannel,
      connect: vi.fn(() => new Promise<void>(() => {})),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => secondDrain),
    };
    mockCreateChannel.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      void invokeStartHandler({});
      await vi.waitFor(() => expect(second.connect).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(shutdown).toBeDefined();

      const closing = shutdown!();
      await vi.waitFor(() =>
        expect(first.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(first.disconnect).toHaveBeenCalledOnce();
      expect(second.disconnect).toHaveBeenCalledOnce();
      expect(second.waitForDisconnect).toHaveBeenCalledOnce();
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockBridgeStop).not.toHaveBeenCalled();
      releaseSecondDrain();
      await closing;

      expect(mockIgnoreBrokenPipe).toHaveBeenCalledOnce();
      expect(mockWriteStdoutLineSafe).toHaveBeenCalledWith(
        '\n[Channel] Shutting down...',
      );
      expect(mockWriteStdoutLineSafe).toHaveBeenCalledWith(
        '[Channel] "first" disconnected.',
      );
      expect(mockWriteStdoutLineSafe).toHaveBeenCalledWith(
        '[Channel] "second" disconnected.',
      );
      expect(mockWriteServiceInfo).not.toHaveBeenCalled();
      expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('waits for a failed single-channel connection to drain before exiting', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockRejectedValue(new Error('connect failed')),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      const starting = invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await expect(starting).rejects.toThrow('process.exit: 1');

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      exitSpy.mockRestore();
    }
  });

  it('waits for failed start-all connections to drain before exiting', async () => {
    const configuredChannels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    mockLoadSettings.mockReturnValue({
      merged: { channels: configuredChannels },
    });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
    }));
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const first = {
      ...mockChannel,
      connect: vi.fn().mockRejectedValue(new Error('first failed')),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    const second = {
      ...mockChannel,
      connect: vi.fn().mockRejectedValue(new Error('second failed')),
      disconnect: vi.fn(),
    };
    mockCreateChannel.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      const starting = invokeStartHandler({});
      await vi.waitFor(() =>
        expect(first.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(first.disconnect).toHaveBeenCalledOnce();
      expect(second.disconnect).toHaveBeenCalledOnce();
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await expect(starting).rejects.toThrow('process.exit: 1');

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      exitSpy.mockRestore();
    }
  });

  it('waits for a single channel to drain before exiting on shutdown', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const waitForDisconnect = vi.fn(() => drain);
    mockCreateChannel.mockReturnValueOnce({
      ...mockChannel,
      waitForDisconnect,
    });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() =>
        expect(
          processOnSpy.mock.calls.some(([event]) => event === 'SIGINT'),
        ).toBe(true),
      );
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGINT',
      )?.[1] as (() => Promise<void>) | undefined;

      const closing = shutdown!();
      await vi.waitFor(() => expect(waitForDisconnect).toHaveBeenCalled());
      void shutdown!();
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(mockBridgeStop).not.toHaveBeenCalled();

      releaseDrain();
      await closing;

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
      expect(mockRemoveServiceInfo).toHaveBeenCalledOnce();
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('waits for every channel to drain before start-all exits', async () => {
    const configuredChannels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    mockLoadSettings.mockReturnValue({
      merged: { channels: configuredChannels },
    });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
    }));
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    let releaseSecondDrain!: () => void;
    const secondDrain = new Promise<void>((resolve) => {
      releaseSecondDrain = resolve;
    });
    const first = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    const second = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => secondDrain),
    };
    mockCreateChannel.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      void invokeStartHandler({});
      await vi.waitFor(() =>
        expect(
          processOnSpy.mock.calls.some(([event]) => event === 'SIGTERM'),
        ).toBe(true),
      );
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      const closing = shutdown!();
      await vi.waitFor(() =>
        expect(first.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(first.disconnect).toHaveBeenCalledOnce();
      expect(second.disconnect).toHaveBeenCalledOnce();
      expect(second.waitForDisconnect).toHaveBeenCalledOnce();
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
      releaseSecondDrain();
      await closing;

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
      expect(mockRemoveServiceInfo).toHaveBeenCalledOnce();
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('refuses to start when channels are managed by qwen serve', async () => {
    mockReadServiceInfo.mockReturnValue({
      owner: 'serve',
      pid: 1234,
      servePid: 1234,
      workerPid: 5678,
      startedAt: '2026-01-01T00:00:00.000Z',
      channels: ['telegram'],
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('managed by qwen serve'),
    );
    expect(mockBridgeStart).not.toHaveBeenCalled();
  });

  it('rejects named sessions in standalone single-channel mode', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    mockParseChannelConfig.mockResolvedValue({
      ...mockParsedChannelConfig,
      multiSession: true,
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('only for daemon-managed Channels'),
    );
    expect(mockAcpBridge).not.toHaveBeenCalled();
  });

  it('rejects named sessions in standalone all-channel mode', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    mockParseChannelConfig.mockResolvedValue({
      ...mockParsedChannelConfig,
      multiSession: true,
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('only for daemon-managed Channels'),
    );
    expect(mockAcpBridge).not.toHaveBeenCalled();
  });

  it('loads settings.merged.proxy when no CLI proxy is provided', async () => {
    const settingsProxy = 'http://settings.example.com:8080';
    const envProxy = 'http://env.example.com:8080';
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({
      merged: {
        channels,
        proxy: settingsProxy,
        general: { language: 'auto' },
      },
    });
    vi.stubEnv('QWEN_CODE_LANG', '');
    vi.stubEnv('LANG', 'zh_CN.UTF-8');
    process.env['HTTPS_PROXY'] = envProxy;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockLoadSettings).toHaveBeenCalledWith(process.cwd());
    expect(mockEnvHttpProxyAgent).toHaveBeenCalledWith({
      httpProxy: settingsProxy,
      httpsProxy: settingsProxy,
    });
    expect(mockEnvHttpProxyAgent).not.toHaveBeenCalledWith({
      httpProxy: envProxy,
      httpsProxy: envProxy,
    });
    expect(mockCreateChannel).toHaveBeenCalledWith(
      'telegram',
      mockParsedChannelConfig,
      expect.any(Object),
      expect.objectContaining({
        proxy: settingsProxy,
        displayLanguage: 'zh',
        loopController: expect.objectContaining({
          create: expect.any(Function),
          createForTarget: expect.any(Function),
          listForTarget: expect.any(Function),
          disable: expect.any(Function),
          validateCron: expect.any(Function),
          nextFireTime: expect.any(Function),
        }),
      }),
    );

    const options = mockCreateChannel.mock.calls[0]?.[3] as
      | ChannelBaseOptions
      | undefined;
    const input = {
      channelName: 'telegram',
      target: {
        channelName: 'telegram',
        senderId: 'alice',
        chatId: 'chat-1',
        isGroup: false,
      },
      cwd: '/tmp/qwen-channel-test',
      cron: '0 9 * * *',
      prompt: 'post summary',
      recurring: true,
      createdBy: 'Alice',
    };
    expect(options?.loopController?.createForTarget).toBeDefined();
    await options!.loopController!.createForTarget!(input, 3);
    expect(mockChannelLoopStoreCreateForTarget).toHaveBeenCalledWith(input, 3);
  });

  it('passes the default Chinese language to the channel', async () => {
    mockLoadSettings.mockReturnValue({
      merged: {
        channels: { telegram: { type: 'telegram' } },
        general: { language: 'Chinese' },
      },
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockCreateChannel).toHaveBeenCalledWith(
      'telegram',
      mockParsedChannelConfig,
      expect.any(Object),
      expect.objectContaining({ locale: 'zh' }),
    );
  });

  it('uses available env-var resolution for single-channel config', async () => {
    const channels = { telegram: { type: 'telegram', token: '$BOT_TOKEN' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockParseChannelConfig).toHaveBeenCalledWith(
      'telegram',
      channels.telegram,
      process.cwd(),
      { resolveEnvVars: 'available' },
    );
  });

  it('rejects cron expressions that cannot fire', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const options = mockCreateChannel.mock.calls[0]?.[3] as
      | ChannelBaseOptions
      | undefined;
    const impossibleCron = '0 0 31 2 *';
    expect(() => options?.loopController?.validateCron(impossibleCron)).toThrow(
      'No next fire time',
    );
    expect(mockParseCron).toHaveBeenCalledWith(impossibleCron);
    expect(mockNextFireTime).toHaveBeenCalledWith(
      impossibleCron,
      expect.any(Date),
    );
  });

  it('does not expose channel loops when cron is disabled', async () => {
    const channels = { telegram: { type: 'telegram' } };
    process.env['QWEN_CODE_DISABLE_CRON'] = '1';
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
      delete process.env['QWEN_CODE_DISABLE_CRON'];
    }

    const options = mockCreateChannel.mock.calls[0]?.[3] as
      | ChannelBaseOptions
      | undefined;
    expect(options?.loopController).toBeUndefined();
    expect(mockChannelLoopStore).not.toHaveBeenCalled();
    expect(mockChannelLoopScheduler).not.toHaveBeenCalled();
  });

  it('does not expose channel loops when starting all channels with cron disabled', async () => {
    const channels = {
      telegram: { type: 'telegram' },
      feishu: { type: 'feishu' },
    };
    process.env['QWEN_CODE_DISABLE_CRON'] = '1';
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
      delete process.env['QWEN_CODE_DISABLE_CRON'];
    }

    expect(mockCreateChannel).toHaveBeenCalledTimes(2);
    for (const call of mockCreateChannel.mock.calls) {
      const options = call[3] as ChannelBaseOptions;
      expect(options.loopController).toBeUndefined();
    }
    expect(mockChannelLoopStore).not.toHaveBeenCalled();
    expect(mockChannelLoopScheduler).not.toHaveBeenCalled();
  });

  it('does not expose channel loops when cron is disabled in settings', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({
      merged: { channels, experimental: { cron: false } },
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const options = mockCreateChannel.mock.calls[0]?.[3] as
      | ChannelBaseOptions
      | undefined;
    expect(options?.loopController).toBeUndefined();
    expect(mockChannelLoopStore).not.toHaveBeenCalled();
    expect(mockChannelLoopScheduler).not.toHaveBeenCalled();
  });

  it('cleans up a single channel when pidfile creation races', async () => {
    const channels = { telegram: { type: 'telegram' } };
    const err = new Error('EEXIST') as NodeJS.ErrnoException;
    err.code = 'EEXIST';
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    mockWriteServiceInfo.mockImplementationOnce(() => {
      throw err;
    });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const processOffSpy = vi.spyOn(process, 'off');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      const starting = invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(processOffSpy).toHaveBeenCalledWith(
        'SIGINT',
        expect.any(Function),
      );
      expect(processOffSpy).toHaveBeenCalledWith(
        'SIGTERM',
        expect.any(Function),
      );
      expect(processOffSpy.mock.invocationCallOrder.at(-1)).toBeLessThan(
        channel.waitForDisconnect.mock.invocationCallOrder[0]!,
      );
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await expect(starting).rejects.toThrow('process.exit: 1');
    } finally {
      processOnSpy.mockRestore();
      processOffSpy.mockRestore();
      exitSpy.mockRestore();
    }

    expect(mockWriteServiceInfo).toHaveBeenCalledWith(['telegram']);
    expect(channel.disconnect).toHaveBeenCalled();
    expect(mockBridgeStop).toHaveBeenCalled();
    expect(mockRouterClearAll).toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('started concurrently'),
    );
  });

  it('reports an unverifiable pidfile instead of a concurrent start', async () => {
    const channels = { telegram: { type: 'telegram' } };
    const err = Object.assign(
      new Error(
        'Channel service pidfile /home/u/.qwen/channels/service.pid holds a record this machine cannot verify.',
      ),
      { code: 'channel_service_conflict' },
    );
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockChannelConnect.mockResolvedValue(undefined);
    mockWriteServiceInfo.mockImplementationOnce(() => {
      throw err;
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockChannelDisconnect).toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(`Error: ${err.message}`);
  });

  it('continues pidfile race cleanup when teardown steps throw', async () => {
    const channels = { telegram: { type: 'telegram' } };
    const err = new Error('EEXIST') as NodeJS.ErrnoException;
    err.code = 'EEXIST';
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockChannelConnect.mockResolvedValue(undefined);
    mockChannelDisconnect.mockImplementationOnce(() => {
      throw new Error('disconnect boom');
    });
    const waitForDisconnect = vi.fn(() => {
      throw new Error('drain boom');
    });
    mockCreateChannel.mockReturnValueOnce({
      ...mockChannel,
      waitForDisconnect,
    });
    mockBridgeStop.mockImplementationOnce(() => {
      throw new Error('stop boom');
    });
    mockWriteServiceInfo.mockImplementationOnce(() => {
      throw err;
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockChannelDisconnect).toHaveBeenCalled();
    expect(waitForDisconnect).toHaveBeenCalled();
    expect(mockBridgeStop).toHaveBeenCalled();
    expect(mockRouterClearAll).toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('started concurrently'),
    );
  });

  it('waits for asynchronous channel cleanup before standalone exit', async () => {
    const channels = { telegram: { type: 'telegram' } };
    let finishDisconnect!: () => void;
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockChannelConnect.mockResolvedValue(undefined);
    // The drain contract lives on waitForDisconnect: disconnectChannels
    // discards the disconnect() return value and awaits only this hook, so
    // the pending promise must hang off it for the test to detect a
    // regression that exits before the drain settles.
    const waitForDisconnect = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishDisconnect = resolve;
        }),
    );
    mockCreateChannel.mockReturnValueOnce({
      ...mockChannel,
      waitForDisconnect,
    });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([eventName]) => eventName === 'SIGTERM',
      )?.[1] as (() => void | Promise<void>) | undefined;
      expect(shutdown).toBeDefined();

      const shuttingDown = Promise.resolve(shutdown!());
      await vi.waitFor(() => expect(mockChannelDisconnect).toHaveBeenCalled());
      await vi.waitFor(() => expect(waitForDisconnect).toHaveBeenCalled());
      // Let a real macrotask elapse: if shutdown did not await the drain,
      // exit(0) would have fired by now.
      await new Promise((resolve) => setImmediate(resolve));
      expect(exitSpy).not.toHaveBeenCalled();

      finishDisconnect();
      await shuttingDown;

      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('cleans up all connected channels when pidfile creation races', async () => {
    const channels = {
      telegram: { type: 'telegram' },
      feishu: { type: 'feishu' },
    };
    const err = new Error('EEXIST') as NodeJS.ErrnoException;
    err.code = 'EEXIST';
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockChannelConnect.mockResolvedValue(undefined);
    mockWriteServiceInfo.mockImplementationOnce(() => {
      throw err;
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockWriteServiceInfo).toHaveBeenCalledWith(['telegram', 'feishu']);
    expect(mockChannelDisconnect).toHaveBeenCalledTimes(2);
    expect(mockBridgeStop).toHaveBeenCalled();
    expect(mockRouterClearAll).toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('started concurrently'),
    );
  });

  it('starts a standalone AcpBridge before creating the channel', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockParseChannelConfig.mockResolvedValue({
      ...mockParsedChannelConfig,
      approvalMode: 'yolo',
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const bridge = mockAcpBridge.mock.results[0]!.value;
    const router = mockSessionRouter.mock.results[0]!.value;
    expect(mockAcpBridge).toHaveBeenCalledWith({
      cliEntryPath: '/tmp/qwen-cli-entry.js',
      cwd: mockParsedChannelConfig.cwd,
      model: mockParsedChannelConfig.model,
    });
    expect(mockBridgeStart.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateChannel.mock.invocationCallOrder[0]!,
    );
    expect(mockSessionRouter).toHaveBeenCalledWith(
      bridge,
      mockParsedChannelConfig.cwd,
      mockParsedChannelConfig.sessionScope,
      expect.any(String),
    );
    expect(mockRouterSetChannelApprovalMode).toHaveBeenCalledWith(
      'telegram',
      'yolo',
    );
    expect(mockCreateChannel).toHaveBeenCalledWith(
      'telegram',
      expect.objectContaining({
        ...mockParsedChannelConfig,
        approvalMode: 'yolo',
      }),
      bridge,
      expect.objectContaining({ router }),
    );
  });

  it('removes router sessions when the bridge reports session death', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const sessionDiedListener = mockBridgeOn.mock.calls.find(
      ([eventName]) => eventName === 'sessionDied',
    )?.[1] as
      | ((event: { sessionId: string; reason?: string }) => void)
      | undefined;
    expect(sessionDiedListener).toBeDefined();

    sessionDiedListener!({
      sessionId: 'dead\nsession',
      reason: 'boom\nreason',
    });

    expect(mockSanitizeLogText).toHaveBeenCalledWith('dead\nsession', 128);
    expect(mockSanitizeLogText).toHaveBeenCalledWith('boom\nreason', 512);
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      '[Channel] Session dead\\nsession died (boom\\nreason), updating routing state',
    );
    expect(mockRouterHandleSessionDied).toHaveBeenCalledWith('dead\nsession');
    expect(mockChannelOnSessionDied).not.toHaveBeenCalled();
  });

  it('dispatches bridge tool calls to the routed channel', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const toolCallListener = mockBridgeOn.mock.calls.find(
      ([eventName]) => eventName === 'toolCall',
    )?.[1] as
      | ((event: {
          sessionId: string;
          toolCallId: string;
          kind: string;
          title: string;
          status: string;
        }) => void)
      | undefined;
    expect(toolCallListener).toBeDefined();

    const event = {
      sessionId: 's-1',
      toolCallId: 'tool-1',
      kind: 'function',
      title: 'Read file',
      status: 'running',
    };
    mockRouterGetTarget.mockReturnValue({
      channelName: 'telegram',
      senderId: 'alice',
      chatId: 'chat1',
    });

    toolCallListener!(event);

    expect(mockRouterGetTarget).toHaveBeenCalledWith('s-1');
    expect(mockChannelDispatchToolCall).toHaveBeenCalledWith(event);
    expect(mockChannelOnToolCall).not.toHaveBeenCalled();
  });

  it('dispatches session death to the owning channel when the route is known', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockRouterGetTarget.mockReturnValue({
      channelName: 'telegram',
      senderId: 'alice',
      chatId: 'chat1',
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const sessionDiedListener = mockBridgeOn.mock.calls.find(
      ([eventName]) => eventName === 'sessionDied',
    )?.[1] as ((event: { sessionId: string }) => void) | undefined;
    expect(sessionDiedListener).toBeDefined();

    sessionDiedListener!({ sessionId: 'dead-session' });

    expect(mockChannelOnSessionDied).toHaveBeenCalledWith('dead-session');
    expect(mockRouterHandleSessionDied).not.toHaveBeenCalled();
  });

  it('registers session cleanup on the replacement bridge before restoring sessions', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      const restartedBridge = mockAcpBridge.mock.results[1]!.value;
      expect(mockRouterSetBridge).toHaveBeenCalledWith(restartedBridge);
      expect(mockChannelSetBridge).toHaveBeenCalledWith(restartedBridge);
      expect(mockChannelConnect).toHaveBeenCalledTimes(1);

      const sessionDiedCalls = mockBridgeOn.mock.calls.filter(
        ([eventName]) => eventName === 'sessionDied',
      );
      expect(sessionDiedCalls).toHaveLength(2);
      const restartedSessionDiedListener = sessionDiedCalls[1]![1] as (event: {
        sessionId: string;
      }) => void;
      expect(mockBridgeOn.mock.invocationCallOrder.at(-2)).toBeLessThan(
        mockRouterRestoreSessions.mock.invocationCallOrder[0]!,
      );
      expect(mockChannelConnect.mock.invocationCallOrder[0]).toBeLessThan(
        mockRouterRestoreSessions.mock.invocationCallOrder[0]!,
      );

      restartedSessionDiedListener({ sessionId: 'dead-after-restart' });

      expect(mockRouterHandleSessionDied).toHaveBeenCalledWith(
        'dead-after-restart',
      );
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('recovers a standalone bridge without reconnecting the channel adapter', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      expect(mockChannelConnect).toHaveBeenCalledTimes(1);
      expect(mockChannelDisconnect).not.toHaveBeenCalled();
      expect(mockChannelLoopSchedulerMarkRecovery).toHaveBeenCalled();
      expect(mockChannelLoopSchedulerStop).not.toHaveBeenCalled();
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('clears channel transient state when the standalone bridge disconnects', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      expect(mockChannelOnBridgeDisconnected).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      // Transient cleanup does not preempt crash recovery: the sessions
      // still restore on the replacement bridge.
      expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(1);
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not restart the bridge after shutdown begins', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      const closing = shutdown!();
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockAcpBridge).toHaveBeenCalledOnce();
      expect(mockRouterRestoreSessions).not.toHaveBeenCalled();

      releaseDrain();
      await closing;
      expect(mockBridgeStop).toHaveBeenCalledOnce();
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('stops a replacement bridge when shutdown begins during restart', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    let releaseRestart!: () => void;
    const restarting = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });
    mockBridgeStart
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(restarting);
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockAcpBridge).toHaveBeenCalledTimes(2));

      const closing = shutdown!();
      releaseRestart();
      await vi.waitFor(() => expect(mockBridgeStop).toHaveBeenCalledOnce());

      expect(mockRouterRestoreSessions).not.toHaveBeenCalled();
      expect(mockRouterSetBridge).not.toHaveBeenCalled();
      expect(mockChannelSetBridge).not.toHaveBeenCalled();
      expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
        expect.stringContaining('[Channel] Bridge restarted.'),
      );

      releaseDrain();
      await closing;
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('stops a replacement bridge when shutdown begins during session restore', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    let releaseRestore!: (value: { failed: number; restored: number }) => void;
    mockRouterRestoreSessions.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseRestore = resolve;
      }),
    );
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() =>
        expect(mockRouterRestoreSessions).toHaveBeenCalledOnce(),
      );

      const closing = shutdown!();
      releaseRestore({ failed: 0, restored: 1 });
      await vi.waitFor(() => expect(mockBridgeStop).toHaveBeenCalledOnce());

      expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
        expect.stringContaining('[Channel] Bridge restarted.'),
      );

      releaseDrain();
      await closing;
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('coalesces duplicate standalone disconnect events into one recovery', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      disconnectedListener!();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(6000);
      disconnectedListener!();

      expect(mockAcpBridge).toHaveBeenCalledTimes(2);
      expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(1);
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('waits for channel drains before giving up bridge recovery', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      vi.useFakeTimers();

      for (let crash = 1; crash <= 3; crash++) {
        const disconnectedListener = mockBridgeOn.mock.calls
          .filter(([eventName]) => eventName === 'disconnected')
          .at(-1)?.[1] as (() => void) | undefined;
        disconnectedListener!();
        await vi.advanceTimersByTimeAsync(3000);
        await vi.waitFor(() =>
          expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(crash),
        );
        await Promise.resolve();
      }

      const disconnectedListener = mockBridgeOn.mock.calls
        .filter(([eventName]) => eventName === 'disconnected')
        .at(-1)?.[1] as (() => void) | undefined;
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;
      disconnectedListener!();
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );

      expect(channel.disconnect).toHaveBeenCalledOnce();
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      await shutdown!();
      releaseDrain();
      await vi.waitFor(() => expect(mockRemoveServiceInfo).toHaveBeenCalled());

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(channel.disconnect).toHaveBeenCalledOnce();
      expect(exitSpy.mock.calls[0]?.[0]).toBe(1);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('lets shutdown own cleanup when a bridge restart rejects', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let rejectRestart!: (error: Error) => void;
    const restarting = new Promise<void>((_resolve, reject) => {
      rejectRestart = reject;
    });
    mockBridgeStart
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(restarting);
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn().mockResolvedValue(undefined),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockAcpBridge).toHaveBeenCalledTimes(2));

      const closing = shutdown!();
      rejectRestart(new Error('restore failed'));
      await closing;
      await Promise.resolve();

      expect(exitSpy.mock.calls[0]?.[0]).toBe(0);
      expect(channel.disconnect).toHaveBeenCalledOnce();
      expect(mockWriteStderrLine).not.toHaveBeenCalledWith(
        expect.stringContaining('[Channel] Failed to restart bridge:'),
      );
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps the readiness gate blocked and coalesces replacement disconnects', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    let resolveFirstRestore:
      | ((value: { failed: number; restored: number }) => void)
      | undefined;
    let resolveSecondRestore:
      | ((value: { failed: number; restored: number }) => void)
      | undefined;
    mockRouterRestoreSessions
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRestore = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondRestore = resolve;
          }),
      );
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));
      const options = mockCreateChannel.mock.calls[0]?.[3] as
        | ChannelBaseOptions
        | undefined;
      const firstDisconnect = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;
      expect(firstDisconnect).toBeDefined();

      vi.useFakeTimers();
      firstDisconnect!();
      const recoveryGate = options?.bridgeRecovery?.();
      let gateReleased = false;
      void recoveryGate?.then(() => {
        gateReleased = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() =>
        expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(1),
      );

      const disconnectListeners = mockBridgeOn.mock.calls.filter(
        ([eventName]) => eventName === 'disconnected',
      );
      expect(disconnectListeners).toHaveLength(2);
      const replacementDisconnect = disconnectListeners[1]![1] as () => void;
      replacementDisconnect();
      replacementDisconnect();

      resolveFirstRestore!({ failed: 0, restored: 0 });
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() =>
        expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(2),
      );

      expect(gateReleased).toBe(false);
      expect(mockAcpBridge).toHaveBeenCalledTimes(3);

      resolveSecondRestore!({ failed: 0, restored: 0 });
      await vi.waitFor(() => expect(gateReleased).toBe(true));

      expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(2);
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('cleans up standalone service state when replacement startup fails', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    mockBridgeStart
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('replacement failed'));
    mockChannelDisconnect.mockImplementationOnce(() => {
      throw new Error('disconnect failed');
    });
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockRemoveServiceInfo).toHaveBeenCalled());

      expect(mockRouterClearAll).toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('stops the replacement bridge when session restore fails', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    mockRouterRestoreSessions.mockRejectedValueOnce(
      new Error('restore failed'),
    );
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockRemoveServiceInfo).toHaveBeenCalled());

      expect(mockBridgeStart).toHaveBeenCalledTimes(2);
      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('times out a wedged session restore and stops the replacement bridge', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    mockRouterRestoreSessions.mockImplementationOnce(
      () => new Promise(() => {}),
    );
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(
        3000 + BRIDGE_SESSION_RESTORE_TIMEOUT_MS,
      );
      await vi.waitFor(() => expect(mockRemoveServiceInfo).toHaveBeenCalled());

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        expect.stringContaining('Session restore timed out'),
      );
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('starts all channels with one shared bridge and router', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    mockLoadSettings.mockReturnValue({
      merged: { channels, general: { language: 'Chinese' } },
    });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
      model: 'shared-model',
      sessionScope: name === 'first' ? 'thread' : 'single',
      approvalMode: name === 'first' ? 'yolo' : 'default',
    }));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
    }

    const bridge = mockAcpBridge.mock.results[0]!.value;
    const router = mockSessionRouter.mock.results[0]!.value;
    expect(mockAcpBridge).toHaveBeenCalledTimes(1);
    expect(mockAcpBridge).toHaveBeenCalledWith({
      cliEntryPath: '/tmp/qwen-cli-entry.js',
      cwd: process.cwd(),
      model: 'shared-model',
    });
    expect(mockSessionRouter).toHaveBeenCalledWith(
      bridge,
      process.cwd(),
      'user',
      expect.any(String),
    );
    expect(mockRouterSetChannelScope).toHaveBeenCalledWith('first', 'thread');
    expect(mockRouterSetChannelScope).toHaveBeenCalledWith('second', 'single');
    expect(mockRouterSetChannelApprovalMode).toHaveBeenCalledWith(
      'first',
      'yolo',
    );
    expect(mockRouterSetChannelApprovalMode).toHaveBeenCalledWith(
      'second',
      'default',
    );
    expect(mockCreateChannel).toHaveBeenNthCalledWith(
      1,
      'first',
      expect.objectContaining({ cwd: '/tmp/first' }),
      bridge,
      expect.objectContaining({ locale: 'zh', router }),
    );
    expect(mockCreateChannel).toHaveBeenNthCalledWith(
      2,
      'second',
      expect.objectContaining({ cwd: '/tmp/second' }),
      bridge,
      expect.objectContaining({ locale: 'zh', router }),
    );
  });

  it('passes the display language to every channel when starting all', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    mockLoadSettings.mockReturnValue({
      merged: { channels, general: { language: 'auto' } },
    });
    vi.stubEnv('QWEN_CODE_LANG', '');
    vi.stubEnv('LANG', 'zh_CN.UTF-8');
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
    }));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockCreateChannel).toHaveBeenCalledTimes(2);
    for (const call of mockCreateChannel.mock.calls) {
      expect(call[3]).toEqual(
        expect.objectContaining({ displayLanguage: 'zh' }),
      );
    }
  });

  it('passes channel memory callbacks when starting a named channel', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockCreateChannel).toHaveBeenCalledWith(
      'telegram',
      mockParsedChannelConfig,
      expect.any(Object),
      expect.objectContaining({
        channelMemory: {
          readChannelMemory: mockReadChannelMemory,
          getChannelMemoryRevision: mockGetChannelMemoryRevision,
          listChannelMemoryEntries: mockListChannelMemoryEntries,
          addChannelMemoryEntries: mockAddChannelMemoryEntries,
          updateChannelMemoryEntry: mockUpdateChannelMemoryEntry,
          removeChannelMemoryEntries: mockRemoveChannelMemoryEntries,
          clearChannelMemory: mockClearChannelMemory,
        },
        memoryIntentClassifier: expect.objectContaining({
          classifyChannelMemoryIntent: expect.any(Function),
        }),
        channelMemoryRecallObserver: mockRecordChannelMemoryRecallMetrics,
      }),
    );
  });

  it('passes channel memory callbacks when starting all channels', async () => {
    mockLoadSettings.mockReturnValue({
      merged: {
        channels: {
          discord: { type: 'telegram' },
          telegram: { type: 'telegram' },
        },
      },
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockCreateChannel).toHaveBeenCalledTimes(2);
    expect(mockCreateChannel).toHaveBeenNthCalledWith(
      1,
      'discord',
      mockParsedChannelConfig,
      expect.any(Object),
      expect.objectContaining({
        channelMemory: {
          readChannelMemory: mockReadChannelMemory,
          getChannelMemoryRevision: mockGetChannelMemoryRevision,
          listChannelMemoryEntries: mockListChannelMemoryEntries,
          addChannelMemoryEntries: mockAddChannelMemoryEntries,
          updateChannelMemoryEntry: mockUpdateChannelMemoryEntry,
          removeChannelMemoryEntries: mockRemoveChannelMemoryEntries,
          clearChannelMemory: mockClearChannelMemory,
        },
        memoryIntentClassifier: expect.objectContaining({
          classifyChannelMemoryIntent: expect.any(Function),
        }),
        channelMemoryRecallObserver: mockRecordChannelMemoryRecallMetrics,
      }),
    );
    expect(mockCreateChannel).toHaveBeenNthCalledWith(
      2,
      'telegram',
      mockParsedChannelConfig,
      expect.any(Object),
      expect.objectContaining({
        channelMemory: {
          readChannelMemory: mockReadChannelMemory,
          getChannelMemoryRevision: mockGetChannelMemoryRevision,
          listChannelMemoryEntries: mockListChannelMemoryEntries,
          addChannelMemoryEntries: mockAddChannelMemoryEntries,
          updateChannelMemoryEntry: mockUpdateChannelMemoryEntry,
          removeChannelMemoryEntries: mockRemoveChannelMemoryEntries,
          clearChannelMemory: mockClearChannelMemory,
        },
      }),
    );
  });

  it('starts the scheduler with connected channels only', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    const firstChannel = {
      ...mockChannel,
      connect: vi.fn().mockRejectedValue(new Error('first down')),
    };
    const secondChannel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
    };
    mockCreateChannel.mockImplementation((name: string) =>
      name === 'first' ? firstChannel : secondChannel,
    );
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
      model: 'shared-model',
    }));
    mockChannelLoopSchedulerStart.mockImplementationOnce(() => {
      throw new Error('stop after scheduler setup');
    });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      await expect(invokeStartHandler({})).rejects.toThrow(
        'stop after scheduler setup',
      );
    } finally {
      processOnSpy.mockRestore();
    }

    const schedulerOptions = mockChannelLoopScheduler.mock.calls[0]?.[0] as
      | { channels: Map<string, unknown> }
      | undefined;
    expect([...schedulerOptions!.channels.keys()]).toEqual(['second']);
    expect(mockChannelLoopSchedulerStart).toHaveBeenCalledOnce();
  });
  it('restarts all channels on shared bridge crash before restoring sessions', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    const firstChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    const secondChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
      model: 'shared-model',
      sessionScope: 'user',
    }));
    mockCreateChannel
      .mockReturnValueOnce(firstChannel)
      .mockReturnValueOnce(secondChannel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({});
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      const restartedBridge = mockAcpBridge.mock.results[1]!.value;
      expect(mockRouterSetBridge).toHaveBeenCalledWith(restartedBridge);
      expect(firstChannel.setBridge).toHaveBeenCalledWith(restartedBridge);
      expect(secondChannel.setBridge).toHaveBeenCalledWith(restartedBridge);
      expect(
        mockBridgeOn.mock.calls.filter(
          ([eventName]) => eventName === 'toolCall',
        ),
      ).toHaveLength(2);
      expect(
        mockBridgeOn.mock.calls.filter(
          ([eventName]) => eventName === 'sessionDied',
        ),
      ).toHaveLength(2);
      expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(1);
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });
  it('recovers a shared bridge without reconnecting channel adapters', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    const firstChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    const secondChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
      model: 'shared-model',
      sessionScope: 'user',
    }));
    mockCreateChannel
      .mockReturnValueOnce(firstChannel)
      .mockReturnValueOnce(secondChannel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({});
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      expect(firstChannel.connect).toHaveBeenCalledTimes(1);
      expect(secondChannel.connect).toHaveBeenCalledTimes(1);
      expect(firstChannel.disconnect).not.toHaveBeenCalled();
      expect(secondChannel.disconnect).not.toHaveBeenCalled();
      expect(mockChannelLoopSchedulerStop).not.toHaveBeenCalled();
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('clears every channel transient state when the shared bridge disconnects', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    const firstChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    const secondChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
      model: 'shared-model',
      sessionScope: 'user',
    }));
    mockCreateChannel
      .mockReturnValueOnce(firstChannel)
      .mockReturnValueOnce(secondChannel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({});
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      expect(firstChannel.onBridgeDisconnected).toHaveBeenCalledOnce();
      expect(secondChannel.onBridgeDisconnected).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(1);
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
