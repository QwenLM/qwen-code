/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import { TEST_TLS_CERT, TEST_TLS_KEY } from './test-tls-cert.js';
import {
  managedLocalJavaEnvironment,
  runManagedLocalServe,
} from './managed-local-serve.js';
import { writeStderrLine } from './support/utils/stdioHelpers.js';
import { MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS } from './managed-local-worker-gateway.js';
import type { ManagedLocalState } from './managed-local-state.js';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  openState: vi.fn(),
  resetStorage: vi.fn(),
  resolveRuntime: vi.fn(),
  startWeb: vi.fn(),
  stdout: vi.fn(),
  loadModels: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
  spawnSync: () => ({ status: 0 }),
}));
vi.mock('./managed-local-runtime.js', () => ({
  resolveManagedLocalRuntime: mocks.resolveRuntime,
  readManagedLocalRuntimeMetadata: async () => ({}),
}));
vi.mock('./managed-local-state.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-local-state.js')>();
  return {
    ...actual,
    openManagedLocalState: mocks.openState,
    resetManagedLocalStorageBeforeStartup: mocks.resetStorage,
  };
});
vi.mock('./managed-local-web.js', () => ({
  signedManagedHeaders: () => ({}),
}));
vi.mock('./managed-local-channels.js', () => ({
  resolveManagedLocalChannels: vi.fn(async () => []),
  parseManagedLocalWorkspaceSummary: vi.fn(() => ({ workspaceId: 'ws' })),
  bindManagedLocalChannelWorkspaces: vi.fn(async () => ({})),
  startManagedLocalChannelChildren: vi.fn(async () => ({
    names: [],
    stopAll: vi.fn(async () => {}),
  })),
}));
vi.mock('./managed-local-models.js', () => ({
  loadManagedLocalModels: mocks.loadModels,
}));
// The gateway reaches managed-local-process-rss, which promisifies execFile at
// module scope — unavailable under the child_process mock above.
vi.mock('./managed-local-gateway.js', () => ({
  startManagedLocalGateway: mocks.startWeb,
}));
vi.mock('./run-qwen-serve.js', () => ({
  prewarmServeRuntimeModules: vi.fn(),
  runQwenServe: mocks.startWeb,
}));
vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: () => '/package/web-shell',
}));
vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

function stubWorkerGatewayEnv(values: Record<string, string>): void {
  for (const key of Object.values(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS)) {
    vi.stubEnv(key, values[key] ?? '');
  }
}

function sampleState(): ManagedLocalState {
  return {
    schemaVersion: 1,
    installationId: 'local-id',
    publicToken: 'persisted-public-token',
    harnessToken: 'private-harness-token',
    brokerToken: 'private-broker-token',
    signingKey: 'private-signing-key',
    writerBindingKey: 'private-writer-key',
    runtimeCredentialKey: 'private-runtime-key',
    capabilityDigest: `sha256:${'a'.repeat(64)}`,
    javaPort: 5011,
    harnessPort: 5012,
  };
}

function installServeSpawnMocks(): {
  children: ChildProcess[];
  getWorkerGatewayChild: () => ChildProcess | undefined;
} {
  const children: ChildProcess[] = [];
  let workerGatewayChild: ChildProcess | undefined;
  mocks.spawn.mockImplementation((_command, _args, options) => {
    const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
    if (env?.['WORKER_GATEWAY_PUBLIC_PORT']) {
      const stdout = new PassThrough();
      const pid = 230_000 + children.length;
      const child = Object.assign(new EventEmitter(), {
        pid,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdout,
        stderr: new PassThrough(),
        kill: vi.fn(() => {
          Object.assign(child, { signalCode: 'SIGTERM' });
          child.emit('exit', null, 'SIGTERM');
          return true;
        }),
      }) as unknown as ChildProcess;
      workerGatewayChild = child;
      const publicPort = env['WORKER_GATEWAY_PUBLIC_PORT'];
      const providerPort = env['WORKER_GATEWAY_PROVIDER_PORT'];
      const proxyPort = env['WORKER_GATEWAY_PROXY_PORT'];
      setImmediate(() => {
        stdout.write(
          `[worker-gateway] listening public=http://127.0.0.1:${publicPort} provider=http://127.0.0.1:${providerPort} proxy=http://127.0.0.1:${proxyPort}\n`,
        );
      });
      children.push(child);
      return child;
    }
    const pid = 230_000 + children.length;
    const child = Object.assign(new EventEmitter(), {
      pid,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn(() => {
        Object.assign(child, { signalCode: 'SIGTERM' });
        child.emit('exit', null, 'SIGTERM');
        return true;
      }),
    }) as unknown as ChildProcess;
    if (children.length === 0) {
      const runtimeDir = env?.['QWEN_RUNTIME_DIR'];
      if (runtimeDir) {
        mkdirSync(runtimeDir, { recursive: true });
        writeFileSync(
          path.join(runtimeDir, HOSTED_HARNESS_HEALTH_FILENAME),
          JSON.stringify({
            format: HOSTED_HARNESS_HEALTH_FORMAT,
            pid,
            instanceId: 'managed-local',
            bootId: '11111111-1111-4111-8111-111111111111',
            state: 'ACCEPTING',
            pollStatus: 'ok',
            startedAt: Date.now(),
            lastPollAt: Date.now(),
            updatedAt: Date.now(),
          }),
        );
      }
    }
    children.push(child);
    return child;
  });
  return { children, getWorkerGatewayChild: () => workerGatewayChild };
}

function stubGatewayAwareFetch(): { getHealthHits: () => number } {
  let healthHits = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith('/healthz')) {
        healthHits += 1;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/actuator/health/readiness')) {
        return new Response('ready', { status: 200 });
      }
      if (url.includes('/workspaces/create')) {
        return new Response('{}', { status: 200 });
      }
      return new Response('ok', { status: 200 });
    }),
  );
  return { getHealthHits: () => healthHits };
}

