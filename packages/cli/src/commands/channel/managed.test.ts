/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadChannelsConfig: vi.fn(() => ({})),
  loadChannelsFromExtensions: vi.fn(async () => 0),
  parseConfiguredChannels: vi.fn(),
  getPlugin: vi.fn(async (): Promise<unknown> => undefined),
  loadSettings: vi.fn(() => ({
    merged: { proxy: 'http://proxy.internal:8080' },
  })),
  resolveProxyUrl: vi.fn(() => 'http://proxy.internal:8080'),
  createScopedProxyFetch: vi.fn(() => vi.fn()),
  wecomConnect: vi.fn(async () => undefined),
  wecomDisconnect: vi.fn(async () => undefined),
  feishuConnect: vi.fn(async () => undefined),
  feishuDisconnect: vi.fn(async () => undefined),
  createManagedFeishuDeps: vi.fn(() => ({})),
  weixinConnect: vi.fn(async () => undefined),
  weixinDisconnect: vi.fn(async () => undefined),
  createManagedWeixinDeps: vi.fn(() => ({})),
  weixinSettings: vi.fn(() => ({
    token: 'wx-token',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    accountId: 'wx-user-1',
    pollInterval: 2000,
  })),
  qqConnect: vi.fn(async () => undefined),
  qqDisconnect: vi.fn(async () => undefined),
  createManagedQqDeps: vi.fn(() => ({})),
  qqSettings: vi.fn(() => ({
    appId: '102000001',
    appSecret: 'qq-secret-1',
    sandbox: false,
    pollInterval: 2000,
  })),
  managedQqAdapterCtor: vi.fn(),
  dwsConnect: vi.fn(async () => undefined),
  dwsDisconnect: vi.fn(async () => undefined),
  createManagedDwsDeps: vi.fn(() => ({})),
  telegramConnect: vi.fn(async () => undefined),
  telegramDisconnect: vi.fn(async () => undefined),
  createManagedTelegramDeps: vi.fn(() => ({})),
  telegramSettings: vi.fn(() => ({
    token: '123456:secret_token',
    pollInterval: 2000,
  })),
  managedTelegramAdapterCtor: vi.fn(),
}));

vi.mock('@qwen-code/serve/support/commands/channel/runtime.js', () => ({
  loadChannelsConfig: mocks.loadChannelsConfig,
  loadChannelsFromExtensions: mocks.loadChannelsFromExtensions,
  parseConfiguredChannels: mocks.parseConfiguredChannels,
}));
vi.mock(
  '@qwen-code/serve/support/commands/channel/channel-registry.js',
  () => ({
    getPlugin: mocks.getPlugin,
  }),
);
vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: mocks.loadSettings,
}));
vi.mock('./proxy.js', () => ({
  resolveProxyUrl: mocks.resolveProxyUrl,
  createScopedProxyFetch: mocks.createScopedProxyFetch,
}));
vi.mock('./managed-channel-client.js', () => ({
  HttpManagedChannelControlPlane: vi.fn(),
}));
vi.mock('@qwen-code/channel-wecom', () => ({
  ManagedWecomAdapter: vi.fn().mockImplementation(() => ({
    connect: mocks.wecomConnect,
    disconnect: mocks.wecomDisconnect,
    generation: 1,
  })),
  createManagedWecomDeps: vi.fn(() => ({})),
}));
vi.mock('@qwen-code/channel-feishu', () => ({
  ManagedFeishuAdapter: vi.fn().mockImplementation(() => ({
    connect: mocks.feishuConnect,
    disconnect: mocks.feishuDisconnect,
    generation: 1,
  })),
  createManagedFeishuDeps: mocks.createManagedFeishuDeps,
  feishuSettings: vi.fn(() => ({
    clientId: 'cli_a',
    clientSecret: 'sec_a',
    pollInterval: 2000,
  })),
}));
vi.mock('@qwen-code/channel-weixin', () => ({
  ManagedWeixinAdapter: vi.fn().mockImplementation(() => ({
    connect: mocks.weixinConnect,
    disconnect: mocks.weixinDisconnect,
    generation: 1,
  })),
  createManagedWeixinDeps: mocks.createManagedWeixinDeps,
  weixinSettings: mocks.weixinSettings,
}));
vi.mock('@qwen-code/channel-qqbot', () => ({
  ManagedQqAdapter: mocks.managedQqAdapterCtor.mockImplementation(() => ({
    connect: mocks.qqConnect,
    disconnect: mocks.qqDisconnect,
    generation: 1,
  })),
  createManagedQqDeps: mocks.createManagedQqDeps,
  qqSettings: mocks.qqSettings,
}));
vi.mock('@qwen-code/channel-dws', () => ({
  ManagedDwsAdapter: vi.fn().mockImplementation(() => ({
    connect: mocks.dwsConnect,
    disconnect: mocks.dwsDisconnect,
    generation: 1,
  })),
  createManagedDwsDeps: mocks.createManagedDwsDeps,
  dwsSettings: vi.fn(() => ({
    profile: 'corp-a',
    executable: 'dws',
    pollInterval: 2000,
  })),
}));
vi.mock('@qwen-code/channel-telegram', () => ({
  ManagedTelegramAdapter: mocks.managedTelegramAdapterCtor.mockImplementation(
    () => ({
      connect: mocks.telegramConnect,
      disconnect: mocks.telegramDisconnect,
      generation: 1,
    }),
  ),
  createManagedTelegramDeps: mocks.createManagedTelegramDeps,
  telegramSettings: mocks.telegramSettings,
}));

