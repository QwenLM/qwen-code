import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  channelLoopPath,
  daemonChannelLoopPath,
  daemonChannelStateDir,
  daemonObservedContactsPath,
  daemonSessionRoutesPath,
  loadChannelsFromExtensions,
  parseConfiguredChannels,
  registerBackgroundResponseRelay,
  registerPermissionRelay,
  resolveChannelLocale,
  registerSessionCleanup,
  sessionsPath,
} from './runtime.js';
import { installCliServeHost } from '../../serve-host.js';
import { resetServeHost } from '@qwen-code/serve/host.js';

vi.mock('@qwen-code/qwen-code-core/config/storage.js', () => ({
  Storage: { getGlobalQwenDir: () => '/tmp/qwen' },
}));

vi.mock('@qwen-code/qwen-code-core/telemetry/daemon-tracing.js', () => ({
  hashDaemonWorkspace: (workspace: string) =>
    workspace === '/workspace' ? 'workspace-hash' : 'other-hash',
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: () => ({ merged: {} }),
}));

const extensionHarness = vi.hoisted(() => ({
  extensions: [] as unknown[],
  managerError: undefined as Error | undefined,
  managerWorkspaceDir: undefined as string | undefined,
  registered: [] as unknown[],
}));

vi.mock('../extensions/utils.js', () => ({
  getExtensionManager: async (workspaceDir: string) => {
    extensionHarness.managerWorkspaceDir = workspaceDir;
    if (extensionHarness.managerError) throw extensionHarness.managerError;
    return { getLoadedExtensions: () => extensionHarness.extensions };
  },
}));

vi.mock(
  '@qwen-code/serve/support/commands/channel/channel-registry.js',
  () => ({
    getPlugin: async (type: string) =>
      type === 'telegram'
        ? { channelType: 'telegram', requiredConfigFields: ['token'] }
        : undefined,
    supportedTypes: async () => ['telegram'],
    registerPlugin: (plugin: unknown) => {
      extensionHarness.registered.push(plugin);
    },
  }),
);

describe('resolveChannelLocale', () => {
  it.each([
    ['zh', 'zh'],
    ['zh-CN', 'zh'],
    ['zh_CN', 'zh'],
    ['Chinese', 'zh'],
    ['中文', 'zh'],
    [' zh ', 'zh'],
    ['  zh_CN  ', 'zh'],
    ['ZH-CN', 'zh'],
    ['CHINESE', 'zh'],
    ['en', 'en'],
    ['auto', 'en'],
    ['ja', 'en'],
    [undefined, 'en'],
  ] as const)('maps %s to %s', (value, expected) => {
    expect(resolveChannelLocale(value)).toBe(expected);
  });
});

it('isolates daemon route stores by workspace hash', () => {
  expect(daemonSessionRoutesPath('/workspace')).toBe(
    path.join(
      '/tmp/qwen',
      'channels',
      'daemon',
      'workspace-hash',
      'routes.json',
    ),
  );
  expect(daemonSessionRoutesPath('/other')).toBe(
    path.join('/tmp/qwen', 'channels', 'daemon', 'other-hash', 'routes.json'),
  );
  expect(daemonSessionRoutesPath('/workspace')).not.toBe(sessionsPath());
});

it('isolates observed contact stores beside daemon routes', () => {
  expect(daemonObservedContactsPath('/workspace')).toBe(
    path.join(
      '/tmp/qwen',
      'channels',
      'daemon',
      'workspace-hash',
      'observed-contacts.json',
    ),
  );
  expect(daemonObservedContactsPath('/other')).toBe(
    path.join(
      '/tmp/qwen',
      'channels',
      'daemon',
      'other-hash',
      'observed-contacts.json',
    ),
  );
  expect(daemonObservedContactsPath('/workspace')).not.toBe(sessionsPath());
});