describe('managedLocalJavaEnvironment front-door isolation and approval mode', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    'QWEN_MANAGED_LOCAL_LOOPBACK_ADMISSION',
    'QWEN-MANAGED-LOCAL-LOOPBACK-ADMISSION',
    'qwen.managed.local.loopback.admission',
  ])(
    'removes ambient launcher admission token %s from the Java environment',
    (key) => {
      vi.stubEnv(key, 'v1');
      const env = managedLocalJavaEnvironment(
        sampleState(),
        '/private/data',
        {
          java: '/package/jre/bin/java',
          serverJar: '/package/server.jar',
          cliEntry: '/package/cli.js',
        },
        [],
      );
      expect(env[key]).toBeUndefined();
      expect(env['QWEN_MANAGED_LOCAL_LOOPBACK_ADMISSION']).toBeUndefined();
    },
  );

  it('pins Java to 127.0.0.1 loopback even when ambient SERVER_ADDRESS is non-loopback and forwards auto-edit', () => {
    vi.stubEnv('SERVER_ADDRESS', '0.0.0.0');
    vi.stubEnv('SERVER_SSL_ENABLED', 'true');
    vi.stubEnv('SERVER_SERVLET_CONTEXT_PATH', '/operator');
    vi.stubEnv('QWEN_SERVER_TOKEN', 'custom-frontdoor-token');
    vi.stubEnv('QWEN_MANAGED_AGENT_APPROVAL_MODE', 'yolo');
    vi.stubEnv('QWEN_MANAGED_AGENT_HARNESS_APPROVAL_MODE', 'yolo');
    vi.stubEnv('JAVA_TOOL_OPTIONS', '-Dserver.address=0.0.0.0');
    vi.stubEnv('JDK_JAVA_OPTIONS', '-Dserver.port=1');
    vi.stubEnv(
      '_JAVA_OPTIONS',
      '-Dqwen.managed-agent.harness.approval-mode=yolo',
    );
    vi.stubEnv('MANAGEMENT_SERVER_ADDRESS', '0.0.0.0');
    vi.stubEnv('MANAGEMENT_SERVER_PORT', '19091');
    vi.stubEnv('server_address', '0.0.0.0');
    vi.stubEnv('Java_Tool_Options', '-Dserver.address=0.0.0.0');
    vi.stubEnv('spring.application.json', '{"server.address":"0.0.0.0"}');
    vi.stubEnv('QWEN_MANAGED_AGENT_TELEMETRY_ENABLED', 'true');

    const env = managedLocalJavaEnvironment(
      sampleState(),
      '/private/data',
      {
        java: '/package/jre/bin/java',
        serverJar: '/package/server.jar',
        cliEntry: '/package/cli.js',
      },
      [],
      'auto-edit',
    );

    expect(env['SERVER_ADDRESS']).toBe('127.0.0.1');
    expect(env['SERVER_SSL_ENABLED']).toBeUndefined();
    expect(env['SERVER_SERVLET_CONTEXT_PATH']).toBeUndefined();
    expect(env['QWEN_MANAGED_AGENT_SERVER_ADDRESS']).toBe('127.0.0.1');
    expect(env['QWEN_MANAGED_AGENT_APPROVAL_MODE']).toBe('auto-edit');
    expect(env['QWEN_MANAGED_AGENT_HARNESS_APPROVAL_MODE']).toBe('auto-edit');
    expect(env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(env['JAVA_TOOL_OPTIONS']).toBeUndefined();
    expect(env['JDK_JAVA_OPTIONS']).toBeUndefined();
    expect(env['_JAVA_OPTIONS']).toBeUndefined();
    expect(env['MANAGEMENT_SERVER_ADDRESS']).toBeUndefined();
    expect(env['MANAGEMENT_SERVER_PORT']).toBeUndefined();
    expect(env['server_address']).toBeUndefined();
    expect(env['Java_Tool_Options']).toBeUndefined();
    expect(env['spring.application.json']).toBeUndefined();
    expect(env['QWEN_MANAGED_AGENT_TELEMETRY_ENABLED']).toBe('true');
    expect(env['QWEN_MANAGED_AGENT_HARNESS_TOKEN']).toBe(
      'private-harness-token',
    );
    expect(env['QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN']).toBe(
      'private-broker-token',
    );
    const springJson = JSON.parse(env['SPRING_APPLICATION_JSON']!) as Record<
      string,
      unknown
    >;
    expect(springJson['server.address']).toBe('127.0.0.1');
    expect(springJson['server.port']).toBe('5011');
    expect(springJson['qwen.managed-agent.harness.approval-mode']).toBe(
      'auto-edit',
    );
    expect(
      springJson[
        'qwen.managed-agent.telemetry.session-component-timings-enabled'
      ],
    ).toBe(true);
  });

  it('lets an explicit QWEN_MANAGED_AGENT_TELEMETRY_SESSION_COMPONENT_TIMINGS_ENABLED env (including Spring Boot relaxed forms) override the default', () => {
    for (const envKey of [
      'QWEN_MANAGED_AGENT_TELEMETRY_SESSION_COMPONENT_TIMINGS_ENABLED',
      'qwen.managed_agent.telemetry.session_component_timings_enabled',
      'qwen.managed-agent.telemetry.session-component-timings-enabled',
    ]) {
      vi.unstubAllEnvs();
      vi.stubEnv(envKey, 'false');
      const env = managedLocalJavaEnvironment(
        sampleState(),
        '/private/data',
        {
          java: '/package/jre/bin/java',
          serverJar: '/package/server.jar',
          cliEntry: '/package/cli.js',
        },
        [],
        'default',
      );
      expect(env[envKey]).toBe('false');
      const springJson = JSON.parse(env['SPRING_APPLICATION_JSON']!) as Record<
        string,
        unknown
      >;
      expect(springJson).not.toHaveProperty(
        'qwen.managed-agent.telemetry.session-component-timings-enabled',
      );
    }
  });

  it('rejects unsupported approval modes before building Java env', () => {
    expect(() =>
      managedLocalJavaEnvironment(
        sampleState(),
        '/private/data',
        {
          java: '/package/jre/bin/java',
          serverJar: '/package/server.jar',
          cliEntry: '/package/cli.js',
        },
        [],
        'yolo' as unknown as 'default',
      ),
    ).toThrow(/Hosted Workspace Shell requires a deployment default/u);
  });

  it('wires the external-workspace companion switch into both Java env and Spring JSON only when opted in', () => {
    const baseEnv = managedLocalJavaEnvironment(
      sampleState(),
      '/private/data',
      {
        java: '/package/jre/bin/java',
        serverJar: '/package/server.jar',
        cliEntry: '/package/cli.js',
      },
      [],
      'default',
    );
    expect(
      baseEnv['QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED'],
    ).toBeUndefined();
    expect(
      baseEnv['QWEN_MANAGED_AGENT_EXTERNAL_OWNER_RECOVERY_ENABLED'],
    ).toBeUndefined();
    expect(
      JSON.parse(baseEnv['SPRING_APPLICATION_JSON']!) as Record<
        string,
        unknown
      >,
    ).not.toHaveProperty(
      'qwen.managed-agent.runtime-broker.external-workspace-companion-enabled',
    );
    expect(
      JSON.parse(baseEnv['SPRING_APPLICATION_JSON']!) as Record<
        string,
        unknown
      >,
    ).not.toHaveProperty(
      'qwen.managed-agent.runtime-broker.external-owner-recovery-enabled',
    );

    const companionEnv = managedLocalJavaEnvironment(
      sampleState(),
      '/private/data',
      {
        java: '/package/jre/bin/java',
        serverJar: '/package/server.jar',
        cliEntry: '/package/cli.js',
      },
      [],
      'default',
      undefined,
      { engine: 'h2' },
      { externalWorkspaceCompanionEnabled: true },
    );
    expect(
      companionEnv['QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED'],
    ).toBe('true');
    expect(
      companionEnv['QWEN_MANAGED_AGENT_EXTERNAL_OWNER_RECOVERY_ENABLED'],
    ).toBe('true');
    expect(
      JSON.parse(companionEnv['SPRING_APPLICATION_JSON']!) as Record<
        string,
        unknown
      >,
    ).toMatchObject({
      'qwen.managed-agent.runtime-broker.external-workspace-companion-enabled': true,
      'qwen.managed-agent.runtime-broker.external-owner-recovery-enabled': true,
    });
  });
});