import { managedChannelCommand } from './managed.js';

const handler = managedChannelCommand.handler as unknown as (
  argv: Record<string, unknown>,
) => Promise<void>;

function argv(name: string): Record<string, unknown> {
  return {
    _: ['managed'],
    name,
    'control-plane': 'http://127.0.0.1:4181',
    tenant: 'tenant-1',
    actor: 'owner',
    workspace: 'ws-1',
    'cwd-relative': '.',
    cwd: '/workspace',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('unified `qwen channel managed <name>` dispatcher', () => {
  it('dispatches to the matching managed adapter by configured channel type', async () => {
    mocks.parseConfiguredChannels.mockResolvedValueOnce([
      { name: 'corp-bot', config: { type: 'wecom', cwd: '/workspace' } },
    ]);
    const running = handler(argv('corp-bot'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(mocks.wecomConnect).toHaveBeenCalledTimes(1);
    expect(mocks.wecomDisconnect).toHaveBeenCalledTimes(1);
  });

  it('dispatches feishu channels with resolved proxy and credentials through the unified entry', async () => {
    mocks.parseConfiguredChannels.mockResolvedValueOnce([
      {
        name: 'lark',
        config: {
          type: 'feishu',
          clientId: 'cli_a',
          clientSecret: 'sec_a',
          cwd: '/workspace',
        },
      },
    ]);
    const running = handler(argv('lark'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(mocks.loadSettings).toHaveBeenCalledWith('/workspace');
    expect(mocks.resolveProxyUrl).toHaveBeenCalledWith(
      undefined,
      'http://proxy.internal:8080',
    );
    expect(mocks.createManagedFeishuDeps).toHaveBeenCalledWith(
      'http://proxy.internal:8080',
      { clientId: 'cli_a', clientSecret: 'sec_a' },
    );
    expect(mocks.feishuConnect).toHaveBeenCalledTimes(1);
    expect(mocks.feishuDisconnect).toHaveBeenCalledTimes(1);
  });

  it('dispatches weixin channels with resolved credentials and proxy through the unified entry', async () => {
    mocks.parseConfiguredChannels.mockResolvedValueOnce([
      {
        name: 'wx-main',
        config: {
          type: 'weixin',
          cwd: '/workspace',
        },
      },
    ]);
    const running = handler(argv('wx-main'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(mocks.loadSettings).toHaveBeenCalledWith('/workspace');
    expect(mocks.resolveProxyUrl).toHaveBeenCalledWith(
      undefined,
      'http://proxy.internal:8080',
    );
    expect(mocks.weixinSettings).toHaveBeenCalledWith({
      type: 'weixin',
      cwd: '/workspace',
    });
    expect(mocks.createManagedWeixinDeps).toHaveBeenCalledWith({
      baseUrl: 'https://ilinkai.weixin.qq.com',
      token: 'wx-token',
      fetchImpl: expect.any(Function),
    });
    expect(mocks.weixinConnect).toHaveBeenCalledTimes(1);
    expect(mocks.weixinDisconnect).toHaveBeenCalledTimes(1);
  });

  it('dispatches qq channels with pre-resolved settings passed once to deps and adapter', async () => {
    mocks.parseConfiguredChannels.mockResolvedValueOnce([
      {
        name: 'qq-main',
        config: {
          type: 'qq',
          appID: '102000001',
          appSecret: 'qq-secret-1',
          cwd: '/workspace',
        },
      },
    ]);
    const running = handler(argv('qq-main'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(mocks.qqSettings).toHaveBeenCalledTimes(1);
    expect(mocks.qqSettings).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'qq', appID: '102000001' }),
      'qq-main',
    );
    const resolved = mocks.qqSettings.mock.results[0]?.value;
    expect(mocks.createManagedQqDeps).toHaveBeenCalledWith({
      settings: resolved,
    });
    expect(mocks.managedQqAdapterCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'qq-main',
        cwd: '/workspace',
        settings: resolved,
      }),
    );
    expect(mocks.qqConnect).toHaveBeenCalledTimes(1);
    expect(mocks.qqDisconnect).toHaveBeenCalledTimes(1);
  });

  it('dispatches telegram channels with resolved proxy and token through the unified entry', async () => {
    const channelConfig = {
      type: 'telegram',
      token: '123456:secret_token',
      cwd: '/channel-state-cwd',
    };
    mocks.parseConfiguredChannels.mockResolvedValueOnce([
      {
        name: 'tg',
        config: channelConfig,
      },
    ]);
    const running = handler(argv('tg'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(mocks.loadSettings).toHaveBeenCalledWith('/workspace');
    expect(mocks.resolveProxyUrl).toHaveBeenCalledWith(
      undefined,
      'http://proxy.internal:8080',
    );
    expect(mocks.telegramSettings).toHaveBeenCalledTimes(1);
    expect(mocks.telegramSettings).toHaveBeenCalledWith(channelConfig);
    expect(mocks.createManagedTelegramDeps).toHaveBeenCalledWith({
      token: '123456:secret_token',
      proxyUrl: 'http://proxy.internal:8080',
    });
    expect(mocks.managedTelegramAdapterCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'tg',
        cwd: '/channel-state-cwd',
        config: channelConfig,
        controlPlane: expect.anything(),
        deps: expect.anything(),
      }),
    );
    expect(mocks.telegramConnect).toHaveBeenCalledTimes(1);
    expect(mocks.telegramDisconnect).toHaveBeenCalledTimes(1);
  });

  it('dispatches dws channels with resolved executable and profile through the unified entry', async () => {
    mocks.parseConfiguredChannels.mockResolvedValueOnce([
      {
        name: 'workspace-dws',
        config: {
          type: 'dws',
          profile: 'corp-a',
          cwd: '/workspace',
        },
      },
    ]);
    const running = handler(argv('workspace-dws'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(mocks.createManagedDwsDeps).toHaveBeenCalledWith({
      executable: 'dws',
      profile: 'corp-a',
    });
    expect(mocks.dwsConnect).toHaveBeenCalledTimes(1);
    expect(mocks.dwsDisconnect).toHaveBeenCalledTimes(1);
  });

  it('rejects channel types that are not enabled on the managed path', async () => {
    mocks.parseConfiguredChannels.mockResolvedValueOnce([
      { name: 'gitlab-main', config: { type: 'gitlab', cwd: '/workspace' } },
    ]);
    await expect(handler(argv('gitlab-main'))).rejects.toThrow(
      /not enabled on the managed path.*email, dingtalk, github, wecom, feishu, weixin, qq, dws, telegram/,
    );
  });

  it('dispatches extension plugin channels through createManagedAdapter', async () => {
    const extensionConnect = vi.fn(async () => undefined);
    const extensionDisconnect = vi.fn(async () => undefined);
    const createManagedAdapter = vi.fn(async () => ({
      connect: extensionConnect,
      disconnect: extensionDisconnect,
      generation: 1,
    }));
    mocks.getPlugin.mockResolvedValueOnce({
      channelType: 'demo-ext',
      displayName: 'Demo Extension',
      createManagedAdapter,
    });
    const parsed = {
      name: 'ext-bot',
      config: {
        type: 'demo-ext',
        cwd: '/workspace',
        repos: ['team/repo'],
      },
      rawConfig: { type: 'demo-ext', repos: ['team/repo'] },
    };
    mocks.parseConfiguredChannels.mockResolvedValueOnce([parsed]);

    const running = handler(argv('ext-bot'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;

    expect(mocks.loadChannelsFromExtensions).toHaveBeenCalledWith('/workspace');
    expect(mocks.getPlugin).toHaveBeenCalledWith('demo-ext');
    expect(mocks.loadSettings).toHaveBeenCalledWith('/workspace');
    expect(mocks.resolveProxyUrl).toHaveBeenCalledWith(
      undefined,
      'http://proxy.internal:8080',
    );
    expect(createManagedAdapter).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'ext-bot',
        cwd: '/workspace',
        config: parsed.config,
        rawConfig: parsed.rawConfig,
        proxy: 'http://proxy.internal:8080',
        controlPlane: expect.anything(),
      }),
    );
    expect(extensionConnect).toHaveBeenCalledTimes(1);
    expect(extensionDisconnect).toHaveBeenCalledTimes(1);
  });

  it('rejects extension plugins that do not provide a managed adapter', async () => {
    mocks.getPlugin.mockResolvedValueOnce({
      channelType: 'demo-ext',
      displayName: 'Demo Extension',
    });
    mocks.parseConfiguredChannels.mockResolvedValueOnce([
      { name: 'ext-bot', config: { type: 'demo-ext', cwd: '/workspace' } },
    ]);
    await expect(handler(argv('ext-bot'))).rejects.toThrow(
      /not enabled on the managed path/,
    );
  });
});
