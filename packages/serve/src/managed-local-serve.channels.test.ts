/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import type { ManagedLocalState } from './managed-local-state.js';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  openState: vi.fn(),
  readStateFile: vi.fn(),
  signedManagedHeaders: vi.fn(() => ({ 'X-Managed-Signature': 'sig' })),
  startGateway: vi.fn(),
  stdout: vi.fn(),
  stderr: vi.fn(),
  loadModels: vi.fn(),
  resolveManagedLocalChannels: vi.fn(),
  bindManagedLocalChannelWorkspaces: vi.fn(),
  startManagedLocalChannelChildren: vi.fn(),
  stopAllChannels: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('./managed-local-runtime.js', () => ({
  resolveManagedLocalRuntime: async () => ({
    java: '/package/jre/bin/java',
    serverJar: '/package/server.jar',
    cliEntry: '/package/cli.js',
    serverSha256: 'f'.repeat(64),
  }),
  readManagedLocalRuntimeMetadata: async () => ({}),
}));
vi.mock('./managed-local-state.js', () => ({
  openManagedLocalState: mocks.openState,
  readManagedLocalStateFile: mocks.readStateFile,
  resolveManagedLocalStateDirectory: (directory?: string) =>
    directory ?? '/tmp/managed-local-default',
}));
vi.mock('./managed-local-web.js', () => ({
  signedManagedHeaders: mocks.signedManagedHeaders,
}));
vi.mock('./managed-local-models.js', () => ({
  loadManagedLocalModels: mocks.loadModels,
}));
vi.mock('./managed-local-gateway.js', () => ({
  startManagedLocalGateway: mocks.startGateway,
}));
vi.mock('./managed-local-channels.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-local-channels.js')>();
  return {
    ...actual,
    resolveManagedLocalChannels: mocks.resolveManagedLocalChannels,
    bindManagedLocalChannelWorkspaces: mocks.bindManagedLocalChannelWorkspaces,
    startManagedLocalChannelChildren: mocks.startManagedLocalChannelChildren,
  };
});
vi.mock('./run-qwen-serve.js', () => {
  throw new Error('Managed-only startup must not load the legacy front door');
});
vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: () => '/package/web-shell',
}));
vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: mocks.stderr,
  writeStderrLineSafe: mocks.stderr,
}));

import { MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS } from './managed-local-worker-gateway.js';
import {
  managedLocalJavaEnvironment,
  runManagedLocalServe,
} from './managed-local-serve.js';

function fakeState(
  overrides: Pick<ManagedLocalState, 'internalPort'> = {},
): ManagedLocalState {
  return {
    schemaVersion: 1,
    installationId: '11111111-1111-4111-8111-111111111111',
    publicToken: 'a'.repeat(64),
    signingKey: 'b'.repeat(64),
    harnessToken: 'c'.repeat(64),
    brokerToken: 'd'.repeat(64),
    writerBindingKey: 'e'.repeat(64),
    runtimeCredentialKey: `${'A'.repeat(43)}=`,
    capabilityDigest: `sha256:${'f'.repeat(64)}`,
    javaPort: 41001,
    harnessPort: 41002,
    internalPort: 41003,
    ...overrides,
  };
}

