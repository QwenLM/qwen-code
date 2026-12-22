/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatManagedChannelReadyLine } from '@qwen-code/serve/support/commands/channel/managed-channel-ready.js';

const mocks = vi.hoisted(() => ({
  loadChannelsConfig: vi.fn<() => Record<string, unknown>>(() => ({})),
  loadChannelsFromExtensions: vi.fn(async () => 0),
  parseConfiguredChannels: vi.fn(),
  getPlugin: vi.fn<(type: string) => Promise<unknown>>(async () => undefined),
  isBuiltinChannelType: vi.fn<(type: string) => Promise<boolean>>(
    async () => false,
  ),
  signedManagedHeaders: vi.fn(() => ({ 'X-Managed-Signature': 'sig' })),
  stderr: vi.fn(),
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
    isBuiltinChannelType: mocks.isBuiltinChannelType,
  }),
);
vi.mock('./managed-local-web.js', () => ({
  signedManagedHeaders: mocks.signedManagedHeaders,
}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: mocks.stderr,
}));

import {
  bindManagedLocalChannelWorkspaces,
  buildManagedChannelChildArgs,
  buildManagedChannelChildEnv,
  channelChildLogName,
  managedChannelIdForName,
  parseManagedLocalWorkspaceSummary,
  resolveManagedLocalChannels,
  startManagedLocalChannelChildren,
} from './managed-local-channels.js';
import {
  openManagedLocalState,
  validateManagedLocalState,
} from './managed-local-state.js';

function fakeChild(pid = 9001): ChildProcess {
  const emitter = new EventEmitter() as ChildProcess;
  Object.defineProperty(emitter, 'pid', { value: pid });
  return emitter;
}