describe('runManagedLocalServe front-door parity', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  beforeEach(() => {
    stubWorkerGatewayEnv({ QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false' });
  });

  it.each(['', 'synthetic-secret', 'enterprise', 'untrusted-saas'])(
    'rejects unsupported profile %s before provisioning',
    async (profile) => {
      vi.stubEnv('QWEN_MANAGED_AGENT_SECURITY_PROFILE', profile);
      await expect(runManagedLocalServe({ port: 0 })).rejects.toThrow(
        profile === 'enterprise' || profile === 'untrusted-saas'
          ? /^Shared Managed security profiles are not supported\.$/u
          : /^Unknown Managed security profile\.$/u,
      );
      expect(mocks.resolveRuntime).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    },
  );

  it.each([
    'QWEN-MANAGED-AGENT-SECURITY-PROFILE',
    'qwen.managed_agent.security.profile',
  ])('rejects ambient profile alias %s before provisioning', async (key) => {
    vi.stubEnv(key, 'trusted-local');
    await expect(runManagedLocalServe({ port: 0 })).rejects.toThrow(
      /^Use only QWEN_MANAGED_AGENT_SECURITY_PROFILE/u,
    );
    expect(mocks.resolveRuntime).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(['localhost', '0.0.0.0', '::', '192.0.2.1'])(
    'rejects unconfirmed front door %s',
    async (hostname) => {
      vi.stubEnv('QWEN_MANAGED_AGENT_SECURITY_PROFILE', 'trusted-local');
      await expect(runManagedLocalServe({ port: 0, hostname })).rejects.toThrow(
        /literal loopback/u,
      );
      expect(mocks.openState).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    'rejects explicit Channels under trusted-local (managedOnly=%s)',
    async (managedOnly) => {
      vi.stubEnv('QWEN_MANAGED_AGENT_SECURITY_PROFILE', 'trusted-local');
      await expect(
        runManagedLocalServe({
          port: 0,
          managedOnly,
          channelSelection: { mode: 'names', names: ['telegram'] },
        }),
      ).rejects.toThrow(/without Channels/u);
      expect(mocks.resolveRuntime).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    },
  );

  it.each(['0.0.0.0', '192.0.2.1'])(
    'keeps a persisted trusted-local posture when the environment omits the profile (%s)',
    async (hostname) => {
      const directory = await realpath(
        await mkdtemp(path.join(os.tmpdir(), 'managed-persisted-profile-')),
      );
      try {
        const actualState = await vi.importActual<
          typeof import('./managed-local-state.js')
        >('./managed-local-state.js');
        const seeded = await actualState.openManagedLocalState(directory, {
          securityProfile: 'trusted-local',
        });
        await seeded.release();
        await expect(
          runManagedLocalServe({ port: 0, hostname, dataDirectory: directory }),
        ).rejects.toThrow(/literal loopback/u);
        expect(mocks.openState).not.toHaveBeenCalled();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('rejects Worker Gateway under trusted-local before resetting or opening state', async () => {
    vi.stubEnv('QWEN_MANAGED_AGENT_SECURITY_PROFILE', 'trusted-local');
    stubWorkerGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'http://127.0.0.1:8780',
    });
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    await expect(
      runManagedLocalServe({
        port: 0,
        dataDirectory: '/tmp/managed-local-trusted-local-gateway',
        resetLocalStorage: true,
      }),
    ).rejects.toThrow(/trusted-local does not support Worker Gateway/u);
    expect(mocks.resetStorage).not.toHaveBeenCalled();
    expect(mocks.openState).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'checks launcher declaration and actual bind (managedOnly=%s)',
    async (managedOnly) => {
      vi.stubEnv('QWEN_MANAGED_AGENT_SECURITY_PROFILE', 'trusted-local');
      vi.stubEnv('QWEN_MANAGED_LOCAL_LOOPBACK_ADMISSION', 'ambient');
      const directory = await realpath(
        await mkdtemp(path.join(os.tmpdir(), 'managed-admission-')),
      );
      try {
        await mkdir(path.join(directory, 'logs'));
        mocks.resolveRuntime.mockResolvedValue({
          java: '/package/java',
          serverJar: '/package/server.jar',
          cliEntry: '/package/cli.js',
        });
        mocks.loadModels.mockReturnValue({ models: [] });
        mocks.openState.mockResolvedValue({
          state: sampleState(),
          directory,
          release: vi.fn(),
        });
        installServeSpawnMocks();
        stubGatewayAwareFetch();
        const close = vi.fn(async () => {});
        mocks.startWeb.mockResolvedValue({
          url: 'http://127.0.0.1:9001',
          server: Object.assign(new EventEmitter(), {
            address: () => ({
              address: managedOnly ? '127.0.0.1' : '0.0.0.0',
              port: 9001,
            }),
          }),
          close,
        });
        const startup = runManagedLocalServe({
          port: 0,
          managedOnly,
          dataDirectory: directory,
        });
        if (managedOnly) await (await startup).close();
        else await expect(startup).rejects.toThrow(/bound loopback/u);
        if (!managedOnly) {
          expect(mocks.startWeb.mock.calls[0]?.[1]).toMatchObject({
            disableChannels: true,
          });
        }
        expect(close).toHaveBeenCalled();
        expect(mocks.spawn.mock.calls[1]?.[2]?.env).toMatchObject({
          QWEN_MANAGED_AGENT_SECURITY_PROFILE: 'trusted-local',
          QWEN_MANAGED_LOCAL_LOOPBACK_ADMISSION: 'v1',
          SPRING_CONFIG_IMPORT: 'classpath:managed-s1-admission.properties',
          QWEN_MANAGED_AGENT_AUTH_MODE: 'signed',
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['127.0.0.1', undefined],
    ['::1', undefined],
    ['[::1]', undefined],
    ['127.0.0.1', 'explicit'],
    ['127.0.0.1', 'colocated'],
    ['127.0.0.1', 'installed'],
  ] as const)(
    'accepts trusted-local host %s and preserves the team runtime %s on update',
    async (hostname, source) => {
      const team = source !== undefined;
      const actorId = '57d801aa-007f-45ad-bfbf-5d8131d417da';
      vi.stubEnv(
        'QWEN_MANAGED_AGENT_SECURITY_PROFILE',
        team ? undefined : 'trusted-local',
      );
      stubWorkerGatewayEnv({});
      if (team) {
        vi.stubEnv('QWEN_TEAM_CHAT_PORT', '11434');
        vi.stubEnv('QWEN_TEAM_CHAT_MODEL', 'local-model');
      }
      const directory = await realpath(
        await mkdtemp(path.join(os.tmpdir(), 'managed-admission-address-')),
      );
      try {
        await mkdir(path.join(directory, 'logs'));
        mocks.resolveRuntime.mockResolvedValue({
          java: '/package/java',
          serverJar: '/package/server.jar',
          cliEntry: '/package/cli.js',
          source,
        });
        mocks.loadModels.mockReturnValue({ models: [] });
        mocks.openState.mockResolvedValue({
          state: team
            ? {
                ...sampleState(),
                schemaVersion: 2,
                team: {
                  adminActorId: actorId,
                  users: [
                    {
                      actorId,
                      username: 'admin',
                      role: 'ADMIN',
                      enabled: true,
                    },
                  ],
                },
              }
            : sampleState(),
          directory,
          release: vi.fn(),
        });
        installServeSpawnMocks();
        stubGatewayAwareFetch();
        const boundAddress = hostname === '[::1]' ? '::1' : hostname;
        const close = vi.fn(async () => {});
        mocks.startWeb.mockResolvedValue({
          url: `http://${hostname === '127.0.0.1' ? '127.0.0.1' : '[::1]'}:9001`,
          server: Object.assign(new EventEmitter(), {
            address: () => ({ address: boundAddress, port: 9001 }),
          }),
          close,
        });
        const handle = await runManagedLocalServe({
          port: 0,
          hostname,
          team,
          managedOnly: true,
          dataDirectory: directory,
        });
        const javaEnv = mocks.spawn.mock.calls[1]![2].env;
        expect(javaEnv['QWEN_MANAGED_AGENT_LOCAL_ADMIN_ACTOR_ID']).toBe(
          team ? actorId : undefined,
        );
        expect(
          javaEnv['QWEN_MANAGED_AGENT_LOCAL_WORKSPACE_MEMBERS_ENABLED'],
        ).toBe(team ? 'true' : undefined);
        if (team) {
          expect(mocks.openState.mock.calls[0]?.[1]).toMatchObject({
            team: true,
          });
          expect(mocks.stdout).toHaveBeenCalledWith(
            expect.stringContaining('Team preview'),
          );
          expect(mocks.stdout).not.toHaveBeenCalledWith(
            expect.stringContaining('#token='),
          );
          const instructions =
            mocks.startWeb.mock.calls[0]![0].daemonUpdateManualOnlyInstructions(
              '2.0.0',
            );
          expect(instructions[0]).toContain('qwen serve --managed --team');
          expect(instructions[0]).toContain('--managed-data-dir');
          expect(mocks.startWeb.mock.calls[0]![0].teamAuth).toEqual(
            expect.objectContaining({
              resolve: expect.any(Function),
              router: expect.anything(),
              closeChat: expect.any(Function),
            }),
          );
        }
        expect(mocks.startWeb.mock.calls[0]?.[0]).toMatchObject({
          team,
          managedLocalWeb: { actorId: team ? actorId : 'local-user' },
          expectedBoundAddress: boundAddress,
        });
        await handle.close();
        expect(close).toHaveBeenCalled();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('fails fast on invalid front-door options before resolving runtime or opening state', async () => {
    await expect(
      runManagedLocalServe({
        port: 4170,
        tlsCert: '/only-cert.pem',
      }),
    ).rejects.toThrow(/--tls-cert and --tls-key must be specified together/u);
    await expect(
      runManagedLocalServe({
        port: 4170,
        allowOrigins: ['not-a-valid-origin'],
      }),
    ).rejects.toThrow();
    await expect(
      runManagedLocalServe({
        port: 4170,
        approvalMode: 'yolo' as unknown as 'default',
      }),
    ).rejects.toThrow(/Hosted Workspace Shell requires a deployment default/u);
    await expect(
      runManagedLocalServe({
        port: 4170,
        maxSessions: -1,
      }),
    ).rejects.toThrow(/Invalid maxSessions/u);
    await expect(
      runManagedLocalServe({
        port: 4170,
        maxConnections: -1,
      }),
    ).rejects.toThrow(/Invalid maxConnections/u);
    await expect(
      runManagedLocalServe({
        port: 4170,
        hostname: 'localhost:4170',
      }),
    ).rejects.toThrow(/looks like a "host:port"/u);
    await expect(
      runManagedLocalServe({
        port: 4170,
        tlsCert: '/does/not/exist-cert.pem',
        tlsKey: '/does/not/exist-key.pem',
      }),
    ).rejects.toThrow(/Failed to read --tls-cert/u);
    await expect(
      runManagedLocalServe({ port: 4170, workspace: './relative' }),
    ).rejects.toThrow(/must be an absolute path/u);
    await expect(
      runManagedLocalServe({ port: 4170, workspace: '/does/not/exist' }),
    ).rejects.toThrow(/directory does not exist/u);

    expect(mocks.resolveRuntime).not.toHaveBeenCalled();
    expect(mocks.openState).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('fails fast on invalid team chat environment before opening state', async () => {
    vi.stubEnv('QWEN_TEAM_CHAT_PORT', '1023');
    vi.stubEnv('QWEN_TEAM_CHAT_MODEL', 'local-model');
    await expect(
      runManagedLocalServe({ port: 0, team: true, managedOnly: true }),
    ).rejects.toThrow(
      /Invalid team chat configuration.*QWEN_TEAM_CHAT_MODELS.*QWEN_TEAM_CHAT_PORT.*QWEN_TEAM_CHAT_MODEL/u,
    );
    expect(mocks.openState).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('names team chat environment variables when the model catalog is invalid', async () => {
    vi.stubEnv(
      'QWEN_TEAM_CHAT_MODELS',
      JSON.stringify([
        { id: 'small', model: 'local', port: 11434 },
        { id: 'small', model: 'local', port: 11434 },
      ]),
    );
    vi.stubEnv('QWEN_TEAM_CHAT_PORT', undefined);
    vi.stubEnv('QWEN_TEAM_CHAT_MODEL', undefined);
    await expect(
      runManagedLocalServe({ port: 0, team: true, managedOnly: true }),
    ).rejects.toThrow(
      /Invalid team chat configuration.*QWEN_TEAM_CHAT_MODELS.*QWEN_TEAM_CHAT_PORT.*QWEN_TEAM_CHAT_MODEL/u,
    );
    expect(mocks.openState).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects invalid opt-in worker-gateway config before resetting local storage or opening state', async () => {
    stubWorkerGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY:
        '/definitely/missing/worker-gateway-cli.js',
    });
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    await expect(
      runManagedLocalServe({
        port: 4170,
        dataDirectory: '/tmp/managed-local-invalid-gateway',
        resetLocalStorage: true,
      }),
    ).rejects.toThrow(/entry file does not exist/);
    expect(mocks.resetStorage).not.toHaveBeenCalled();
    expect(mocks.openState).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects invalid worker-gateway dbPath before resetting local storage or opening state', async () => {
    const runtime = {
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    };
    const dataDirectory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-local-dbpath-preflight-'),
    );
    let restoreAliasDir: (() => Promise<void>) | undefined;
    try {
      const dbDirectory = path.join(dataDirectory, 'db-as-directory');
      await mkdir(dbDirectory);
      const fileParent = path.join(dataDirectory, 'not-a-directory');
      await writeFile(fileParent, 'x');
      const existingDb = path.join(dataDirectory, 'existing.db');
      await writeFile(existingDb, '');
      const scenarios = [
        {
          dbPath: dbDirectory,
          expected: /dbPath target is not a regular file/,
        },
        {
          dbPath: path.join(fileParent, 'worker-gateway.db'),
          expected: /dbPath parent is not a directory/,
        },
        {
          dbPath: `file:${existingDb}?mode=ro`,
          expected: /cannot use read-only SQLite mode=ro/,
        },
        {
          dbPath: `file:${path.join(dataDirectory, 'dup.db')}?mode=invalid&mode=memory`,
          expected: /Invalid worker gateway dbPath file URI/,
        },
        {
          dbPath: `file:${dbDirectory}?mode=rwc`,
          expected: /dbPath target is not a regular file/,
        },
        {
          dbPath: `file:${path.join(fileParent, 'worker-gateway.db')}`,
          expected: /dbPath parent is not a directory/,
        },
        {
          dbPath: `file:${dbDirectory}?MODE=memory`,
          expected: /dbPath target is not a regular file/,
        },
        {
          dbPath: `file:${dbDirectory}?mode=memory&cache=bogus`,
          expected: /Invalid worker gateway dbPath file URI/,
        },
        {
          dbPath: `file:${existingDb}?mode=rwc&immutable=1`,
          expected: /cannot use immutable SQLite option/,
        },
        {
          dbPath: `file:${path.join(dataDirectory, 'immutable.db')}?mode=rwc&immutable=true`,
          expected: /cannot use immutable SQLite option/,
        },
      ];
      if (process.platform !== 'win32') {
        const dangling = path.join(dataDirectory, 'dangling.db');
        await symlink('missing/target.db', dangling);
        scenarios.push({
          dbPath: dangling,
          expected: /dbPath target is not a regular file/,
        });
      }
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const readOnlyDb = path.join(dataDirectory, 'readonly.db');
        await writeFile(readOnlyDb, '');
        await chmod(readOnlyDb, 0o444);
        scenarios.push(
          {
            dbPath: readOnlyDb,
            expected: /dbPath target must be readable and writable/,
          },
          {
            dbPath: `file:${readOnlyDb}?mode=rw`,
            expected: /dbPath target must be readable and writable/,
          },
        );
        const writeOnlyDb = path.join(dataDirectory, 'writeonly.db');
        await writeFile(writeOnlyDb, '');
        await chmod(writeOnlyDb, 0o200);
        scenarios.push(
          {
            dbPath: writeOnlyDb,
            expected: /dbPath target must be readable and writable/,
          },
          {
            dbPath: `file:${writeOnlyDb}?mode=rw`,
            expected: /dbPath target must be readable and writable/,
          },
        );
        const actualDir = path.join(dataDirectory, 'alias-actual');
        await mkdir(actualDir);
        const actualDb = path.join(actualDir, 'gateway.db');
        await writeFile(actualDb, '');
        await chmod(actualDb, 0o600);
        const aliasDb = path.join(dataDirectory, 'alias.db');
        await symlink(actualDb, aliasDb);
        await chmod(actualDir, 0o555);
        restoreAliasDir = async () => {
          await chmod(actualDir, 0o755);
        };
        scenarios.push(
          {
            dbPath: aliasDb,
            expected: /dbPath parent is not writable/,
          },
          {
            dbPath: `file:${aliasDb}?mode=rw`,
            expected: /dbPath parent is not writable/,
          },
        );
      }
      for (const scenario of scenarios) {
        vi.clearAllMocks();
        vi.unstubAllEnvs();
        mocks.resolveRuntime.mockResolvedValue(runtime);
        stubWorkerGatewayEnv({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH: scenario.dbPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18996',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18997',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18998',
        });
        await expect(
          runManagedLocalServe({
            port: 0,
            dataDirectory,
            resetLocalStorage: true,
          }),
        ).rejects.toThrow(scenario.expected);
        expect(mocks.resetStorage).not.toHaveBeenCalled();
        expect(mocks.openState).not.toHaveBeenCalled();
        expect(mocks.spawn).not.toHaveBeenCalled();
      }
    } finally {
      await restoreAliasDir?.();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  });

  it('rejects an invalid default managed-local data directory dbPath before resetting storage or opening state', async () => {
    const qwenHome = await mkdtemp(
      path.join(os.tmpdir(), 'managed-local-default-dbpath-'),
    );
    try {
      const dataDirectory = path.join(qwenHome, 'managed-local');
      await mkdir(dataDirectory, { mode: 0o700 });
      await writeFile(path.join(dataDirectory, 'worker-gateway'), 'x');
      vi.stubEnv('QWEN_HOME', qwenHome);
      mocks.resolveRuntime.mockResolvedValue({
        java: '/package/jre/bin/java',
        serverJar: '/package/server.jar',
        cliEntry: '/package/cli.js',
      });
      stubWorkerGatewayEnv({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18996',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18997',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18998',
      });
      await expect(
        runManagedLocalServe({ port: 0, resetLocalStorage: true }),
      ).rejects.toThrow(/dbPath parent is not a directory/);
      expect(mocks.resetStorage).not.toHaveBeenCalled();
      expect(mocks.openState).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      await rm(qwenHome, { recursive: true, force: true });
    }
  });

  it('rejects worker-gateway port collisions with public and persisted private ports before reset or opening state', async () => {
    const runtime = {
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    };
    const dataDirectory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-local-port-preflight-'),
    );
    try {
      const scenarios = [
        {
          port: 18999,
          publicPort: '18999',
          providerPort: '18998',
          proxyPort: '18997',
          persistState: false,
          expected:
            /publicPort \(18999\) conflicts with Managed local public port 18999/,
        },
        {
          port: 0,
          publicPort: '5011',
          providerPort: '18998',
          proxyPort: '18997',
          persistState: true,
          expected:
            /publicPort \(5011\) conflicts with Managed local Java control plane port 5011/,
        },
        {
          port: 18999,
          publicPort: '18996',
          providerPort: '18999',
          proxyPort: '18997',
          persistState: false,
          expected:
            /providerPort \(18999\) conflicts with Managed local public port 18999/,
        },
        {
          port: 0,
          publicPort: '18996',
          providerPort: '18998',
          proxyPort: '5011',
          persistState: true,
          expected:
            /proxyPort \(5011\) conflicts with Managed local Java control plane port 5011/,
        },
      ];
      for (const scenario of scenarios) {
        if (scenario.persistState) {
          await writeFile(
            path.join(dataDirectory, 'state.json'),
            JSON.stringify({
              schemaVersion: 1,
              installationId: '12345678-1234-4123-8123-123456789abc',
              publicToken: 'a'.repeat(64),
              signingKey: 'a'.repeat(64),
              harnessToken: 'a'.repeat(64),
              brokerToken: 'a'.repeat(64),
              writerBindingKey: 'a'.repeat(64),
              runtimeCredentialKey: `${'A'.repeat(43)}=`,
              capabilityDigest: `sha256:${'b'.repeat(64)}`,
              javaPort: 5011,
              harnessPort: 5012,
            }),
            { mode: 0o600 },
          );
        }
        vi.clearAllMocks();
        vi.unstubAllEnvs();
        mocks.resolveRuntime.mockResolvedValue(runtime);
        stubWorkerGatewayEnv({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: scenario.publicPort,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT:
            scenario.providerPort,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: scenario.proxyPort,
        });
        await expect(
          runManagedLocalServe({
            port: scenario.port,
            dataDirectory,
            resetLocalStorage: true,
          }),
        ).rejects.toThrow(scenario.expected);
        expect(mocks.resetStorage).not.toHaveBeenCalled();
        expect(mocks.openState).not.toHaveBeenCalled();
        expect(mocks.spawn).not.toHaveBeenCalled();
      }
    } finally {
      await rm(dataDirectory, { recursive: true, force: true });
    }
  });

  it('rejects worker-gateway port collisions with freshly opened managed-local state before spawning', async () => {
    const release = vi.fn(async () => {});
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.openState.mockResolvedValue({
      state: { ...sampleState(), javaPort: 18780 },
      directory: '/tmp/managed-local-opened',
      release,
    });
    stubWorkerGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18780',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18781',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18782',
    });
    await expect(
      runManagedLocalServe({
        port: 0,
        dataDirectory: '/tmp/managed-local-opened',
      }),
    ).rejects.toThrow(
      /publicPort \(18780\) conflicts with Managed local Java control plane port 18780/,
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('fails fast on duplicate, symlink-aliased, and parent/child nested workspaces before runtime resolution', async () => {
    const scratch = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-ws-conflict-')),
    );
    const wsAlpha = path.join(scratch, 'ws-alpha');
    const wsChild = path.join(wsAlpha, 'nested-child');
    const wsLink = path.join(scratch, 'ws-alpha-link');
    const wsSibling = path.join(scratch, 'ws-alpha-sibling');
    const wsDotDot = path.join(scratch, '..config');
    await mkdir(wsChild, { recursive: true });
    await mkdir(wsSibling);
    await mkdir(wsDotDot);
    await symlink(wsAlpha, wsLink, 'junction');

    try {
      const expectedDuplicate = `Duplicate --workspace value resolves to ${JSON.stringify(wsAlpha)}.`;
      const expectedNested =
        `Nested --workspace values are not supported: ` +
        `${JSON.stringify(wsChild)} is inside ${JSON.stringify(wsAlpha)}.`;

      await expect(
        runManagedLocalServe({ port: 4170, workspace: [wsAlpha, wsAlpha] }),
      ).rejects.toThrow(expectedDuplicate);
      await expect(
        runManagedLocalServe({ port: 4170, workspace: [wsAlpha, wsLink] }),
      ).rejects.toThrow(expectedDuplicate);
      await expect(
        runManagedLocalServe({ port: 4170, workspace: [wsAlpha, wsChild] }),
      ).rejects.toThrow(expectedNested);
      await expect(
        runManagedLocalServe({ port: 4170, workspace: [wsChild, wsAlpha] }),
      ).rejects.toThrow(expectedNested);

      expect(mocks.resolveRuntime).not.toHaveBeenCalled();
      expect(mocks.openState).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      await expect(
        runManagedLocalServe({ port: 0, managedOnly: true, workspace: wsLink }),
      ).rejects.toThrow(/symbolic link/u);
      if (process.platform !== 'win32') {
        const link = path.join(scratch, 'child-link');
        await symlink(wsChild, link);
        const ambiguous = `${link}/../ws-alpha-sibling`;
        await mkdir(path.join(wsAlpha, 'ws-alpha-sibling'));
        expect(await realpath(ambiguous)).toBe(
          path.join(wsAlpha, 'ws-alpha-sibling'),
        );
        await expect(
          runManagedLocalServe({
            port: 0,
            managedOnly: true,
            workspace: ambiguous,
          }),
        ).rejects.toThrow(/ambiguous/u);
      }
      expect(mocks.resolveRuntime).not.toHaveBeenCalled();
      expect(mocks.openState).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();

      // Distinct sibling prefix and leading `..` folder names pass validation
      // and reach runtime resolution through the real pre-boot path.
      mocks.resolveRuntime.mockRejectedValueOnce(
        new Error('runtime-resolution-reached'),
      );
      await expect(
        runManagedLocalServe({
          port: 4170,
          workspace: [wsAlpha, wsSibling, wsDotDot],
        }),
      ).rejects.toThrow('runtime-resolution-reached');
      expect(mocks.resolveRuntime).toHaveBeenCalledTimes(1);
      expect(mocks.openState).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('forwards remote bind, TLS, custom token, multi-workspace, tuning, and approval mode while pinning Java and Harness to loopback', async () => {
    vi.stubEnv('QWEN_SERVER_TOKEN', 'env-override-token');
    const directory = await mkdtemp(path.join(os.tmpdir(), 'managed-fd-'));
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const children: ChildProcess[] = [];
    const state = sampleState();
    const certPath = path.join(directory, 'cert.pem');
    const keyPath = path.join(directory, 'key.pem');
    const wsPrimary = path.join(directory, 'ws-primary');
    const wsSecondary = path.join(directory, 'ws-secondary');
    await mkdir(path.join(directory, 'logs'));
    await mkdir(wsPrimary);
    await mkdir(wsSecondary);
    await Promise.all([
      writeFile(certPath, TEST_TLS_CERT),
      writeFile(keyPath, TEST_TLS_KEY),
    ]);
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.loadModels.mockReturnValue({
      models: [{ modelId: 'model-a', label: 'Model A' }],
      defaultModelId: 'model-a',
    });
    mocks.openState.mockResolvedValue({ state, directory, release });
    mocks.spawn.mockImplementation((_command, _args, options) => {
      const pid = 200_000 + children.length;
      const child = Object.assign(new EventEmitter(), {
        pid,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(() => {
          Object.assign(child, { signalCode: 'SIGTERM' });
          child.emit('exit', null, 'SIGTERM');
          return true;
        }),
      }) as unknown as ChildProcess;
      if (children.length === 0) {
        const runtimeDir = (options as { env?: NodeJS.ProcessEnv } | undefined)
          ?.env?.['QWEN_RUNTIME_DIR'];
        if (runtimeDir) {
          mkdirSync(runtimeDir, { recursive: true });
          writeFileSync(
            path.join(runtimeDir, HOSTED_HARNESS_HEALTH_FILENAME),
            JSON.stringify({
              format: HOSTED_HARNESS_HEALTH_FORMAT,
              pid,
              instanceId: 'managed-local',
              bootId: '11111111-1111-4111-8111-111111111111',
              state: 'ACCEPTING',
              pollStatus: 'ok',
              startedAt: Date.now(),
              lastPollAt: Date.now(),
              updatedAt: Date.now(),
            }),
          );
        }
      }
      children.push(child);
      return child;
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('ready'))
        .mockResolvedValueOnce(new Response('{}')),
    );
    mocks.startWeb.mockResolvedValue({
      url: 'https://0.0.0.0:8443',
      server: new EventEmitter(),
      close,
    });

    try {
      const handle = await runManagedLocalServe({
        port: 8443,
        hostname: '0.0.0.0',
        dataDirectory: directory,
        approvalMode: 'auto-edit',
        token: 'explicit-flag-token',
        tlsCert: certPath,
        tlsKey: keyPath,
        allowOrigins: ['https://app.example'],
        workspace: [wsPrimary, wsSecondary],
        eventRingSize: 4000,
        eventRingMaxBytes: 8 * 1024 * 1024,
        maxJournalEvents: 500,
        maxJournalBytes: 2 * 1024 * 1024,
        maxSessions: 32,
        maxTotalSessions: 64,
        maxSessionsPerChild: 4,
        memoryBudgetMb: 4096,
        initializeTimeoutMs: 20000,
        openaiLoggingDir: '/tmp/openai-logs',
      });

      expect(handle.url).toBe('https://0.0.0.0:8443');
      expect(handle.resolvedToken).toBe('explicit-flag-token');
      // Persisted state.publicToken must stay untouched when overridden.
      expect(state.publicToken).toBe('persisted-public-token');

      expect(mocks.startWeb).toHaveBeenCalledWith(
        expect.objectContaining({
          port: 8443,
          hostname: '0.0.0.0',
          mode: 'http-bridge',
          token: 'explicit-flag-token',
          requireAuth: true,
          serveWebShell: true,
          requireWebShell: true,
          tlsCert: certPath,
          tlsKey: keyPath,
          allowOrigins: ['https://app.example'],
          workspace: [wsPrimary, wsSecondary],
          eventRingSize: 4000,
          eventRingMaxBytes: 8 * 1024 * 1024,
          maxJournalEvents: 500,
          maxJournalBytes: 2 * 1024 * 1024,
          maxSessions: 32,
          maxTotalSessions: 64,
          maxSessionsPerChild: 4,
          memoryBudgetMb: 4096,
          initializeTimeoutMs: 20000,
          openaiLoggingDir: '/tmp/openai-logs',
        }),
        expect.objectContaining({
          installSignalHandlers: false,
          preheatBridge: false,
          managedLocalWeb: expect.objectContaining({
            javaUrl: 'http://127.0.0.1:5011',
            signingKey: 'private-signing-key',
          }),
        }),
      );

      expect(
        mocks.startWeb.mock.calls[0]![1].managedLocalWeb.workerManagement,
      ).toBeUndefined();

      // Harness remains pull-mode loopback with its private harnessToken.
      const harnessEnv = mocks.spawn.mock.calls[0]![2].env;
      expect(harnessEnv['QWEN_SERVER_TOKEN']).toBe('private-harness-token');
      expect(harnessEnv['QWEN_MANAGED_HARNESS_WORK_URL']).toBe(
        'http://127.0.0.1:5011',
      );
      expect(harnessEnv['QWEN_MANAGED_RUNTIME_BROKER_URL']).toBe(
        'http://127.0.0.1:5011',
      );

      // Java control plane remains loopback-only and does NOT auto-import --workspace.
      const javaEnv = mocks.spawn.mock.calls[1]![2].env;
      expect(javaEnv['SERVER_ADDRESS']).toBe('127.0.0.1');
      expect(javaEnv['QWEN_MANAGED_AGENT_SERVER_ADDRESS']).toBe('127.0.0.1');
      expect(javaEnv['QWEN_MANAGED_AGENT_APPROVAL_MODE']).toBe('auto-edit');
      expect(javaEnv['QWEN_MANAGED_AGENT_HARNESS_APPROVAL_MODE']).toBe(
        'auto-edit',
      );
      expect(javaEnv['QWEN_MANAGED_AGENT_WORKSPACE_CWD']).toBe(
        path.join(directory, 'legacy'),
      );
      expect(javaEnv['QWEN_SERVER_TOKEN']).toBeUndefined();

      expect(mocks.stdout.mock.calls.flat().join('\n')).toContain(
        'WebShell: https://0.0.0.0:8443/#token=explicit-flag-token',
      );

      await handle.close();
      expect(close).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('uses QWEN_SERVER_TOKEN when --token is omitted, falling back to persisted publicToken only when env is unset', async () => {
    vi.stubEnv('QWEN_SERVER_TOKEN', 'env-frontdoor-token');
    const directory = await mkdtemp(path.join(os.tmpdir(), 'managed-env-tok-'));
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const children: ChildProcess[] = [];
    const state = sampleState();
    await mkdir(path.join(directory, 'logs'));
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({ state, directory, release });
    mocks.spawn.mockImplementation((_command, _args, options) => {
      const pid = 210_000 + children.length;
      const child = Object.assign(new EventEmitter(), {
        pid,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(() => {
          Object.assign(child, { signalCode: 'SIGTERM' });
          child.emit('exit', null, 'SIGTERM');
          return true;
        }),
      }) as unknown as ChildProcess;
      if (children.length === 0) {
        const runtimeDir = (options as { env?: NodeJS.ProcessEnv } | undefined)
          ?.env?.['QWEN_RUNTIME_DIR'];
        if (runtimeDir) {
          mkdirSync(runtimeDir, { recursive: true });
          writeFileSync(
            path.join(runtimeDir, HOSTED_HARNESS_HEALTH_FILENAME),
            JSON.stringify({
              format: HOSTED_HARNESS_HEALTH_FORMAT,
              pid,
              instanceId: 'managed-local',
              bootId: '11111111-1111-4111-8111-111111111111',
              state: 'ACCEPTING',
              pollStatus: 'ok',
              startedAt: Date.now(),
              lastPollAt: Date.now(),
              updatedAt: Date.now(),
            }),
          );
        }
      }
      children.push(child);
      return child;
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('ready'))
        .mockResolvedValueOnce(new Response('{}')),
    );
    mocks.startWeb.mockResolvedValue({
      url: 'http://127.0.0.1:9001',
      server: new EventEmitter(),
      close,
    });

    try {
      const handle = await runManagedLocalServe({
        port: 0,
        dataDirectory: directory,
      });
      expect(handle.resolvedToken).toBe('env-frontdoor-token');
      expect(mocks.startWeb).toHaveBeenCalledWith(
        expect.objectContaining({
          token: 'env-frontdoor-token',
          requireAuth: true,
        }),
        expect.anything(),
      );
      await handle.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('passes -Dspring.aot.enabled=true for AOT-built server JARs and falls back when telemetry is enabled', async () => {
    const buildStoredZip = (
      entries: ReadonlyArray<{ name: string; content: string }>,
    ): Buffer => {
      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let offset = 0;
      for (const entry of entries) {
        const name = Buffer.from(entry.name, 'utf8');
        const data = Buffer.from(entry.content, 'utf8');
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt32LE(offset, 42);
        locals.push(local, name, data);
        centrals.push(central, name);
        offset += local.length + name.length + data.length;
      }
      const cd = Buffer.concat(centrals);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, cd, eocd]);
    };

    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-local-aot-launch-')),
    );
    const aotJar = path.join(directory, 'server.jar');
    await mkdir(path.join(directory, 'logs'));
    await writeFile(
      aotJar,
      buildStoredZip([
        {
          name: 'META-INF/MANIFEST.MF',
          content:
            'Manifest-Version: 1.0\r\nQwen-Managed-Local-Aot: true\r\n\r\n',
        },
        {
          name: 'BOOT-INF/classes/com/alibaba/qwen/code/managedagent/ManagedAgentServerApplication__ApplicationContextInitializer.class',
          content: 'aot',
        },
      ]),
    );

    const runScenario = async (
      telemetryEnabled: boolean,
    ): Promise<string[]> => {
      vi.unstubAllEnvs();
      stubWorkerGatewayEnv({ QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false' });
      for (const key of Object.keys(process.env)) {
        const canonical = key.replace(/[._-]/g, '').toUpperCase();
        if (
          canonical === 'QWENMANAGEDAGENTAOT' ||
          canonical === 'QWENMANAGEDAGENTTELEMETRYENABLED' ||
          canonical === 'QWENMANAGEDAGENTTELEMETRYMETRICSEXPORTENABLED'
        ) {
          vi.stubEnv(key, undefined);
        }
      }
      if (telemetryEnabled) {
        vi.stubEnv('QWEN_MANAGED_AGENT_TELEMETRY_ENABLED', 'true');
      }
      mocks.spawn.mockReset();
      mocks.openState.mockReset();
      mocks.resolveRuntime.mockReset();
      mocks.startWeb.mockReset();
      mocks.loadModels.mockReset();
      const close = vi.fn().mockResolvedValue(undefined);
      const release = vi.fn().mockResolvedValue(undefined);
      const children: ChildProcess[] = [];
      mocks.resolveRuntime.mockResolvedValue({
        java: '/package/jre/bin/java',
        serverJar: aotJar,
        cliEntry: '/package/cli.js',
      });
      mocks.loadModels.mockReturnValue({
        models: [],
        defaultModelId: undefined,
      });
      mocks.openState.mockResolvedValue({
        state: sampleState(),
        directory,
        release,
      });
      mocks.spawn.mockImplementation((_command, _args, options) => {
        const pid = 220_000 + children.length;
        const child = Object.assign(new EventEmitter(), {
          pid,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill: vi.fn(() => {
            Object.assign(child, { signalCode: 'SIGTERM' });
            child.emit('exit', null, 'SIGTERM');
            return true;
          }),
        }) as unknown as ChildProcess;
        if (children.length === 0) {
          const runtimeDir = (
            options as { env?: NodeJS.ProcessEnv } | undefined
          )?.env?.['QWEN_RUNTIME_DIR'];
          if (runtimeDir) {
            mkdirSync(runtimeDir, { recursive: true });
            writeFileSync(
              path.join(runtimeDir, HOSTED_HARNESS_HEALTH_FILENAME),
              JSON.stringify({
                format: HOSTED_HARNESS_HEALTH_FORMAT,
                pid,
                instanceId: 'managed-local',
                bootId: '11111111-1111-4111-8111-111111111111',
                state: 'ACCEPTING',
                pollStatus: 'ok',
                startedAt: Date.now(),
                lastPollAt: Date.now(),
                updatedAt: Date.now(),
              }),
            );
          }
        }
        children.push(child);
        return child;
      });
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(new Response('ready'))
          .mockResolvedValueOnce(new Response('{}')),
      );
      mocks.startWeb.mockResolvedValue({
        url: 'http://127.0.0.1:9002',
        server: new EventEmitter(),
        close,
      });
      const handle = await runManagedLocalServe({
        port: 0,
        dataDirectory: directory,
      });
      const javaArgs = mocks.spawn.mock.calls[1]?.[1] as string[];
      await handle.close();
      return javaArgs;
    };

    try {
      expect(await runScenario(false)).toEqual([
        '-Dspring.aot.enabled=true',
        '-jar',
        aotJar,
      ]);
      expect(await runScenario(true)).toEqual(['-jar', aotJar]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('wires external worker-gateway companion Java env/Spring JSON and live ops probe through runManagedLocalServe', async () => {
    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-local-gw-ext-')),
    );
    await mkdir(path.join(directory, 'logs'));
    stubWorkerGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'http://127.0.0.1:18880',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN: 'external-management',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_URL: 'http://127.0.0.1:18881',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN:
        'provider-token-valid-1234567890',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_ID: 'worker-gateway',
    });
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState(),
      directory,
      release,
    });
    installServeSpawnMocks();
    const { getHealthHits } = stubGatewayAwareFetch();
    mocks.startWeb.mockResolvedValue({
      url: 'http://127.0.0.1:9001',
      server: new EventEmitter(),
      close,
    });

    try {
      const handle = await runManagedLocalServe({
        port: 0,
        dataDirectory: directory,
      });
      const javaEnv = mocks.spawn.mock.calls.find(
        (call) =>
          (call[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env?.[
            'SPRING_APPLICATION_JSON'
          ],
      )?.[2]?.env as NodeJS.ProcessEnv;
      expect(
        javaEnv['QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED'],
      ).toBe('true');
      expect(
        javaEnv['QWEN_MANAGED_AGENT_EXTERNAL_OWNER_RECOVERY_ENABLED'],
      ).toBe('true');
      expect(javaEnv['QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_URL']).toBe(
        'http://127.0.0.1:18881',
      );
      expect(
        JSON.parse(javaEnv['SPRING_APPLICATION_JSON']!) as Record<
          string,
          unknown
        >,
      ).toMatchObject({
        'qwen.managed-agent.runtime-broker.external-workspace-companion-enabled': true,
        'qwen.managed-agent.runtime-broker.external-owner-recovery-enabled': true,
      });

      const managedLocalWeb = mocks.startWeb.mock.calls[0]?.[1] as {
        managedLocalWeb?: {
          localOps?: {
            probeWorkerGatewayStatus?: () => Promise<unknown>;
          };
        };
      };
      const probe =
        managedLocalWeb.managedLocalWeb?.localOps?.probeWorkerGatewayStatus;
      expect(probe).toBeTypeOf('function');
      const before = getHealthHits();
      expect(
        mocks.startWeb.mock.calls[0]![1].managedLocalWeb.workerManagement,
      ).toEqual({
        publicUrl: 'http://127.0.0.1:18880',
        managementToken: 'external-management',
        tenantId: 'local-id',
        actorId: 'local-user',
        authorized: expect.any(Function),
        java: {
          url: 'http://127.0.0.1:5011',
          internalUrl: 'http://127.0.0.1:5011',
          signingKey: 'private-signing-key',
          operatorToken: 'private-broker-token',
        },
      });
      await expect(probe!()).resolves.toMatchObject({
        enabled: true,
        mode: 'external',
        healthy: true,
        publicUrl: 'http://127.0.0.1:18880',
      });
      expect(getHealthHits()).toBe(before + 1);
      await handle.close();
      expect(close).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('wires external Shell opt-in into spawned Java env and Spring JSON and refuses yolo before spawning', async () => {
    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-local-gw-shell-')),
    );
    await mkdir(path.join(directory, 'logs'));
    stubWorkerGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'http://127.0.0.1:18880',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN: 'external-management',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_URL: 'http://127.0.0.1:18881',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN:
        'provider-token-valid-1234567890',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_ID: 'worker-gateway',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL: 'true',
    });
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState(),
      directory,
      release,
    });
    installServeSpawnMocks();
    stubGatewayAwareFetch();
    mocks.startWeb.mockResolvedValue({
      url: 'http://127.0.0.1:9001',
      server: new EventEmitter(),
      close,
    });

    try {
      const handle = await runManagedLocalServe({
        port: 0,
        dataDirectory: directory,
        approvalMode: 'default',
      });
      const javaEnv = mocks.spawn.mock.calls.find(
        (call) =>
          (call[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env?.[
            'SPRING_APPLICATION_JSON'
          ],
      )?.[2]?.env as NodeJS.ProcessEnv;
      expect(javaEnv).toBeDefined();
      expect(
        javaEnv['QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_SHELL_ENABLED'],
      ).toBe('true');
      expect(javaEnv['QWEN_MANAGED_AGENT_TOOL_PUBLICATION_ENABLED']).toBe(
        'true',
      );
      expect(javaEnv['QWEN_MANAGED_AGENT_OBJECT_STORAGE_ENABLED']).toBe(
        'false',
      );
      const springJson = JSON.parse(
        javaEnv['SPRING_APPLICATION_JSON']!,
      ) as Record<string, unknown>;
      expect(springJson).toMatchObject({
        'qwen.managed-agent.harness.external-workspace-shell-enabled': true,
        'qwen.managed-agent.runtime-broker.external-user-shell': false,
        'qwen.managed-agent.runtime-broker.external-web-terminal': false,
        'qwen.managed-agent.tool-publication.enabled': true,
        'qwen.managed-agent.object-storage.enabled': false,
      });
      expect(
        String(
          springJson['qwen.managed-agent.tool-publication.service-base-url'],
        ),
      ).toMatch(/^http:\/\/127\.0\.0\.1:/u);
      await handle.close();

      mocks.spawn.mockClear();
      mocks.openState.mockClear();
      await expect(
        runManagedLocalServe({
          port: 0,
          dataDirectory: directory,
          approvalMode: 'yolo' as unknown as 'default',
        }),
      ).rejects.toThrow(/yolo/u);
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.openState).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps a path-prefixed external gateway running but disables same-origin management', async () => {
    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-local-gw-prefix-')),
    );
    await mkdir(path.join(directory, 'logs'));
    stubWorkerGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'http://127.0.0.1:18880/qwen',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN:
        'external-management-secret',
    });
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState(),
      directory,
      release,
    });
    installServeSpawnMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/qwen/healthz')) {
          return Response.json({ ok: true });
        }
        if (url.endsWith('/actuator/health/readiness')) {
          return new Response('ready');
        }
        return Response.json({});
      }),
    );
    mocks.startWeb.mockResolvedValue({
      url: 'http://127.0.0.1:9001',
      server: new EventEmitter(),
      close,
    });
    try {
      const handle = await runManagedLocalServe({
        port: 0,
        dataDirectory: directory,
      });
      expect(
        mocks.startWeb.mock.calls[0]![1].managedLocalWeb.workerManagement,
      ).toBeUndefined();
      const warning = vi
        .mocked(writeStderrLine)
        .mock.calls.map(([message]) => message)
        .join('');
      expect(warning).toContain('same-origin Worker management is disabled');
      expect(warning).not.toContain('external-management-secret');
      await handle.close();
      expect(close).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('uses the Java internal listener for official spawn Java calls when channels are enabled', async () => {
    const entry = path.resolve(
      import.meta.dirname,
      '../../worker-gateway/dist/cli.js',
    );
    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-local-gw-channel-')),
    );
    await mkdir(path.join(directory, 'logs'));
    stubWorkerGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: entry,
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18780',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18781',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18782',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN:
        'provider-token-valid-1234567890',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN:
        'management-token-123456',
    });
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: { ...sampleState(), internalPort: 5012 },
      syncBundledGateway: vi.fn(),
      directory,
      release,
    });
    installServeSpawnMocks();
    stubGatewayAwareFetch();
    mocks.startWeb.mockResolvedValue({
      url: 'http://127.0.0.1:9001',
      server: new EventEmitter(),
      close,
    });

    try {
      const handle = await runManagedLocalServe({
        port: 0,
        dataDirectory: directory,
        channelSelection: { mode: 'all' },
      });
      const gateway = mocks.spawn.mock.calls.find(
        (call) => call[2].env.WORKER_GATEWAY_PUBLIC_PORT,
      )!;
      expect(gateway[2].env.WORKER_GATEWAY_JAVA_API_URL).toBe(
        'http://127.0.0.1:5012',
      );
      const web = mocks.startWeb.mock.calls[0]![1].managedLocalWeb;
      expect(web.workerManagement.java).toMatchObject({
        url: 'http://127.0.0.1:5011',
        internalUrl: 'http://127.0.0.1:5012',
      });
      await handle.close();
      expect(close).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('forwards backupConfigFile to the in-process legacy daemon in managed dual mode', async () => {
    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-backup-cfg-')),
    );
    try {
      await mkdir(path.join(directory, 'logs'));
      mocks.resolveRuntime.mockResolvedValue({
        java: '/package/java',
        serverJar: '/package/server.jar',
        cliEntry: '/package/cli.js',
      });
      mocks.loadModels.mockReturnValue({ models: [] });
      mocks.openState.mockResolvedValue({
        state: sampleState(),
        directory,
        release: vi.fn(),
      });
      installServeSpawnMocks();
      stubGatewayAwareFetch();
      const close = vi.fn(async () => {});
      mocks.startWeb.mockResolvedValue({
        url: 'http://127.0.0.1:9001',
        server: new EventEmitter(),
        close,
      });
      const handle = await runManagedLocalServe(
        { port: 0, dataDirectory: directory },
        { backupConfigFile: '/private/schedule.json' },
      );
      expect(mocks.startWeb.mock.calls[0]?.[1]).toMatchObject({
        backupConfigFile: '/private/schedule.json',
        managedLocalWeb: { dataDirectory: directory },
      });
      await handle.close();
      expect(close).toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('warns without disabling external HTTP management tokens silently', async () => {
    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-local-gw-insecure-')),
    );
    await mkdir(path.join(directory, 'logs'));
    stubWorkerGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'http://192.0.2.1:18880',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN:
        'external-management-secret',
    });
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState(),
      directory,
      release,
    });
    installServeSpawnMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true })),
    );
    mocks.startWeb.mockResolvedValue({
      url: 'http://127.0.0.1:9001',
      server: new EventEmitter(),
      close,
    });
    try {
      const handle = await runManagedLocalServe({
        port: 0,
        dataDirectory: directory,
      });
      expect(
        mocks.startWeb.mock.calls[0]![1].managedLocalWeb.workerManagement,
      ).toBeUndefined();
      const warning = vi
        .mocked(writeStderrLine)
        .mock.calls.map(([message]) => message)
        .join('');
      expect(warning).toContain('same-origin Worker management is disabled');
      expect(warning).not.toContain('external-management-secret');
      await handle.close();
      expect(close).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not warn about unsupported management when the gateway is disabled', async () => {
    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-local-gw-off-')),
    );
    await mkdir(path.join(directory, 'logs'));
    stubWorkerGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN:
        'stale-management-secret',
    });
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState(),
      directory,
      release,
    });
    installServeSpawnMocks();
    stubGatewayAwareFetch();
    mocks.startWeb.mockResolvedValue({
      url: 'http://127.0.0.1:9001',
      server: new EventEmitter(),
      close,
    });
    try {
      const handle = await runManagedLocalServe({
        port: 0,
        dataDirectory: directory,
      });
      expect(
        mocks.startWeb.mock.calls[0]![1].managedLocalWeb.workerManagement,
      ).toBeUndefined();
      const warning = vi
        .mocked(writeStderrLine)
        .mock.calls.map(([message]) => message)
        .join('');
      expect(warning).not.toContain(
        'same-origin Worker management is disabled',
      );
      expect(warning).not.toContain('stale-management-secret');
      await handle.close();
      expect(close).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  const spawnCases = [
    'official',
    'official-default',
    'official-interrupted',
    'custom',
    'custom-no-token',
  ];
  it.each(spawnCases)('wires %s spawn worker-gateway', async (scenario) => {
    vi.stubEnv('NODE_OPTIONS', '--trace-warnings');
    // The implicit default is decided by true absence of the profile key; an
    // operator shell exporting trusted-local would otherwise disable it.
    vi.stubEnv('QWEN_MANAGED_AGENT_SECURITY_PROFILE', undefined);
    const officialEntry = await realpath(
      path.resolve(import.meta.dirname, '../../worker-gateway/dist/cli.js'),
    );
    const isOfficial = scenario.startsWith('official');
    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-local-gw-spawn-')),
    );
    await mkdir(path.join(directory, 'logs'));
    stubWorkerGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY:
        scenario === 'official-default' ? '' : 'true',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY:
        scenario === 'official-default'
          ? ''
          : isOfficial
            ? officialEntry
            : process.execPath,
      ...(scenario === 'official-default'
        ? {}
        : {
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18780',
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18781',
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18782',
          }),
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN:
        'provider-token-valid-1234567890',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN:
        scenario === 'official-default' || scenario === 'custom-no-token'
          ? ''
          : 'management-token-123456',
    });
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    const syncBundledGateway = vi.fn();
    mocks.openState.mockResolvedValue({
      syncBundledGateway,
      state:
        scenario === 'official-default'
          ? {
              ...sampleState(),
              workerGatewayPorts: {
                publicPort: 18780,
                providerPort: 18781,
                proxyPort: 18782,
              },
            }
          : sampleState(),
      directory,
      release,
    });
    const { children, getWorkerGatewayChild } = installServeSpawnMocks();
    const { getHealthHits } = stubGatewayAwareFetch();
    mocks.startWeb.mockResolvedValue({
      url: 'http://127.0.0.1:9001',
      server: new EventEmitter(),
      close,
    });

    try {
      if (scenario === 'official') {
        vi.stubEnv('SYSTEMROOT', 'C:\\Windows-upper-probe');
      }
      if (scenario === 'official-interrupted') {
        const saved = vi.fn();
        syncBundledGateway.mockImplementationOnce(async () => {
          process.emit('SIGTERM');
          await new Promise<void>((resolve) => setImmediate(resolve));
          saved();
        });
        await expect(
          runManagedLocalServe({ port: 0, dataDirectory: directory }),
        ).rejects.toThrow('Managed startup interrupted');
        expect(saved).toHaveBeenCalledBefore(release);
        expect(release).toHaveBeenCalledOnce();
        expect(mocks.startWeb).not.toHaveBeenCalled();
        // The ordering exists so no child outlives the state lock: the spawned
        // gateway (three ports + sqlite) must be stopped before release.
        const workerGatewayChild = getWorkerGatewayChild();
        expect(workerGatewayChild).toBeDefined();
        expect(workerGatewayChild!.kill).toHaveBeenCalledBefore(release);
        for (const child of children) {
          expect(child.kill).toHaveBeenCalledBefore(release);
        }
        return;
      }
      const handle = await runManagedLocalServe({
        port: 0,
        dataDirectory: directory,
      });
      if (scenario === 'official-default') {
        expect(mocks.openState).toHaveBeenCalledWith(
          directory,
          expect.objectContaining({
            gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
          }),
        );
      }
      const javaEnv = mocks.spawn.mock.calls.find(
        (call) =>
          (call[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env?.[
            'SPRING_APPLICATION_JSON'
          ],
      )?.[2]?.env as NodeJS.ProcessEnv;
      expect(
        javaEnv['QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED'],
      ).toBe('true');
      expect(
        javaEnv['QWEN_MANAGED_AGENT_EXTERNAL_OWNER_RECOVERY_ENABLED'],
      ).toBe('true');
      expect(javaEnv['QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_URL']).toBe(
        'http://127.0.0.1:18781',
      );
      expect(
        JSON.parse(javaEnv['SPRING_APPLICATION_JSON']!) as Record<
          string,
          unknown
        >,
      ).toMatchObject({
        'qwen.managed-agent.runtime-broker.external-workspace-companion-enabled': true,
        'qwen.managed-agent.runtime-broker.external-owner-recovery-enabled': true,
      });
      for (const call of mocks.spawn.mock.calls) {
        const childEnv = (call[2] as { env?: NodeJS.ProcessEnv } | undefined)
          ?.env;
        expect(
          childEnv?.['QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN'],
        ).toBeUndefined();
        expect(
          childEnv?.['QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN'],
        ).toBeUndefined();
      }

      const managedLocalWeb = mocks.startWeb.mock.calls[0]?.[1] as {
        managedLocalWeb?: {
          localOps?: {
            probeWorkerGatewayStatus?: () => Promise<unknown>;
          };
        };
      };
      const probe =
        managedLocalWeb.managedLocalWeb?.localOps?.probeWorkerGatewayStatus;
      expect(probe).toBeTypeOf('function');
      const before = getHealthHits();
      await expect(probe!()).resolves.toMatchObject({
        enabled: true,
        mode: 'spawn',
        healthy: true,
        publicUrl: 'http://127.0.0.1:18780',
      });
      expect(getHealthHits()).toBe(before + 1);

      const gateway = mocks.spawn.mock.calls.find(
        (call) => call[2].env.WORKER_GATEWAY_PUBLIC_PORT,
      )!;
      const web = mocks.startWeb.mock.calls[0]![1].managedLocalWeb;
      const broker = web.personalWorker.controller['broker'];
      if (isOfficial) {
        expect(syncBundledGateway).toHaveBeenCalledWith(
          'http://127.0.0.1:18780',
          web.personalWorker.controller,
          expect.any(Function),
        );
        expect(syncBundledGateway).toHaveBeenCalledBefore(mocks.startWeb);
        expect(broker).toMatchObject({
          internalUrl: 'http://127.0.0.1:5011',
          harnessToken: sampleState().harnessToken,
        });
        expect(broker.isAlive()).toBe(true);
        expect(gateway[2].env.WORKER_GATEWAY_JAVA_API_URL).toBe(
          'http://127.0.0.1:5011',
        );
        expect(gateway[2].env.WORKER_GATEWAY_JAVA_OPERATOR_TOKEN).toBe(
          sampleState().brokerToken,
        );
        expect(gateway[2].env.NODE_OPTIONS).toBeUndefined();
        if (scenario === 'official') {
          expect(gateway[2].env.SystemRoot).toBe('C:\\Windows-upper-probe');
        }
        expect(gateway[1]).toEqual([officialEntry]);
        const expectedManagementToken =
          scenario === 'official'
            ? 'management-token-123456'
            : gateway[2].env.WORKER_GATEWAY_MANAGEMENT_TOKEN;
        if (scenario === 'official-default') {
          expect(expectedManagementToken).toMatch(/^wg_mgmt_[0-9a-f]{48}$/);
        }
        const authorized = (token: string) =>
          web.workerManagement.authorized({
            socket: {},
            headers: { authorization: `Bearer ${token}` },
          });
        expect(authorized(handle.resolvedToken)).toBe(true);
        expect(authorized(expectedManagementToken)).toBe(false);
        expect(web.workerManagement).toEqual({
          publicUrl: 'http://127.0.0.1:18780',
          managementToken: expectedManagementToken,
          isAlive: expect.any(Function),
          tenantId: 'local-id',
          actorId: 'local-user',
          authorized: expect.any(Function),
          java: {
            url: 'http://127.0.0.1:5011',
            internalUrl: 'http://127.0.0.1:5011',
            signingKey: 'private-signing-key',
            operatorToken: 'private-broker-token',
          },
        });
        const warnings = vi
          .mocked(writeStderrLine)
          .mock.calls.map(([message]) => message)
          .join('');
        expect(warnings).not.toContain(
          'same-origin Worker management is disabled',
        );
      } else {
        expect(syncBundledGateway).not.toHaveBeenCalled();
        expect(broker).toBeUndefined();
        expect(
          gateway[2].env.WORKER_GATEWAY_JAVA_OPERATOR_TOKEN,
        ).toBeUndefined();
        expect(gateway[2].env.WORKER_GATEWAY_JAVA_API_URL).toBeUndefined();
        if (scenario === 'custom-no-token') {
          expect(
            gateway[2].env.WORKER_GATEWAY_MANAGEMENT_TOKEN,
          ).toBeUndefined();
        }
        expect(web.workerManagement).toBeUndefined();
        const warnings = vi
          .mocked(writeStderrLine)
          .mock.calls.map(([message]) => message)
          .join('');
        expect(
          warnings.includes('same-origin Worker management is disabled'),
        ).toBe(scenario === 'custom');
      }
      const workerGatewayChild = getWorkerGatewayChild();
      expect(workerGatewayChild).toBeDefined();
      await handle.close();
      if (isOfficial) expect(broker.isAlive()).toBe(false);
      expect(
        workerGatewayChild!.kill as unknown as ReturnType<typeof vi.fn>,
      ).toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