it('isolates daemon loop stores by workspace hash', () => {
  expect(daemonChannelLoopPath('/workspace')).toBe(
    path.join('/tmp/qwen', 'channels', 'daemon', 'workspace-hash', 'cron.json'),
  );
  expect(daemonChannelLoopPath('/other')).toBe(
    path.join('/tmp/qwen', 'channels', 'daemon', 'other-hash', 'cron.json'),
  );
  expect(daemonChannelLoopPath('/workspace')).not.toBe(channelLoopPath());
  expect(daemonChannelLoopPath('/workspace')).not.toBe(sessionsPath());
});

it('isolates daemon channel state by workspace and safe instance key', () => {
  const stateDir = daemonChannelStateDir('/workspace', 'team/../bot');

  expect(stateDir.replaceAll(path.sep, '/')).toMatch(
    /^\/tmp\/qwen\/channels\/daemon\/workspace-hash\/instances\/team_\.\._bot-[0-9a-f]{16}$/,
  );
  expect(stateDir.replaceAll(path.sep, '/')).not.toContain('/../');
  expect(daemonChannelStateDir('/workspace', 'team/../bot')).toBe(stateDir);
  expect(daemonChannelStateDir('/workspace', 'team:../bot')).not.toBe(stateDir);
  expect(daemonChannelStateDir('/other', 'team/../bot')).not.toBe(stateDir);
});

describe('parseConfiguredChannels', () => {
  beforeEach(() => {
    delete process.env['TOKEN_LITERAL_VALUE'];
  });

  afterEach(() => {
    delete process.env['TEST_CHANNEL_TOKEN'];
    delete process.env['TOKEN_LITERAL_VALUE'];
  });

  it('throws a clear error when a selected channel is missing config', async () => {
    await expect(
      parseConfiguredChannels({}, ['telegram'], { defaultCwd: '/workspace' }),
    ).rejects.toThrow(
      'Error in channel "telegram": channel is not configured. Add a "telegram" entry under "channels" in settings.json.',
    );
  });

  it('parses configured channels', async () => {
    const parsed = await parseConfiguredChannels(
      {
        telegram: {
          type: 'telegram',
          token: 'secret',
        },
      },
      ['telegram'],
      { defaultCwd: '/workspace' },
    );

    expect(parsed).toEqual([
      expect.objectContaining({
        name: 'telegram',
        config: expect.objectContaining({
          type: 'telegram',
          token: 'secret',
          cwd: path.resolve('/workspace'),
        }),
      }),
    ]);
  });

  it('rejects unresolved credential env vars', async () => {
    await expect(
      parseConfiguredChannels(
        {
          telegram: {
            type: 'telegram',
            token: '$TOKEN_LITERAL_VALUE',
          },
        },
        ['telegram'],
        { defaultCwd: '/workspace' },
      ),
    ).rejects.toThrow(
      'Error in channel "telegram": Environment variable TOKEN_LITERAL_VALUE is not set (referenced as $TOKEN_LITERAL_VALUE). Set the variable or remove the $ prefix to use a literal value.',
    );
  });

  it('resolves channel credentials from environment loaded after settings', async () => {
    process.env['TEST_CHANNEL_TOKEN'] = 'token-from-env';

    const parsed = await parseConfiguredChannels(
      {
        telegram: {
          type: 'telegram',
          token: '$TEST_CHANNEL_TOKEN',
        },
      },
      ['telegram'],
      { defaultCwd: '/workspace' },
    );

    expect(parsed[0]?.config.token).toBe('token-from-env');
  });
});