const tempDirs: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('managed-local state internalPort persistence', () => {
  it('allocates and persists internalPort on demand without breaking legacy state.json files', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-intport-'));
    tempDirs.push(root);
    const dir = path.join(root, 'data');

    const initial = await openManagedLocalState(dir);
    expect(initial.state.internalPort).toBeUndefined();
    await initial.release();

    const upgraded = await openManagedLocalState(dir, {
      requireInternalPort: true,
    });
    const persistedPort = upgraded.state.internalPort;
    expect(persistedPort).toBeTypeOf('number');
    expect(
      new Set([
        upgraded.state.javaPort,
        upgraded.state.harnessPort,
        persistedPort,
      ]).size,
    ).toBe(3);
    await upgraded.release();

    const reopened = await openManagedLocalState(dir, {
      requireInternalPort: true,
    });
    expect(reopened.state.internalPort).toBe(persistedPort);
    const onDisk = JSON.parse(
      readFileSync(path.join(dir, 'state.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(onDisk['internalPort']).toBe(persistedPort);
    await reopened.release();

    expect(() =>
      validateManagedLocalState({
        ...reopened.state,
        internalPort: reopened.state.javaPort,
      }),
    ).toThrow(/Invalid local state/u);
    expect(() =>
      validateManagedLocalState({
        ...reopened.state,
        internalPort: 0,
      }),
    ).toThrow(/Invalid local state/u);
  });
});

describe('resolveManagedLocalChannels', () => {
  it('resolves enabled built-in and extension managed channels and tracks explicit cwd', async () => {
    mocks.loadChannelsConfig.mockReturnValue({
      lark: { type: 'feishu', cwd: '/repo/a' },
      aoneBot: { type: 'aone' },
    });
    mocks.parseConfiguredChannels.mockResolvedValue([
      {
        name: 'lark',
        config: { type: 'feishu', cwd: '/repo/a' },
        rawConfig: { type: 'feishu', cwd: '/repo/a' },
      },
      {
        name: 'aoneBot',
        config: { type: 'aone', cwd: '/workspace' },
        rawConfig: { type: 'aone' },
      },
    ]);
    mocks.isBuiltinChannelType.mockImplementation(
      async (type: string) => type === 'feishu',
    );
    mocks.getPlugin.mockImplementation(async (type: string) =>
      type === 'aone'
        ? { channelType: 'aone', createManagedAdapter: vi.fn() }
        : { channelType: type },
    );

    const resolved = await resolveManagedLocalChannels(
      { mode: 'all' },
      '/workspace',
    );
    expect(mocks.loadChannelsFromExtensions).toHaveBeenCalledWith('/workspace');
    expect(resolved).toEqual([
      { name: 'lark', type: 'feishu', cwd: '/repo/a', explicitCwd: true },
      { name: 'aoneBot', type: 'aone', cwd: '/workspace', explicitCwd: false },
    ]);
  });

  it('fails closed on empty config, missing channel, outbound-only channel, and extension without createManagedAdapter', async () => {
    mocks.loadChannelsConfig.mockReturnValue({});
    await expect(
      resolveManagedLocalChannels({ mode: 'all' }, '/workspace'),
    ).rejects.toThrow(/No channels configured/u);

    await expect(
      resolveManagedLocalChannels(
        { mode: 'names', names: ['toString'] },
        '/workspace',
      ),
    ).rejects.toThrow(/is not configured/u);

    mocks.loadChannelsConfig.mockReturnValue({
      hook: { type: 'generic-webhook' },
    });
    mocks.parseConfiguredChannels.mockResolvedValue([
      {
        name: 'hook',
        config: { type: 'generic-webhook', cwd: '/workspace' },
        rawConfig: { type: 'generic-webhook' },
      },
    ]);
    mocks.isBuiltinChannelType.mockResolvedValue(true);
    mocks.getPlugin.mockResolvedValue({ channelType: 'generic-webhook' });
    await expect(
      resolveManagedLocalChannels(
        { mode: 'names', names: ['hook'] },
        '/workspace',
      ),
    ).rejects.toThrow(/not enabled on the managed path/u);

    mocks.loadChannelsConfig.mockReturnValue({
      aoneBroken: { type: 'aone' },
    });
    mocks.parseConfiguredChannels.mockResolvedValue([
      {
        name: 'aoneBroken',
        config: { type: 'aone', cwd: '/workspace' },
        rawConfig: { type: 'aone' },
      },
    ]);
    mocks.isBuiltinChannelType.mockResolvedValue(false);
    mocks.getPlugin.mockResolvedValue({ channelType: 'aone' });
    await expect(
      resolveManagedLocalChannels(
        { mode: 'names', names: ['aoneBroken'] },
        '/workspace',
      ),
    ).rejects.toThrow(/not enabled on the managed path/u);
  });
});

describe('bindManagedLocalChannelWorkspaces', () => {
  const defaultWorkspace = { workspaceId: 'ws-default', cwdRelative: '.' };

  it('uses default workspace in --managed-only when channel cwd is implicit and imports explicit cwds once per canonical path', async () => {
    const calls: Array<{ body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls.push({
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({ workspaceId: 'ws-repo-a', defaultCwdRelative: 'sub' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const bindings = await bindManagedLocalChannelWorkspaces({
      javaUrl: 'http://127.0.0.1:41001',
      signingKey: 'a'.repeat(64),
      tenantId: 'tenant-1',
      actorId: 'local-user',
      defaultWorkspace,
      managedOnly: true,
      explicitServeWorkspace: false,
      channels: [
        {
          name: 'implicit',
          type: 'feishu',
          cwd: '/home/u',
          explicitCwd: false,
        },
        {
          name: 'bot1',
          type: 'feishu',
          cwd: '/link/repo-a',
          explicitCwd: true,
        },
        { name: 'bot2', type: 'qq', cwd: '/real/repo-a', explicitCwd: true },
      ],
      realpathImpl: async () => '/real/repo-a',
      fetchImpl,
    });

    expect(bindings.get('implicit')).toEqual(defaultWorkspace);
    expect(bindings.get('bot1')).toEqual({
      workspaceId: 'ws-repo-a',
      cwdRelative: 'sub',
    });
    expect(bindings.get('bot2')).toEqual({
      workspaceId: 'ws-repo-a',
      cwdRelative: 'sub',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body['localPath']).toBe('/real/repo-a');
  });

  it('fails closed when an explicit channel cwd is rejected, but falls back on invalid_local_directory for an implicit launch directory', async () => {
    const invalidDirFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ code: 'invalid_local_directory', message: 'bad' }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );

    await expect(
      bindManagedLocalChannelWorkspaces({
        javaUrl: 'http://127.0.0.1:41001',
        signingKey: 'a'.repeat(64),
        tenantId: 'tenant-1',
        actorId: 'local-user',
        defaultWorkspace,
        managedOnly: false,
        explicitServeWorkspace: false,
        channels: [
          { name: 'explicit', type: 'feishu', cwd: '/bad', explicitCwd: true },
        ],
        realpathImpl: async (p) => p,
        fetchImpl: invalidDirFetch,
      }),
    ).rejects.toThrow(/workspace admission for "\/bad" failed/u);

    const fallback = await bindManagedLocalChannelWorkspaces({
      javaUrl: 'http://127.0.0.1:41001',
      signingKey: 'a'.repeat(64),
      tenantId: 'tenant-1',
      actorId: 'local-user',
      defaultWorkspace,
      managedOnly: false,
      explicitServeWorkspace: false,
      channels: [
        {
          name: 'implicit',
          type: 'feishu',
          cwd: '/home/u',
          explicitCwd: false,
        },
      ],
      realpathImpl: async (p) => p,
      fetchImpl: invalidDirFetch,
    });
    expect(fallback.get('implicit')).toEqual(defaultWorkspace);
    expect(mocks.stderr).toHaveBeenCalledWith(
      expect.stringContaining('outside Managed local-import roots'),
    );
  });

  it('does not let an implicit invalid_local_directory fallback leak to an explicit cwd for the same directory in either order', async () => {
    const invalidDirFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ code: 'invalid_local_directory', message: 'bad' }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    );
    const base = {
      javaUrl: 'http://127.0.0.1:41001',
      signingKey: 'a'.repeat(64),
      tenantId: 'tenant-1',
      actorId: 'local-user',
      defaultWorkspace,
      managedOnly: false,
      explicitServeWorkspace: false,
      realpathImpl: async () => '/real/repo',
    };
    const implicit = {
      name: 'implicit',
      type: 'feishu',
      cwd: '/home/u',
      explicitCwd: false,
    };
    const explicit = {
      name: 'explicit',
      type: 'feishu',
      cwd: '.',
      explicitCwd: true,
    };

    await expect(
      bindManagedLocalChannelWorkspaces({
        ...base,
        fetchImpl: invalidDirFetch,
        channels: [implicit, explicit],
      }),
    ).rejects.toThrow(/workspace admission for "\/real\/repo" failed/u);
    expect(invalidDirFetch).toHaveBeenCalledTimes(2);

    invalidDirFetch.mockClear();
    await expect(
      bindManagedLocalChannelWorkspaces({
        ...base,
        fetchImpl: invalidDirFetch,
        channels: [explicit, implicit],
      }),
    ).rejects.toThrow(/workspace admission for "\/real\/repo" failed/u);
    expect(invalidDirFetch).toHaveBeenCalledTimes(1);
  });

  it('validates workspace summary shape', () => {
    expect(parseManagedLocalWorkspaceSummary({ workspaceId: 'ws-1' })).toEqual({
      workspaceId: 'ws-1',
      cwdRelative: '.',
    });
    expect(() => parseManagedLocalWorkspaceSummary({})).toThrow(/workspaceId/u);
  });

  it('strips C1 controls, bidi overrides, and zero-width characters from workspace displayName', async () => {
    let sentBody = '';
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      sentBody = Buffer.from(init?.body as Uint8Array).toString('utf8');
      return new Response(JSON.stringify({ workspaceId: 'ws-clean' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    await bindManagedLocalChannelWorkspaces({
      javaUrl: 'http://127.0.0.1:41001',
      signingKey: 'a'.repeat(64),
      tenantId: 'tenant-1',
      actorId: 'local-user',
      defaultWorkspace,
      managedOnly: false,
      explicitServeWorkspace: true,
      fetchImpl,
      realpathImpl: async () =>
        '/repos/safe\u009b-\u202e-spoof\u2067\u200b\ufeff',
      channels: [
        { name: 'c1', type: 'feishu', cwd: '/repos/x', explicitCwd: true },
      ],
    });
    const payload = JSON.parse(sentBody) as { displayName: string };
    expect(payload.displayName).toBe('safe--spoof');
  });

  it('accepts valid admission responses up to 16 KiB, rejects oversized bodies, and refuses substring fallback on 400 errors', async () => {
    const base = {
      javaUrl: 'http://127.0.0.1:41001',
      signingKey: 'a'.repeat(64),
      tenantId: 'tenant-1',
      actorId: 'local-user',
      defaultWorkspace,
      managedOnly: false,
      explicitServeWorkspace: false,
      realpathImpl: async () => '/real/repo',
    };

    const bigValidBody = JSON.stringify({
      workspaceId: 'ws-large',
      defaultCwdRelative: '.',
      note: 'x'.repeat(3_000),
    });
    const okBindings = await bindManagedLocalChannelWorkspaces({
      ...base,
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(bigValidBody, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
      channels: [
        { name: 'c-ok', type: 'feishu', cwd: '/real/repo', explicitCwd: false },
      ],
    });
    expect(okBindings.get('c-ok')).toEqual({
      workspaceId: 'ws-large',
      cwdRelative: '.',
    });

    await expect(
      bindManagedLocalChannelWorkspaces({
        ...base,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({
                workspaceId: 'ws-huge',
                pad: 'x'.repeat(20_000),
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        ),
        channels: [
          {
            name: 'c-huge',
            type: 'feishu',
            cwd: '/real/repo',
            explicitCwd: false,
          },
        ],
      }),
    ).rejects.toThrow(/exceeded 16384 bytes/u);

    await expect(
      bindManagedLocalChannelWorkspaces({
        ...base,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response('not json mentioning invalid_local_directory', {
              status: 400,
            }),
        ),
        channels: [
          {
            name: 'c-400',
            type: 'feishu',
            cwd: '/real/repo',
            explicitCwd: false,
          },
        ],
      }),
    ).rejects.toThrow(/workspace admission for "\/real\/repo" failed \(400\)/u);

    // Valid JSON whose prose merely mentions the code must not be treated as a
    // structured invalid_local_directory error (strict-JSON branch, S1).
    await expect(
      bindManagedLocalChannelWorkspaces({
        ...base,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({
                message: 'saw invalid_local_directory elsewhere',
              }),
              { status: 400, headers: { 'content-type': 'application/json' } },
            ),
        ),
        channels: [
          {
            name: 'c-prose',
            type: 'feishu',
            cwd: '/real/repo',
            explicitCwd: false,
          },
        ],
      }),
    ).rejects.toThrow(/workspace admission for "\/real\/repo" failed \(400\)/u);

    await expect(
      bindManagedLocalChannelWorkspaces({
        ...base,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({
                code: 'invalid_local_directory',
                message: 'p'.repeat(20_000),
              }),
              { status: 400, headers: { 'content-type': 'application/json' } },
            ),
        ),
        channels: [
          {
            name: 'c-trunc',
            type: 'feishu',
            cwd: '/real/repo',
            explicitCwd: false,
          },
        ],
      }),
    ).rejects.toThrow(/workspace admission for "\/real\/repo" failed \(400\)/u);
  });
});

describe('channel child args, env scrubbing, and supervision', () => {
  it('builds unified CLI args and scrubs control-plane/db secrets while preserving QWEN_HOME', () => {
    const args = buildManagedChannelChildArgs(
      { name: 'lark' },
      { workspaceId: 'ws-1', cwdRelative: '.' },
      {
        cliEntry: '/pkg/cli.js',
        internalUrl: 'http://127.0.0.1:42001',
        tenantId: 'tenant-1',
        actorId: 'local-user',
        configCwd: '/repo',
      },
    );
    expect(args).toEqual([
      '/pkg/cli.js',
      'channel',
      'managed',
      'lark',
      '--channel-id',
      'lark',
      '--control-plane',
      'http://127.0.0.1:42001',
      '--tenant',
      'tenant-1',
      '--actor',
      'local-user',
      '--workspace',
      'ws-1',
      '--cwd-relative',
      '.',
      '--cwd',
      '/repo',
    ]);

    const env = buildManagedChannelChildEnv(
      {
        QWEN_HOME: '/Users/alice/.qwen',
        HTTPS_PROXY: 'http://proxy:8080',
        QWEN_SERVER_TOKEN: 'secret-pub',
        QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY: 'secret-sign',
        QWEN_MANAGED_LOCAL_DB_PASSWORD: 'secret-db',
        QWEN_MANAGED_RUNTIME_BROKER_TOKEN: 'secret-broker',
        QWEN_MANAGED_RUNTIME_BROKER_URL: 'http://127.0.0.1:41003',
        QWEN_MANAGED_HARNESS_WORK_URL: 'http://127.0.0.1:41003',
        'qwen-managed-runtime-broker-token': 'secret-broker-hyphen',
        'spring-datasource-password': 'secret-spring-hyphen',
        'qwen.managed.runtime.broker.token': 'secret-broker-dotted',
        'spring.datasource.password': 'secret-spring-dotted',
        SPRING_DATASOURCE_PASSWORD: 'secret-spring',
        CUSTOM_DB_SECRET: 'secret-custom',
      },
      {
        engine: 'mysql',
        url: 'jdbc:mysql://127.0.0.1:3306/qwen',
        username: 'qwen',
        password: 'secret-custom',
        displayTarget: '127.0.0.1:3306/qwen',
        passwordEnvName: 'CUSTOM_DB_SECRET',
        passwordSourceConfigured: true,
      },
    );
    expect(env['QWEN_HOME']).toBe('/Users/alice/.qwen');
    expect(env['HTTPS_PROXY']).toBe('http://proxy:8080');
    expect(env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(env['QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY']).toBeUndefined();
    expect(env['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();
    expect(env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN']).toBeUndefined();
    expect(env['QWEN_MANAGED_RUNTIME_BROKER_URL']).toBeUndefined();
    expect(env['QWEN_MANAGED_HARNESS_WORK_URL']).toBeUndefined();
    expect(env['qwen-managed-runtime-broker-token']).toBeUndefined();
    expect(env['spring-datasource-password']).toBeUndefined();
    expect(env['qwen.managed.runtime.broker.token']).toBeUndefined();
    expect(env['spring.datasource.password']).toBeUndefined();
    expect(env['SPRING_DATASOURCE_PASSWORD']).toBeUndefined();
    expect(env['CUSTOM_DB_SECRET']).toBeUndefined();
  });

  it('derives stable valid channel ids for names outside the managed channel id rules', () => {
    expect(managedChannelIdForName('lark-bot')).toBe('lark-bot');

    const unicode = managedChannelIdForName('研发群');
    expect(unicode).toMatch(/^[A-Za-z0-9._:@+-]{1,128}$/u);
    expect(managedChannelIdForName('研发群')).toBe(unicode);
    expect(managedChannelIdForName('研发群 2')).not.toBe(unicode);

    const spaced = managedChannelIdForName('My Bot');
    expect(spaced).toMatch(/^[A-Za-z0-9._:@+-]{1,128}$/u);
    expect(spaced.startsWith('My-Bot-')).toBe(true);
    expect(managedChannelIdForName('长'.repeat(200))).toMatch(
      /^[A-Za-z0-9._:@+-]{1,128}$/u,
    );

    const args = buildManagedChannelChildArgs(
      { name: '研发群' },
      { workspaceId: 'ws-1', cwdRelative: '.' },
      {
        cliEntry: '/pkg/cli.js',
        internalUrl: 'http://127.0.0.1:42001',
        tenantId: 'tenant-1',
        actorId: 'local-user',
        configCwd: '/repo',
      },
    );
    expect(args[3]).toBe('研发群');
    expect(args[args.indexOf('--channel-id') + 1]).toBe(unicode);
  });

  it('waits for readiness, restarts post-ready crashes, and stops all children cleanly on stopAll', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-chan-sup-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });

    const spawned: ChildProcess[] = [];
    const stopped: ChildProcess[] = [];
    const abort = new AbortController();

    const handle = await startManagedLocalChannelChildren({
      channels: [
        { name: 'lark', type: 'feishu', cwd: '/repo', explicitCwd: true },
      ],
      bindings: new Map([['lark', { workspaceId: 'ws-1', cwdRelative: '.' }]]),
      cliEntry: '/pkg/cli.js',
      internalUrl: 'http://127.0.0.1:42001',
      tenantId: 'tenant-1',
      actorId: 'local-user',
      configCwd: '/repo',
      baseEnv: { QWEN_HOME: '/home/.qwen' },
      database: { engine: 'h2' },
      logsDirectory,
      shutdownSignal: abort.signal,
      restartBackoffMs: [10, 10, 10],
      spawnLoggedChild: (name) => {
        const logPath = path.join(logsDirectory, `${name}.log`);
        const child = fakeChild(9000 + spawned.length);
        spawned.push(child);
        const generation = spawned.length;
        setTimeout(() => {
          appendFileSync(
            logPath,
            `${formatManagedChannelReadyLine('Feishu', 'lark', generation)}\n`,
          );
        }, 15);
        return { child, logPath };
      },
      stopChild: async (child) => {
        stopped.push(child);
      },
    });

    expect(handle.names).toEqual(['lark']);
    expect(spawned).toHaveLength(1);

    // Post-ready crash triggers a bounded restart.
    spawned[0]!.emit('exit', 1, null);
    await vi.waitFor(() => expect(spawned).toHaveLength(2));

    await handle.stopAll();
    expect(stopped).toEqual([spawned[1]]);
  });

  it('cleans up already-started channels when a subsequent channel fails during startup', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-chan-fail-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });

    const spawned: ChildProcess[] = [];
    const stopped: ChildProcess[] = [];
    const firstLogName = channelChildLogName('first');

    await expect(
      startManagedLocalChannelChildren({
        channels: [
          { name: 'first', type: 'feishu', cwd: '/repo', explicitCwd: true },
          { name: 'second', type: 'qq', cwd: '/repo', explicitCwd: true },
        ],
        bindings: new Map([
          ['first', { workspaceId: 'ws-1', cwdRelative: '.' }],
          ['second', { workspaceId: 'ws-1', cwdRelative: '.' }],
        ]),
        cliEntry: '/pkg/cli.js',
        internalUrl: 'http://127.0.0.1:42001',
        tenantId: 'tenant-1',
        actorId: 'local-user',
        configCwd: '/repo',
        baseEnv: {},
        database: { engine: 'h2' },
        logsDirectory,
        shutdownSignal: new AbortController().signal,
        spawnLoggedChild: (name) => {
          const logPath = path.join(logsDirectory, `${name}.log`);
          const child = fakeChild(9100 + spawned.length);
          spawned.push(child);
          if (name === firstLogName) {
            writeFileSync(
              logPath,
              `${formatManagedChannelReadyLine('Feishu', 'first', 1)}\n`,
            );
          } else {
            writeFileSync(logPath, 'Invalid QQ credentials\n');
            setTimeout(() => child.emit('exit', 1, null), 10);
          }
          return { child, logPath };
        },
        stopChild: async (child) => {
          stopped.push(child);
        },
      }),
    ).rejects.toThrow(/Invalid QQ credentials/u);

    expect(stopped).toEqual([spawned[0]]);
  });

  it('ignores non-matching substring log lines and aborts promptly on getStartupFailure', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-chan-abort-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });

    let startupFailure: Error | undefined;
    const spawned: ChildProcess[] = [];
    const stopped: ChildProcess[] = [];

    await expect(
      startManagedLocalChannelChildren({
        channels: [
          { name: 'lark', type: 'feishu', cwd: '/repo', explicitCwd: true },
        ],
        bindings: new Map([
          ['lark', { workspaceId: 'ws-1', cwdRelative: '.' }],
        ]),
        cliEntry: '/pkg/cli.js',
        internalUrl: 'http://127.0.0.1:42001',
        tenantId: 'tenant-1',
        actorId: 'local-user',
        configCwd: '/repo',
        baseEnv: {},
        database: { engine: 'h2' },
        logsDirectory,
        shutdownSignal: new AbortController().signal,
        readyTimeoutMs: 5_000,
        getStartupFailure: () => startupFailure,
        spawnLoggedChild: (name) => {
          const logPath = path.join(logsDirectory, `${name}.log`);
          const child = fakeChild(9200);
          spawned.push(child);
          writeFileSync(
            logPath,
            'debug: channel "lark" is running soon (not ready yet)\n',
          );
          setTimeout(() => {
            startupFailure = new Error('Java control plane exited (1)');
          }, 30);
          return { child, logPath };
        },
        stopChild: async (child) => {
          stopped.push(child);
        },
      }),
    ).rejects.toThrow(/Java control plane exited \(1\)/u);

    expect(stopped).toEqual([spawned[0]]);
  });

  it('rejects startup when a child prints readiness and crashes before the first poll', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-chan-race-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });

    const spawned: ChildProcess[] = [];
    await expect(
      startManagedLocalChannelChildren({
        channels: [
          { name: 'lark', type: 'feishu', cwd: '/repo', explicitCwd: true },
        ],
        bindings: new Map([
          ['lark', { workspaceId: 'ws-1', cwdRelative: '.' }],
        ]),
        cliEntry: '/pkg/cli.js',
        internalUrl: 'http://127.0.0.1:42001',
        tenantId: 'tenant-1',
        actorId: 'local-user',
        configCwd: '/repo',
        baseEnv: {},
        database: { engine: 'h2' },
        logsDirectory,
        shutdownSignal: new AbortController().signal,
        spawnLoggedChild: (name) => {
          const logPath = path.join(logsDirectory, `${name}.log`);
          const child = fakeChild(9300);
          spawned.push(child);
          writeFileSync(
            logPath,
            `${formatManagedChannelReadyLine('Feishu', 'lark', 1)}\nfatal: post-connect crash\n`,
          );
          // Child exits immediately before the first readiness check runs.
          queueMicrotask(() => child.emit('exit', 1, null));
          return { child, logPath };
        },
        stopChild: async () => {},
      }),
    ).rejects.toThrow(/failed during startup \(exited \(1\)\)/u);
    expect(spawned).toHaveLength(1);
  });

  it('finds the readiness line across >64KiB post-ready floods and chunk-boundary splits', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-chan-flood-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });

    const readyLine = `${formatManagedChannelReadyLine('Feishu', 'lark', 1)}\r\n`;
    const cases = [
      // Immediate 112 KiB flood right after readiness line.
      `${readyLine}${'noisy post-ready line 0123456789\n'.repeat(3500)}`,
      // Readiness line split right across the 64 KiB boundary with pre- and post-logs.
      `${'p'.repeat(65_515)}\n${readyLine}${'q'.repeat(80_000)}\n`,
    ];

    for (const payload of cases) {
      const handle = await startManagedLocalChannelChildren({
        channels: [
          { name: 'lark', type: 'feishu', cwd: '/repo', explicitCwd: true },
        ],
        bindings: new Map([
          ['lark', { workspaceId: 'ws-1', cwdRelative: '.' }],
        ]),
        cliEntry: '/pkg/cli.js',
        internalUrl: 'http://127.0.0.1:42001',
        tenantId: 'tenant-1',
        actorId: 'local-user',
        configCwd: '/repo',
        baseEnv: {},
        database: { engine: 'h2' },
        logsDirectory,
        shutdownSignal: new AbortController().signal,
        readyTimeoutMs: 1_000,
        spawnLoggedChild: (name) => {
          const logPath = path.join(logsDirectory, `${name}.log`);
          const child = fakeChild(9400);
          appendFileSync(logPath, payload);
          return { child, logPath };
        },
        stopChild: async () => {},
      });
      expect(handle.names).toEqual(['lark']);
      await handle.stopAll();
    }
  });

  it('does not treat an oversized single line containing readiness text mid-line as ready', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-chan-longline-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });

    await expect(
      startManagedLocalChannelChildren({
        channels: [
          { name: 'lark', type: 'feishu', cwd: '/repo', explicitCwd: true },
        ],
        bindings: new Map([
          ['lark', { workspaceId: 'ws-1', cwdRelative: '.' }],
        ]),
        cliEntry: '/pkg/cli.js',
        internalUrl: 'http://127.0.0.1:42001',
        tenantId: 'tenant-1',
        actorId: 'local-user',
        configCwd: '/repo',
        baseEnv: {},
        database: { engine: 'h2' },
        logsDirectory,
        shutdownSignal: new AbortController().signal,
        readyTimeoutMs: 150,
        spawnLoggedChild: (name) => {
          const logPath = path.join(logsDirectory, `${name}.log`);
          const child = fakeChild(9500);
          writeFileSync(
            logPath,
            `${'x'.repeat(65_536)}${formatManagedChannelReadyLine('Feishu', 'lark', 1)}\n`,
          );
          return { child, logPath };
        },
        stopChild: async () => {},
      }),
    ).rejects.toThrow(/did not become ready within 150ms/u);
  });
});