const tempDirs: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.values(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS)) {
    vi.stubEnv(key, '');
  }
  vi.stubEnv(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled, 'false');
  mocks.readStateFile.mockResolvedValue(undefined);
  mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('managed-local serve with --channel', () => {
  it('wires isolated internal listener and channels.enabled into Java env only when internalPort is provided', () => {
    const state = fakeState();
    const runtime = {
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    };

    const withoutChannels = managedLocalJavaEnvironment(
      state,
      '/tmp/data',
      runtime,
    );
    expect(
      withoutChannels['QWEN_MANAGED_AGENT_CHANNELS_ENABLED'],
    ).toBeUndefined();
    expect(withoutChannels['QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL']).toBe(
      'http://127.0.0.1:41001',
    );

    const withChannels = managedLocalJavaEnvironment(
      state,
      '/tmp/data',
      runtime,
      [],
      'default',
      undefined,
      { engine: 'h2' },
      { internalPort: 41003 },
    );
    expect(withChannels['QWEN_MANAGED_AGENT_CHANNELS_ENABLED']).toBe('true');
    expect(withChannels['QWEN_MANAGED_AGENT_INTERNAL_SERVER_ADDRESS']).toBe(
      '127.0.0.1',
    );
    expect(withChannels['QWEN_MANAGED_AGENT_INTERNAL_SERVER_PORT']).toBe(
      '41003',
    );
    expect(withChannels['QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL']).toBe(
      'http://127.0.0.1:41003',
    );
    const json = JSON.parse(
      String(withChannels['SPRING_APPLICATION_JSON']),
    ) as Record<string, unknown>;
    expect(json['qwen.managed-agent.channels.enabled']).toBe(true);
    expect(json['qwen.managed-agent.internal-server.port']).toBe('41003');
  });

  it('fails fast on unsupported channels before opening local state or spawning Java', async () => {
    mocks.resolveManagedLocalChannels.mockRejectedValueOnce(
      new Error(
        'Channel "hook" has type "generic-webhook", which is not enabled on the managed path.',
      ),
    );

    await expect(
      runManagedLocalServe({
        port: 41234,
        managedOnly: true,
        channelSelection: { mode: 'names', names: ['hook'] },
      }),
    ).rejects.toThrow(/not enabled on the managed path/u);

    expect(mocks.openState).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects worker-gateway spawn port colliding with persisted internalPort before opening state when channels are requested', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-gw-chan-col-'));
    tempDirs.push(dir);
    mocks.resolveManagedLocalChannels.mockResolvedValueOnce([
      { name: 'lark', type: 'feishu', cwd: dir, explicitCwd: false },
    ]);
    mocks.readStateFile.mockResolvedValueOnce(fakeState());
    vi.stubEnv('QWEN_MANAGED_LOCAL_WORKER_GATEWAY', 'true');
    vi.stubEnv('QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY', process.execPath);
    vi.stubEnv('QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT', '41003');
    vi.stubEnv('QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT', '41004');
    vi.stubEnv('QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT', '41005');

    await expect(
      runManagedLocalServe({
        port: 41234,
        managedOnly: true,
        dataDirectory: dir,
        channelSelection: { mode: 'names', names: ['lark'] },
      }),
    ).rejects.toThrow(
      /publicPort \(41003\) conflicts with Managed local channel internal port 41003/,
    );

    expect(mocks.readStateFile).toHaveBeenCalledWith(dir);
    expect(mocks.openState).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects public --port colliding with persisted internalPort', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-portcol-'));
    tempDirs.push(dir);
    await mkdir(path.join(dir, 'logs'), { recursive: true });
    const release = vi.fn(async () => {});
    mocks.resolveManagedLocalChannels.mockResolvedValueOnce([
      { name: 'lark', type: 'feishu', cwd: dir, explicitCwd: false },
    ]);
    mocks.openState.mockResolvedValueOnce({
      directory: dir,
      state: fakeState({ internalPort: 41234 }),
      release,
    });

    await expect(
      runManagedLocalServe({
        port: 41234,
        managedOnly: true,
        channelSelection: { mode: 'names', names: ['lark'] },
      }),
    ).rejects.toThrow(/conflicts with a persisted private service port/u);

    expect(release).toHaveBeenCalledTimes(1);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('starts supervised channels against internalPort, routes Harness/ops to internalUrl, and stops channels before Harness and Java', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-serve-chan-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'logs'), { recursive: true });
    mkdirSync(path.join(dir, 'harness'), { recursive: true });
    const state = fakeState();
    const release = vi.fn(async () => {});
    const events: string[] = [];

    mocks.resolveManagedLocalChannels.mockResolvedValueOnce([
      { name: 'lark', type: 'feishu', cwd: dir, explicitCwd: false },
    ]);
    mocks.openState.mockResolvedValueOnce({
      directory: dir,
      state,
      release,
    });
    mocks.bindManagedLocalChannelWorkspaces.mockResolvedValueOnce(
      new Map([['lark', { workspaceId: 'ws-default', cwdRelative: '.' }]]),
    );
    mocks.stopAllChannels.mockImplementation(async () => {
      events.push('stop:channels');
    });
    mocks.startManagedLocalChannelChildren.mockResolvedValueOnce({
      names: ['lark'],
      stopAll: mocks.stopAllChannels,
    });

    const spawnCalls: Array<{
      cmd: string;
      args: string[];
      env: NodeJS.ProcessEnv;
    }> = [];
    mocks.spawn.mockImplementation(
      (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ cmd, args, env: opts.env });
        const role = args.includes('hosted-harness') ? 'harness' : 'java';
        const child = new EventEmitter() as ChildProcess;
        const pid = role === 'harness' ? 50001 : 50002;
        Object.defineProperty(child, 'pid', { value: pid });
        Object.defineProperty(child, 'exitCode', {
          value: null,
          writable: true,
        });
        Object.defineProperty(child, 'signalCode', {
          value: null,
          writable: true,
        });
        child.kill = vi.fn(() => {
          events.push(`kill:${role}`);
          (child as { exitCode: number | null }).exitCode = 0;
          queueMicrotask(() => child.emit('exit', 0, 'SIGTERM'));
          return true;
        }) as unknown as ChildProcess['kill'];
        if (role === 'harness') {
          writeFileSync(
            path.join(dir, 'harness', HOSTED_HARNESS_HEALTH_FILENAME),
            JSON.stringify({
              format: HOSTED_HARNESS_HEALTH_FORMAT,
              pid,
              instanceId: 'managed-local',
              state: 'ACCEPTING',
              pollStatus: 'ok',
            }),
          );
        }
        return child;
      },
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith('/actuator/health/readiness')) {
          return new Response(JSON.stringify({ status: 'UP' }), {
            status: 200,
          });
        }
        if (url.endsWith('/api/agent/web-shell/v1/workspaces/create')) {
          return new Response(
            JSON.stringify({
              workspaceId: 'ws-default',
              defaultCwdRelative: '.',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const gatewayServer = new EventEmitter();
    mocks.startGateway.mockResolvedValueOnce({
      url: 'http://127.0.0.1:41235',
      server: gatewayServer,
      close: vi.fn(async () => {
        events.push('close:frontDoor');
      }),
    });

    const handle = await runManagedLocalServe({
      port: 41235,
      managedOnly: true,
      channelSelection: { mode: 'names', names: ['lark'] },
    });

    expect(mocks.openState).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ requireInternalPort: true }),
    );
    const harnessSpawn = spawnCalls.find((c) =>
      c.args.includes('hosted-harness'),
    );
    expect(harnessSpawn?.env['QWEN_MANAGED_HARNESS_WORK_URL']).toBe(
      'http://127.0.0.1:41003',
    );
    expect(harnessSpawn?.env['QWEN_MANAGED_RUNTIME_BROKER_URL']).toBe(
      'http://127.0.0.1:41003',
    );
    expect(mocks.startManagedLocalChannelChildren).toHaveBeenCalledWith(
      expect.objectContaining({
        internalUrl: 'http://127.0.0.1:41003',
        channels: [
          { name: 'lark', type: 'feishu', cwd: dir, explicitCwd: false },
        ],
      }),
    );
    const gatewayCall = mocks.startGateway.mock.calls[0]?.[0] as {
      managedLocalWeb?: { localOps?: { internalUrl?: string } };
    };
    expect(gatewayCall.managedLocalWeb?.localOps?.internalUrl).toBe(
      'http://127.0.0.1:41003',
    );
    expect(mocks.stdout).toHaveBeenCalledWith('Managed channels: lark');

    await handle.close();
    expect(events.indexOf('close:frontDoor')).toBeLessThan(
      events.indexOf('stop:channels'),
    );
    expect(events.indexOf('stop:channels')).toBeLessThan(
      events.indexOf('kill:harness'),
    );
    expect(events.indexOf('kill:harness')).toBeLessThan(
      events.indexOf('kill:java'),
    );
    expect(release).toHaveBeenCalledTimes(1);
  });
});