describe('registerPermissionRelay', () => {
  function createBridge() {
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      availableCommands: [],
      newSession: vi.fn(),
      loadSession: vi.fn(),
      prompt: vi.fn(),
      cancelSession: vi.fn(),
      respondToPermission: vi.fn().mockResolvedValue(true),
    });
  }

  it('cancels permission requests when no route exists', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = createBridge();
    const router = { getTarget: vi.fn() };

    try {
      registerPermissionRelay(bridge, router as never, new Map());
      bridge.emit('permissionRequest', {
        requestId: 'req-1',
        sessionId: 'missing-session',
        request: {
          toolCall: {
            toolCallId: 'tool-1',
            kind: 'shell',
            title: 'Run command',
          },
          options: [],
        },
      });

      await vi.waitFor(() =>
        expect(bridge.respondToPermission).toHaveBeenCalledWith('req-1', {
          outcome: { outcome: 'cancelled' },
        }),
      );
      expect(stderr.mock.calls.join('')).toContain(
        'No route for session missing-session; cancelling permission req-1',
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('does not crash cancelling permission requests without a responder', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = createBridge();
    delete (bridge as { respondToPermission?: unknown }).respondToPermission;
    const router = { getTarget: vi.fn() };

    try {
      registerPermissionRelay(bridge, router as never, new Map());

      expect(() =>
        bridge.emit('permissionRequest', {
          requestId: 'req-1',
          sessionId: 'missing-session',
          request: {
            toolCall: {
              toolCallId: 'tool-1',
              kind: 'shell',
              title: 'Run command',
            },
            options: [],
          },
        }),
      ).not.toThrow();
      expect(stderr.mock.calls.join('')).toContain(
        'No route for session missing-session; cancelling permission req-1',
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('cancels permission requests when channel dispatch fails', async () => {
    const bridge = createBridge();
    const router = {
      getTarget: vi.fn(() => ({ channelName: 'telegram', chatId: 'chat1' })),
    };
    const channel = {
      dispatchPermissionRequest: vi
        .fn()
        .mockRejectedValue(new Error('send failed')),
      dispatchPermissionResolved: vi.fn(),
    };

    registerPermissionRelay(
      bridge,
      router as never,
      new Map([['telegram', channel as never]]),
    );
    bridge.emit('permissionRequest', {
      requestId: 'req-1',
      sessionId: 'session-1',
      request: {
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'shell',
          title: 'Run command',
        },
        options: [],
      },
    });

    await vi.waitFor(() =>
      expect(bridge.respondToPermission).toHaveBeenCalledWith('req-1', {
        outcome: { outcome: 'cancelled' },
      }),
    );
  });

  it('logs before cancelling permission requests with no channel', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = createBridge();
    const router = {
      getTarget: vi.fn(() => ({ channelName: 'telegram', chatId: 'chat1' })),
    };

    try {
      registerPermissionRelay(bridge, router as never, new Map());
      bridge.emit('permissionRequest', {
        requestId: 'req-1',
        sessionId: 'session-1',
        request: {
          toolCall: {
            toolCallId: 'tool-1',
            kind: 'shell',
            title: 'Run command',
          },
          options: [],
        },
      });

      await vi.waitFor(() =>
        expect(bridge.respondToPermission).toHaveBeenCalledWith('req-1', {
          outcome: { outcome: 'cancelled' },
        }),
      );
      expect(stderr.mock.calls.join('')).toContain(
        'No channel "telegram" for session session-1; cancelling permission req-1',
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('broadcasts resolved permission requests to channels', () => {
    const bridge = createBridge();
    const channel = {
      dispatchPermissionResolved: vi.fn(),
    };

    registerPermissionRelay(
      bridge,
      { getTarget: vi.fn() } as never,
      new Map([['telegram', channel as never]]),
    );
    bridge.emit('permissionResolved', {
      requestId: 'req-1',
      outcome: { outcome: 'cancelled' },
    });

    expect(channel.dispatchPermissionResolved).toHaveBeenCalledWith({
      requestId: 'req-1',
      outcome: { outcome: 'cancelled' },
    });
  });
});

describe('registerBackgroundResponseRelay', () => {
  it('routes the final background response without joining the active prompt', async () => {
    const bridge = new EventEmitter();
    const router = {
      getTarget: vi.fn(() => ({
        channelName: 'telegram',
        chatId: 'chat1',
      })),
    };
    const channel = {
      dispatchBackgroundResponse: vi.fn().mockResolvedValue(undefined),
    };

    registerBackgroundResponseRelay(
      bridge as never,
      router as never,
      new Map([['telegram', channel as never]]),
    );
    const context = {
      taskId: 'agent-1',
      status: 'completed',
      kind: 'agent',
      turnComplete: true,
    };
    bridge.emit(
      'backgroundResponse',
      'session-1',
      'Background final answer.',
      context,
    );

    await vi.waitFor(() => {
      expect(channel.dispatchBackgroundResponse).toHaveBeenCalledWith(
        'session-1',
        'Background final answer.',
        context,
      );
    });
  });

  it('logs when no route exists for the background response', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new EventEmitter();
    const router = { getTarget: vi.fn() };

    try {
      registerBackgroundResponseRelay(
        bridge as never,
        router as never,
        new Map(),
      );
      bridge.emit(
        'backgroundResponse',
        'session-1',
        'Background final answer.',
      );

      await vi.waitFor(() => {
        expect(stderr.mock.calls.join('')).toContain(
          'No route for background response from session session-1',
        );
      });
    } finally {
      stderr.mockRestore();
    }
  });

  it('logs when the channel is not found for the background response', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new EventEmitter();
    const router = {
      getTarget: vi.fn(() => ({
        channelName: 'telegram',
        chatId: 'chat1',
      })),
    };

    try {
      registerBackgroundResponseRelay(
        bridge as never,
        router as never,
        new Map(),
      );
      bridge.emit(
        'backgroundResponse',
        'session-1',
        'Background final answer.',
      );

      await vi.waitFor(() => {
        expect(stderr.mock.calls.join('')).toContain(
          'No channel "telegram" for background response from session session-1',
        );
      });
    } finally {
      stderr.mockRestore();
    }
  });

  it('logs when dispatchBackgroundResponse rejects', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new EventEmitter();
    const router = {
      getTarget: vi.fn(() => ({
        channelName: 'telegram',
        chatId: 'chat1',
      })),
    };
    const channel = {
      dispatchBackgroundResponse: vi
        .fn()
        .mockRejectedValue(new Error('network down')),
    };

    try {
      registerBackgroundResponseRelay(
        bridge as never,
        router as never,
        new Map([['telegram', channel as never]]),
      );
      bridge.emit(
        'backgroundResponse',
        'session-1',
        'Background final answer.',
      );

      await vi.waitFor(() => {
        expect(stderr.mock.calls.join('')).toContain(
          'Background response relay failed for session session-1',
        );
      });
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('registerSessionCleanup', () => {
  it('updates routing state when no channel matches the dead session', () => {
    const bridge = new EventEmitter();
    const router = {
      getTarget: vi.fn(),
      handleSessionDied: vi.fn(),
    };

    registerSessionCleanup(bridge as never, router as never, new Map());
    bridge.emit('sessionDied', { sessionId: 'session-1' });

    expect(router.handleSessionDied).toHaveBeenCalledTimes(1);
    expect(router.handleSessionDied).toHaveBeenCalledWith('session-1');
  });
});

describe('loadChannelsFromExtensions', () => {
  let extensionDir: string;
  let stderr: ReturnType<typeof vi.spyOn>;
  let stdout: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    extensionHarness.extensions = [];
    extensionHarness.managerError = undefined;
    extensionHarness.managerWorkspaceDir = undefined;
    extensionHarness.registered = [];
    installCliServeHost();
    extensionDir = mkdtempSync(path.join(tmpdir(), 'qws-ext-channel-'));
    stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true) as ReturnType<typeof vi.spyOn>;
    stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true) as ReturnType<typeof vi.spyOn>;
  });

  afterEach(() => {
    resetServeHost();
    stderr.mockRestore();
    stdout.mockRestore();
    rmSync(extensionDir, { recursive: true, force: true });
  });

  function writePluginEntry(source: string): void {
    writeFileSync(path.join(extensionDir, 'plugin.mjs'), source);
  }

  function declareExtension(entry = 'plugin.mjs'): void {
    extensionHarness.extensions = [
      {
        name: 'demo-extension',
        path: extensionDir,
        isActive: true,
        channels: { 'demo-ext': { entry } },
      },
    ];
  }

  it('registers a channel declared by an active extension', async () => {
    writePluginEntry(
      "export const plugin = { channelType: 'demo-ext', createChannel: () => ({}) };\n",
    );
    declareExtension();

    await expect(loadChannelsFromExtensions()).resolves.toBe(1);

    expect(extensionHarness.registered).toHaveLength(1);
    expect(extensionHarness.registered[0]).toMatchObject({
      channelType: 'demo-ext',
    });
    expect(stdout.mock.calls.join('')).toContain(
      'Loaded channel "demo-ext" from "demo-extension"',
    );
  });

  it('scopes extension discovery to the explicit workspace directory', async () => {
    await expect(loadChannelsFromExtensions('/workspace')).resolves.toBe(0);

    expect(extensionHarness.managerWorkspaceDir).toBe('/workspace');
  });

  it('reports an unresolvable channel entry instead of registering it', async () => {
    declareExtension('missing-entry.mjs');

    await expect(loadChannelsFromExtensions()).resolves.toBe(0);

    expect(extensionHarness.registered).toHaveLength(0);
    expect(stderr.mock.calls.join('')).toContain(
      'Failed to load channel "demo-ext" from "demo-extension"',
    );
  });

  it('skips extensions that are inactive or declare no channels', async () => {
    writePluginEntry(
      "export const plugin = { channelType: 'demo-ext', createChannel: () => ({}) };\n",
    );
    extensionHarness.extensions = [
      {
        name: 'inactive-extension',
        path: extensionDir,
        isActive: false,
        channels: { 'demo-ext': { entry: 'plugin.mjs' } },
      },
      { name: 'channel-less-extension', path: extensionDir, isActive: true },
    ];

    await expect(loadChannelsFromExtensions()).resolves.toBe(0);

    expect(extensionHarness.registered).toHaveLength(0);
  });

  it('reports a failure to reach the extension manager without throwing', async () => {
    extensionHarness.managerError = new Error('extension graph unavailable');

    await expect(loadChannelsFromExtensions()).resolves.toBe(0);

    expect(extensionHarness.registered).toHaveLength(0);
    expect(stderr.mock.calls.join('')).toContain(
      'Failed to load extensions: extension graph unavailable',
    );
  });

  // A broken build must not look like a daemon that legitimately has no
  // extension channels: the module load sits outside the reporting catch.
  it('propagates a failed extension-module load instead of reporting zero channels', async () => {
    vi.resetModules();
    vi.doMock('../extensions/utils.js', () => {
      throw new Error('extension chunk missing from bundle');
    });
    try {
      // The reset gave the runtime a fresh host module, so the host goes in
      // again.
      (await import('../../serve-host.js')).installCliServeHost();
      const fresh = await import('./runtime.js');
      // Vitest wraps what a mock factory throws; the host having no
      // extension support would read differently.
      await expect(fresh.loadChannelsFromExtensions()).rejects.toThrow(
        /error when mocking a module/,
      );
      expect(extensionHarness.registered).toHaveLength(0);
      expect(stderr.mock.calls.join('')).not.toContain(
        'Failed to load extensions',
      );
    } finally {
      vi.doUnmock('../extensions/utils.js');
      vi.resetModules();
    }
  });

  it('fails when the host provides no extensions instead of reporting zero channels', async () => {
    resetServeHost();
    await expect(loadChannelsFromExtensions()).rejects.toThrow(
      'The serve host does not provide extensions.',
    );
    expect(stderr.mock.calls.join('')).not.toContain(
      'Failed to load extensions',
    );
  });
});
