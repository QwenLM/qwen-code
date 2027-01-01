/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS } from './managed-local-worker-gateway.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import {
  managedLocalJavaEnvironment,
  resolveManagedLocalTenantId,
  runManagedLocalServe,
} from './managed-local-serve.js';
import type { ManagedLocalState } from './managed-local-state.js';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  openState: vi.fn(),
  resetStorage: vi.fn(),
  signedManagedHeaders: vi.fn(
    (_input: {
      method: string;
      path: string;
      tenantId: string;
      actorId: string;
    }) => ({}),
  ),
  startWeb: vi.fn(),
  startGateway: vi.fn(),
  validateWorkspace: vi.fn(),
  stdout: vi.fn(),
  stderr: vi.fn(),
  loadModels: vi.fn(),
  resolveDatabase: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('./managed-local-database.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-local-database.js')>();
  mocks.resolveDatabase.mockImplementation(
    actual.resolveManagedLocalDatabaseConfig,
  );
  return {
    ...actual,
    resolveManagedLocalDatabaseConfig: mocks.resolveDatabase,
  };
});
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
  readManagedLocalStateFile: vi.fn(async () => undefined),
  resolveManagedLocalStateDirectory: (directory?: string) =>
    directory ?? '/tmp/managed-local-default',
  resetManagedLocalStorageBeforeStartup: mocks.resetStorage,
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
vi.mock('./run-qwen-serve.js', () => ({
  prewarmServeRuntimeModules: vi.fn(),
  runQwenServe: mocks.startWeb,
}));
vi.mock('./serve-option-validation.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./serve-option-validation.js')>();
  return {
    ...actual,
    validateAndCanonicalizeWorkspaceInput: (raw: string) => {
      mocks.validateWorkspace(raw);
      return actual.validateAndCanonicalizeWorkspaceInput(raw);
    },
  };
});
vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: () => '/package/web-shell',
}));
vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: mocks.stderr,
  writeStderrLineSafe: mocks.stderr,
}));

describe('Managed local service environment', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('pins local boundaries and keeps independent durable credentials out of argv', () => {
    vi.stubEnv('SPRING_DATASOURCE_URL', 'jdbc:mysql://foreign/database');
    vi.stubEnv('QWEN_MANAGED_AGENT_AUTH_MODE', 'off');
    vi.stubEnv('QWEN_MANAGED_AGENT_RUNTIME_SSH_ENABLED', 'true');
    vi.stubEnv('QWEN_MANAGED_AGENT_TELEMETRY_ENABLED', 'true');
    vi.stubEnv(
      'QWEN_MANAGED_AGENT_TELEMETRY_OTLP_ENDPOINT',
      'http://127.0.0.1:4318',
    );
    vi.stubEnv('QWEN_SERVER_TOKEN', 'foreign-token');
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'local-id',
      publicToken: 'public',
      harnessToken: 'harness',
      brokerToken: 'broker',
      signingKey: 'signing',
      writerBindingKey: 'writer',
      runtimeCredentialKey: 'runtime-key',
      capabilityDigest: 'sha256:digest',
      javaPort: 5011,
      harnessPort: 5012,
    };
    const models = [{ modelId: 'a,comma-model', label: 'Local model' }];
    const environment = managedLocalJavaEnvironment(
      state,
      '/private/data',
      {
        java: '/package/jre/bin/java',
        serverJar: '/package/server.jar',
        cliEntry: '/package/cli.js',
      },
      models,
    );
    expect(JSON.parse(environment['SPRING_APPLICATION_JSON']!)).toEqual({
      'server.address': '127.0.0.1',
      'server.port': '5011',
      'qwen.managed-agent.harness.approval-mode': 'default',
      'qwen.managed-agent.runtime-broker.session-worktrees-enabled':
        process.platform !== 'win32',
      'qwen.managed-agent.runtime-broker.local-github-auth-enabled': true,
      'qwen.managed-agent.runtime-broker.tool-measurements': true,
      'qwen.managed-agent.runtime-broker.web-terminal': true,
      'qwen.managed-agent.runtime-broker.external-user-shell': false,
      'qwen.managed-agent.runtime-broker.external-web-terminal': false,
      'qwen.managed-agent.telemetry.session-component-timings-enabled': true,
      'qwen.managed-agent.model-catalog': models,
      'qwen.managed-agent.definition-models': ['a,comma-model'],
      'qwen.managed-agent.definition-tool-profiles': [
        'hosted-workspace-shell/1',
      ],
    });
    expect(environment['SPRING_DATASOURCE_URL']).toBeUndefined();
    expect(
      environment['QWEN_MANAGED_AGENT_RUNTIME_SSH_ENABLED'],
    ).toBeUndefined();
    expect(environment['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(environment['SPRING_PROFILES_ACTIVE']).toBe('managed-local');
    expect(environment['QWEN_MANAGED_AGENT_AUTH_MODE']).toBe('signed');
    expect(environment['QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY']).toBe('signing');
    expect(
      environment['QWEN_MANAGED_AGENT_LOCAL_DIRECTORY_IMPORT_ENABLED'],
    ).toBe('true');
    expect(environment['QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY']).toBe(
      'writer',
    );
    expect(environment['QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL']).toBe(
      'http://127.0.0.1:5011',
    );
    expect(
      environment['QWEN_MANAGED_AGENT_RUNTIME_BROKER_HOST'],
    ).toBeUndefined();
    expect(
      environment['QWEN_MANAGED_AGENT_RUNTIME_BROKER_PORT'],
    ).toBeUndefined();
    expect(environment['QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN']).toBe(
      'broker',
    );
    expect(environment['QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY']).toBe(
      'runtime-key',
    );
    expect(environment['QWEN_MANAGED_AGENT_HARNESS_BASE_URL']).toBeUndefined();
    expect(environment['QWEN_MANAGED_AGENT_HARNESS_TOKEN']).toBe('harness');
    expect(
      environment['QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY'],
    ).toBe('false');
    expect(environment['QWEN_MANAGED_AGENT_APPROVAL_MODE']).toBe('default');
    expect(environment['QWEN_HOME']).toBe(
      path.join('/private/data', 'worker-home'),
    );
    expect(environment['QWEN_MANAGED_AGENT_RUNTIME_WORKER_ENTRY']).toBe(
      '/package/cli.js',
    );
    expect(environment['QWEN_MANAGED_AGENT_TELEMETRY_ENABLED']).toBe('true');
    expect(environment['QWEN_MANAGED_AGENT_TELEMETRY_OTLP_ENDPOINT']).toBe(
      'http://127.0.0.1:4318',
    );
    expect(environment['GIT_CEILING_DIRECTORIES']).toBe('/private/data');
  });

  it('merges the managed data directory into existing GIT_CEILING_DIRECTORIES without duplicates', () => {
    vi.stubEnv(
      'GIT_CEILING_DIRECTORIES',
      `/existing/ceiling${path.delimiter}/private/data`,
    );
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'local-id',
      publicToken: 'public',
      harnessToken: 'harness',
      brokerToken: 'broker',
      signingKey: 'signing',
      writerBindingKey: 'writer',
      runtimeCredentialKey: 'runtime-key',
      capabilityDigest: 'sha256:digest',
      javaPort: 5011,
      harnessPort: 5012,
    };
    const environment = managedLocalJavaEnvironment(state, '/private/data', {
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    expect(environment['GIT_CEILING_DIRECTORIES']).toBe(
      `/existing/ceiling${path.delimiter}/private/data`,
    );
  });

  it('preserves an empty GIT_CEILING_DIRECTORIES entry that disables symlink resolution', () => {
    vi.stubEnv('GIT_CEILING_DIRECTORIES', `${path.delimiter}/slow/nfs/mount`);
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'local-id',
      publicToken: 'public',
      harnessToken: 'harness',
      brokerToken: 'broker',
      signingKey: 'signing',
      writerBindingKey: 'writer',
      runtimeCredentialKey: 'runtime-key',
      capabilityDigest: 'sha256:digest',
      javaPort: 5011,
      harnessPort: 5012,
    };
    const environment = managedLocalJavaEnvironment(state, '/private/data', {
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    expect(environment['GIT_CEILING_DIRECTORIES']).toBe(
      `${path.delimiter}/slow/nfs/mount${path.delimiter}/private/data`,
    );
  });

  it('preserves trailing spaces in the managed data directory ceiling entry', () => {
    vi.stubEnv('GIT_CEILING_DIRECTORIES', '');
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'local-id',
      publicToken: 'public',
      harnessToken: 'harness',
      brokerToken: 'broker',
      signingKey: 'signing',
      writerBindingKey: 'writer',
      runtimeCredentialKey: 'runtime-key',
      capabilityDigest: 'sha256:digest',
      javaPort: 5011,
      harnessPort: 5012,
    };
    const environment = managedLocalJavaEnvironment(state, '/private/data ', {
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    expect(environment['GIT_CEILING_DIRECTORIES']).toBe('/private/data ');
  });

  it('rejects a managed data directory containing the path list delimiter', () => {
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'local-id',
      publicToken: 'public',
      harnessToken: 'harness',
      brokerToken: 'broker',
      signingKey: 'signing',
      writerBindingKey: 'writer',
      runtimeCredentialKey: 'runtime-key',
      capabilityDigest: 'sha256:digest',
      javaPort: 5011,
      harnessPort: 5012,
    };
    expect(() =>
      managedLocalJavaEnvironment(
        state,
        `/private/data${path.delimiter}backup`,
        {
          java: '/package/jre/bin/java',
          serverJar: '/package/server.jar',
          cliEntry: '/package/cli.js',
        },
      ),
    ).toThrow(/cannot contain/u);
  });
});

describe('Managed local startup supervision', () => {
  beforeEach(() => {
    for (const key of Object.values(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS)) {
      vi.stubEnv(key, '');
    }
    vi.stubEnv(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled, 'false');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    {
      interruption: 'child exit',
      defaultModelId: undefined,
      lifecycle: undefined,
    },
    {
      interruption: 'termination signal',
      defaultModelId: 'model-b',
      lifecycle: '',
    },
    {
      interruption: 'child exit',
      defaultModelId: 'model-b',
      lifecycle: 'hosted-workspace-mcp/1',
    },
  ])(
    'closes a listener created after $interruption with lifecycle=$lifecycle',
    async ({ interruption, defaultModelId, lifecycle }) => {
      vi.stubEnv('QWEN_HOSTED_LIFECYCLE_V2_PROFILES', lifecycle);
      const directory = await mkdtemp(path.join(os.tmpdir(), 'managed-start-'));
      const release = vi.fn(async () => {});
      const close = vi.fn(async () => {});
      const children: ChildProcess[] = [];
      const killOrder: number[] = [];
      const state = {
        installationId: 'installation',
        publicToken: 'public',
        harnessToken: 'harness',
        brokerToken: 'broker',
        signingKey: 'signing',
        writerBindingKey: 'writer',
        runtimeCredentialKey: 'runtime-key',
        capabilityDigest: `sha256:${'a'.repeat(64)}`,
        javaPort: 5011,
        harnessPort: 5012,
      };
      const models = [{ modelId: 'model-b', label: 'Model B' }];
      const modelPresets = [
        { agentId: 'qwen-code', modelId: 'model-b', label: 'Model B' },
      ];
      mocks.loadModels.mockReturnValue({ models, defaultModelId });
      await mkdir(path.join(directory, 'logs'));
      mocks.spawn.mockClear();
      mocks.stdout.mockClear();
      mocks.stderr.mockClear();
      mocks.signedManagedHeaders.mockClear();
      mocks.openState.mockClear();
      const markStartupReady = vi.fn(async () => ({
        schemaVersion: 1 as const,
      }));
      mocks.openState.mockResolvedValue({
        state,
        directory,
        ambientGitAncestors: ['/ambient-home'],
        storageBackup: {
          backupCreated: true,
          backupPath: path.join(directory, 'backups', 'pre-upgrade-ok'),
          prunedBackups: ['pre-upgrade-old-1'],
        },
        markStartupReady,
        release,
      });
      mocks.spawn.mockImplementation((_command, _args, options) => {
        const index = children.length;
        const pid = 123_456 + index;
        const child = Object.assign(new EventEmitter(), {
          pid,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill: vi.fn(() => {
            killOrder.push(index);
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
      mocks.startWeb.mockImplementation(async () => {
        if (interruption === 'child exit') {
          Object.assign(children[1], { exitCode: 1 });
          children[1].emit('exit', 1, null);
        } else {
          process.emit('SIGTERM');
        }
        return {
          url: 'http://127.0.0.1:9000',
          server: new EventEmitter(),
          close,
        };
      });
      try {
        await expect(runManagedLocalServe({ port: 0 })).rejects.toThrow(
          /server exited|startup interrupted/u,
        );
        expect(close).toHaveBeenCalled();
        expect(release).toHaveBeenCalledOnce();
        expect(mocks.openState).toHaveBeenCalledWith(undefined, {
          serverJarPath: '/package/server.jar',
          runtimeFingerprint: `sha256:${'f'.repeat(64)}`,
        });
        expect(markStartupReady).toHaveBeenCalledTimes(1);
        expect(mocks.stdout.mock.calls.flat().join('\n')).toContain(
          'Pruned old pre-upgrade H2 backup(s): pre-upgrade-old-1',
        );
        expect(mocks.stdout.mock.calls.flat().join('\n')).toContain(
          `Detected ambient Git metadata at ${path.join('/ambient-home', '.git')}; isolated Managed data with .gitignore and GIT_CEILING_DIRECTORIES.`,
        );
        const harnessSpawnOptions = mocks.spawn.mock.calls[0]?.[2] as
          | { env?: NodeJS.ProcessEnv }
          | undefined;
        expect(
          harnessSpawnOptions?.env?.['GIT_CEILING_DIRECTORIES']?.split(
            path.delimiter,
          ),
        ).toContain(directory);
        expect(
          harnessSpawnOptions?.env?.['QWEN_MANAGED_LOCAL_TELEMETRY_DIR'],
        ).toBe(path.join(directory, 'telemetry', 'sessions'));
        expect(mocks.startWeb).toHaveBeenCalledWith(
          expect.objectContaining({
            workspace: process.cwd(),
            requireAuth: true,
            token: state.publicToken,
            requireWebShell: true,
          }),
          expect.objectContaining({
            installSignalHandlers: false,
            preheatBridge: false,
            managedLocalWeb: expect.objectContaining({
              javaUrl: 'http://127.0.0.1:5011',
              tenantId: state.installationId,
              productScope: 'local:installation',
              approvalMode: 'default',
              dataDirectory: directory,
              localOps: expect.objectContaining({
                startedAt: expect.any(String),
                javaPid: children[1]!.pid,
                harnessPid: children[0]!.pid,
                harnessToken: state.harnessToken,
                // Ensured manifests are empty on a fresh data dir, so neither
                // bridge is active even though both manifest paths exist.
                runtimeInfo: expect.objectContaining({
                  mcpManifestActive: false,
                  hookManifestActive: false,
                }),
                redactedSecrets: expect.arrayContaining([
                  state.publicToken,
                  state.signingKey,
                  state.harnessToken,
                  state.brokerToken,
                  state.writerBindingKey,
                  state.runtimeCredentialKey,
                ]),
              }),
              modelPresets: defaultModelId
                ? modelPresets
                : [
                    { agentId: 'qwen-code', label: 'Server default model' },
                    ...modelPresets,
                  ],
            }),
          }),
        );
        expect(mocks.signedManagedHeaders).toHaveBeenCalledWith(
          expect.objectContaining({
            method: 'POST',
            path: '/api/agent/web-shell/v1/workspaces/create',
            tenantId: state.installationId,
            actorId: readFileSync(
              path.resolve(
                import.meta.dirname,
                '../../managed-agent-server/verification/src/test/resources/managed-local/actor-id.txt',
              ),
              'utf8',
            ).trim(),
          }),
        );
        expect(mocks.spawn.mock.calls[0]![1]).not.toContain('--hostname');
        expect(mocks.spawn.mock.calls[0]![1]).not.toContain('--port');
        expect(
          mocks.spawn.mock.calls[0]![2].env.QWEN_HOSTED_HARNESS_INSTANCE_ID,
        ).toBe('managed-local');
        expect(
          mocks.spawn.mock.calls[0]![2].env.QWEN_MANAGED_HARNESS_WORK_URL,
        ).toBe('http://127.0.0.1:5011');
        expect(
          mocks.spawn.mock.calls[0]![2].env.QWEN_MANAGED_RUNTIME_BROKER_URL,
        ).toBe('http://127.0.0.1:5011');
        expect(mocks.spawn.mock.calls[0]![2].env.OTEL_SERVICE_NAME).toBe(
          'qwen-hosted-harness',
        );
        expect(
          JSON.parse(mocks.spawn.mock.calls[1]![2].env.SPRING_APPLICATION_JSON)[
            'qwen.managed-agent.model-catalog'
          ],
        ).toEqual(models);
        expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
        if (interruption === 'termination signal') {
          expect(killOrder).toEqual([0, 1]);
        }
        expect(mocks.stdout.mock.calls.flat().join('\n')).not.toContain(
          'WebShell:',
        );
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('surfaces structured schema mismatch diagnostics when Java control plane fails startup', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'managed-diag-'));
    const release = vi.fn(async () => {});
    const diagnoseJavaFailure = vi.fn(async () => ({
      kind: 'flyway-checksum-mismatch' as const,
      title: 'Local H2 database failed Flyway checksum validation',
      excerpt: 'Migration checksum mismatch for migration version 1',
      dataDirectory: directory,
      logPath: path.join(directory, 'logs', 'server.log'),
      backupPath: path.join(directory, 'backups', 'pre-upgrade-test'),
      recoverySteps: ['Restore backup'],
      formattedMessage:
        'Diagnosis [flyway-checksum-mismatch]: Local H2 database failed Flyway checksum validation.\n' +
        `Backup snapshot: ${path.join(directory, 'backups', 'pre-upgrade-test')}`,
    }));
    const markStartupReady = vi.fn(async () => ({ schemaVersion: 1 as const }));
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'install-diag',
      publicToken: 'p'.repeat(64),
      signingKey: 's'.repeat(64),
      harnessToken: 'h'.repeat(64),
      brokerToken: 'b'.repeat(64),
      writerBindingKey: 'w'.repeat(64),
      runtimeCredentialKey: Buffer.alloc(32, 3).toString('base64'),
      capabilityDigest: `sha256:${'c'.repeat(64)}`,
      javaPort: 45123,
      harnessPort: 45124,
    };
    try {
      await mkdir(path.join(directory, 'logs'), { recursive: true });
      await mkdir(path.join(directory, 'harness'), { recursive: true });
      mocks.stdout.mockClear();
      mocks.loadModels.mockReturnValue({ models: [] });
      mocks.openState.mockResolvedValue({
        state,
        directory,
        storageBackup: {
          backupCreated: true,
          backupPath: path.join(directory, 'backups', 'pre-upgrade-test'),
          backupReason: 'version-upgrade',
          prunedBackups: [],
        },
        diagnoseJavaFailure,
        markStartupReady,
        release,
      });
      let spawnCount = 0;
      mocks.spawn.mockImplementation(() => {
        spawnCount += 1;
        const child = Object.assign(new EventEmitter(), {
          pid: 9000 + spawnCount,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill: vi.fn(() => {
            Object.assign(child, { signalCode: 'SIGTERM' });
            child.emit('exit', null, 'SIGTERM');
            return true;
          }),
        }) as unknown as ChildProcess;
        if (spawnCount === 2) {
          queueMicrotask(() => {
            Object.assign(child, { exitCode: 1 });
            child.emit('exit', 1, null);
          });
        }
        return child;
      });
      await expect(runManagedLocalServe({ port: 4170 })).rejects.toThrow(
        /flyway-checksum-mismatch[\s\S]*pre-upgrade-test/,
      );
      expect(diagnoseJavaFailure).toHaveBeenCalledTimes(1);
      expect(diagnoseJavaFailure).toHaveBeenCalledWith(
        path.join(directory, 'logs', 'server.log'),
        0,
        expect.stringContaining('server exited (1)'),
      );
      expect(markStartupReady).not.toHaveBeenCalled();
      expect(mocks.stdout.mock.calls.flat().join('\n')).toContain(
        'Created pre-upgrade H2 backup:',
      );
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('continues serving when persisting readiness metadata fails after Java becomes ready', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-meta-warn-'),
    );
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const markStartupReady = vi.fn(async () => {
      throw Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      });
    });
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'install-warn',
      publicToken: 'p'.repeat(64),
      signingKey: 's'.repeat(64),
      harnessToken: 'h'.repeat(64),
      brokerToken: 'b'.repeat(64),
      writerBindingKey: 'w'.repeat(64),
      runtimeCredentialKey: Buffer.alloc(32, 4).toString('base64'),
      capabilityDigest: `sha256:${'d'.repeat(64)}`,
      javaPort: 45223,
      harnessPort: 45224,
    };
    const children: ChildProcess[] = [];
    try {
      await mkdir(path.join(directory, 'logs'), { recursive: true });
      mocks.stdout.mockClear();
      mocks.stderr.mockClear();
      mocks.loadModels.mockReturnValue({ models: [] });
      mocks.openState.mockResolvedValue({
        state,
        directory,
        storageBackup: { backupCreated: false, prunedBackups: [] },
        markStartupReady,
        release,
      });
      mocks.spawn.mockImplementation((_command, _args, options) => {
        const pid = 223_456 + children.length;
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
                bootId: '22222222-2222-4222-8222-222222222222',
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
        url: 'http://127.0.0.1:4170',
        server: new EventEmitter(),
        close,
      });

      const handle = await runManagedLocalServe({
        port: 4170,
        approvalMode: 'auto-edit',
      });
      expect(markStartupReady).toHaveBeenCalledTimes(1);
      expect(mocks.startWeb).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          managedLocalWeb: expect.objectContaining({
            approvalMode: 'auto-edit',
          }),
        }),
      );
      expect(mocks.stderr.mock.calls.flat().join('\n')).toContain(
        'failed to persist Managed local startup metadata',
      );
      await handle.close();
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails MySQL startup when persisting readiness metadata fails after Java becomes ready', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-mysql-meta-fail-'),
    );
    const release = vi.fn(async () => {});
    const markStartupReady = vi.fn(async () => {
      throw Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      });
    });
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'install-mysql-fail',
      publicToken: 'p'.repeat(64),
      signingKey: 's'.repeat(64),
      harnessToken: 'h'.repeat(64),
      brokerToken: 'b'.repeat(64),
      writerBindingKey: 'w'.repeat(64),
      runtimeCredentialKey: Buffer.alloc(32, 5).toString('base64'),
      capabilityDigest: `sha256:${'d'.repeat(64)}`,
      javaPort: 45233,
      harnessPort: 45234,
    };
    const children: ChildProcess[] = [];
    try {
      await mkdir(path.join(directory, 'logs'), { recursive: true });
      mocks.stderr.mockClear();
      mocks.startWeb.mockClear();
      mocks.loadModels.mockReturnValue({ models: [] });
      mocks.resolveDatabase.mockResolvedValueOnce({
        engine: 'mysql',
        url: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
        username: 'qwen_user',
        password: 'secret',
        displayTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
      });
      mocks.openState.mockResolvedValueOnce({
        state,
        directory,
        storageBackup: { backupCreated: false, prunedBackups: [] },
        markStartupReady,
        release,
      });
      mocks.spawn.mockImplementation(() => {
        const pid = 323_456 + children.length;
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
        children.push(child);
        return child;
      });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce(new Response('ready')),
      );

      await expect(
        runManagedLocalServe({
          port: 4171,
          databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
          databaseUsername: 'qwen_user',
          databasePassword: 'secret',
        }),
      ).rejects.toThrow(
        /Failed to persist Managed local MySQL startup metadata/u,
      );
      expect(markStartupReady).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
      expect(mocks.startWeb).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'derives a <=36-char Java/H2-safe tenantId from persisted UUID v4 state and keeps it stable across restarts',
    async () => {
      const { openManagedLocalState: realOpenManagedLocalState } =
        await vi.importActual<typeof import('./managed-local-state.js')>(
          './managed-local-state.js',
        );
      const directory = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-tenant-'),
      );
      const runWithPersistedState = async () => {
        const stateHandle = await realOpenManagedLocalState(directory);
        const children: ChildProcess[] = [];
        mocks.loadModels.mockReturnValue({ models: [], defaultModelId: null });
        mocks.stdout.mockClear();
        mocks.signedManagedHeaders.mockClear();
        mocks.startWeb.mockClear();
        mocks.openState.mockResolvedValueOnce(stateHandle);
        mocks.spawn.mockImplementation((_command, _args, options) => {
          const pid = 223_456 + children.length;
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
        mocks.startWeb.mockResolvedValueOnce({
          url: 'http://127.0.0.1:9001',
          server: new EventEmitter(),
          close: vi.fn(async () => {}),
        });
        const handle = await runManagedLocalServe({ port: 0 });
        try {
          const bootstrapCall = mocks.signedManagedHeaders.mock
            .calls[0]?.[0] as { tenantId: string } | undefined;
          const webOptions = mocks.startWeb.mock.calls[0]?.[1] as
            | { managedLocalWeb: { tenantId: string; productScope: string } }
            | undefined;
          return {
            installationId: stateHandle.state.installationId,
            resolvedTenantId: resolveManagedLocalTenantId(stateHandle.state),
            bootstrapTenantId: bootstrapCall?.tenantId,
            webTenantId: webOptions?.managedLocalWeb.tenantId,
            productScope: webOptions?.managedLocalWeb.productScope,
          };
        } finally {
          await handle.close();
        }
      };

      try {
        const first = await runWithPersistedState();
        const second = await runWithPersistedState();

        expect(first.installationId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        );
        expect(first.resolvedTenantId).toBe(first.installationId);
        expect(first.resolvedTenantId.length).toBeLessThanOrEqual(36);
        expect(first.resolvedTenantId).toMatch(/^[A-Za-z0-9._:-]{1,36}$/u);
        expect(first.bootstrapTenantId).toBe(first.resolvedTenantId);
        expect(first.webTenantId).toBe(first.resolvedTenantId);
        expect(first.productScope).toBe(`local:${first.installationId}`);

        expect(second.installationId).toBe(first.installationId);
        expect(second.resolvedTenantId).toBe(first.resolvedTenantId);
        expect(second.bootstrapTenantId).toBe(first.bootstrapTenantId);
        expect(second.webTenantId).toBe(first.webTenantId);
        expect(second.productScope).toBe(first.productScope);
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('injects MySQL SPRING_DATASOURCE_* into Java env, scrubs DB env from Harness, and redacts MySQL password', async () => {
    vi.stubEnv('SPRING_DATASOURCE_URL', 'jdbc:mysql://ambient:3306/wrong');
    vi.stubEnv('QWEN_MANAGED_LOCAL_DB_PASSWORD', 'ambient-db-secret');
    vi.stubEnv('MY_DB_SECRET_VAR', 'mysql-super-secret');
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: '44444444-4444-4444-8444-444444444444',
      publicToken: 'pub',
      signingKey: 'sig',
      harnessToken: 'hrn',
      brokerToken: 'brk',
      writerBindingKey: 'wrb',
      runtimeCredentialKey: 'rtc',
      capabilityDigest: 'sha256:cap',
      javaPort: 45123,
      harnessPort: 45124,
    };

    const h2Env = managedLocalJavaEnvironment(state, '/private/managed', {
      java: '/jre/bin/java',
      serverJar: '/runtime/server.jar',
      cliEntry: '/cli/index.js',
    });
    expect(h2Env['SPRING_DATASOURCE_URL']).toBeUndefined();
    expect(h2Env['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();
    expect(h2Env['MY_DB_SECRET_VAR']).toBe('mysql-super-secret');

    const mysqlDatabase = {
      engine: 'mysql' as const,
      url: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false',
      username: 'qwen_user',
      password: 'mysql-super-secret',
      displayTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
      passwordEnvName: 'MY_DB_SECRET_VAR',
      passwordSourceConfigured: true,
    };
    const mysqlEnv = managedLocalJavaEnvironment(
      state,
      '/private/managed',
      {
        java: '/jre/bin/java',
        serverJar: '/runtime/server.jar',
        cliEntry: '/cli/index.js',
      },
      [],
      'default',
      undefined,
      mysqlDatabase,
    );
    expect(mysqlEnv['SPRING_DATASOURCE_URL']).toBe(
      'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false',
    );
    expect(mysqlEnv['SPRING_DATASOURCE_DRIVER_CLASS_NAME']).toBe(
      'com.mysql.cj.jdbc.Driver',
    );
    expect(mysqlEnv['SPRING_DATASOURCE_USERNAME']).toBe('qwen_user');
    expect(mysqlEnv['SPRING_DATASOURCE_PASSWORD']).toBe('mysql-super-secret');
    expect(mysqlEnv['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();
    expect(mysqlEnv['MY_DB_SECRET_VAR']).toBeUndefined();

    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-local-mysql-serve-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    await mkdir(path.join(directory, 'harness'), { recursive: true });
    const release = vi.fn(async () => {});
    mocks.openState.mockReset();
    mocks.spawn.mockReset();
    mocks.startWeb.mockReset();
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValueOnce({
      directory,
      state,
      storageBackup: { backupCreated: false, prunedBackups: [] },
      markStartupReady: vi.fn(async () => {}),
      release,
    });
    let nextPid = 7000;
    mocks.spawn.mockImplementation(
      (_command: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
        const pid = nextPid++;
        const child = Object.assign(new EventEmitter(), {
          pid,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill: vi.fn(() => {
            child.exitCode = 0;
            child.emit('exit', 0, null);
            return true;
          }),
        });
        const typedChild = child as unknown as ChildProcess;
        if (args.includes('hosted-harness')) {
          const runtimeDir = opts.env['QWEN_RUNTIME_DIR'];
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
        return typedChild;
      },
    );
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('ready'))
        .mockResolvedValueOnce(new Response('{}')),
    );
    mocks.startWeb.mockResolvedValueOnce({
      url: 'http://127.0.0.1:9001',
      server: new EventEmitter(),
      close: vi.fn(async () => {}),
    });

    try {
      mocks.resolveDatabase.mockResolvedValueOnce(mysqlDatabase);
      const handle = await runManagedLocalServe({
        port: 0,
        databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
        databaseUsername: 'qwen_user',
        databasePassword: 'mysql-super-secret',
      });
      try {
        expect(mocks.resolveDatabase).toHaveBeenLastCalledWith({
          databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
          databaseUsername: 'qwen_user',
          databasePassword: 'mysql-super-secret',
          databasePasswordFile: undefined,
        });
        expect(mocks.openState).toHaveBeenCalledWith(
          undefined,
          expect.objectContaining({
            database: expect.objectContaining({
              engine: 'mysql',
              displayTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
            }),
            redactedSecrets: ['mysql-super-secret'],
          }),
        );
        const harnessSpawnEnv = mocks.spawn.mock.calls[0]?.[2]?.env as
          | NodeJS.ProcessEnv
          | undefined;
        const javaSpawnEnv = mocks.spawn.mock.calls[1]?.[2]?.env as
          | NodeJS.ProcessEnv
          | undefined;
        expect(
          harnessSpawnEnv?.['QWEN_MANAGED_LOCAL_DB_PASSWORD'],
        ).toBeUndefined();
        expect(harnessSpawnEnv?.['SPRING_DATASOURCE_URL']).toBeUndefined();
        expect(harnessSpawnEnv?.['MY_DB_SECRET_VAR']).toBeUndefined();
        expect(harnessSpawnEnv?.['QWEN_MANAGED_LOCAL_EXCLUDED_ENV_KEYS']).toBe(
          JSON.stringify({
            prefixes: ['QWEN_MANAGED_LOCAL_DB_', 'SPRING_DATASOURCE_'],
            names: ['MY_DB_SECRET_VAR'],
          }),
        );
        expect(javaSpawnEnv?.['MY_DB_SECRET_VAR']).toBeUndefined();
        expect(
          javaSpawnEnv?.['QWEN_MANAGED_LOCAL_EXCLUDED_ENV_KEYS'],
        ).toBeUndefined();
        expect(javaSpawnEnv?.['SPRING_DATASOURCE_URL']).toBe(
          'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false',
        );
        expect(javaSpawnEnv?.['SPRING_DATASOURCE_PASSWORD']).toBe(
          'mysql-super-secret',
        );
        const webOptions = mocks.startWeb.mock.calls[0]?.[1] as {
          managedLocalWeb: {
            localOps: {
              databaseEngine?: string;
              databaseTarget?: string;
              databasePasswordProtected?: boolean;
              redactedSecrets?: string[];
            };
          };
        };
        expect(webOptions.managedLocalWeb.localOps.databaseEngine).toBe(
          'mysql',
        );
        expect(webOptions.managedLocalWeb.localOps.databaseTarget).toBe(
          'mysql://127.0.0.1:3306/qwen_managed_agent',
        );
        expect(
          webOptions.managedLocalWeb.localOps.databasePasswordProtected,
        ).toBe(true);
        expect(webOptions.managedLocalWeb.localOps.redactedSecrets).toContain(
          'mysql-super-secret',
        );
        expect(process.env['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();
        expect(process.env['MY_DB_SECRET_VAR']).toBeUndefined();
        expect(process.env['SPRING_DATASOURCE_URL']).toBeUndefined();
      } finally {
        await handle.close();
      }
      expect(process.env['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBe(
        'ambient-db-secret',
      );
      expect(process.env['MY_DB_SECRET_VAR']).toBe('mysql-super-secret');
      expect(process.env['SPRING_DATASOURCE_URL']).toBe(
        'jdbc:mysql://ambient:3306/wrong',
      );
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('scrubs a lower-priority settings passwordEnv credential when a CLI password wins', async () => {
    vi.stubEnv('OLD_MYSQL_PASSWORD', 'old-settings-secret');
    vi.stubEnv('QWEN_MANAGED_LOCAL_DB_PASSWORD', 'ambient-db-secret');
    try {
      const actualDatabase = await vi.importActual<
        typeof import('./managed-local-database.js')
      >('./managed-local-database.js');
      const database = await actualDatabase.resolveManagedLocalDatabaseConfig(
        {
          databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
          databaseUsername: 'qwen_user',
          databasePassword: 'cli-wins-secret',
        },
        {
          env: process.env,
          readSettings: () => ({
            url: 'jdbc:mysql://127.0.0.1:3306/settings_db',
            username: 'settings_user',
            passwordEnv: 'OLD_MYSQL_PASSWORD',
          }),
        },
      );
      expect(database).toMatchObject({
        engine: 'mysql',
        password: 'cli-wins-secret',
        passwordEnvName: 'OLD_MYSQL_PASSWORD',
      });
      const state: ManagedLocalState = {
        schemaVersion: 1,
        installationId: '55555555-5555-4555-8555-555555555555',
        publicToken: 'pub',
        signingKey: 'sig',
        harnessToken: 'hrn',
        brokerToken: 'brk',
        writerBindingKey: 'wrb',
        runtimeCredentialKey: 'rtc',
        capabilityDigest: 'sha256:cap',
        javaPort: 45125,
        harnessPort: 45126,
      };
      const env = managedLocalJavaEnvironment(
        state,
        '/private/managed',
        {
          java: '/jre/bin/java',
          serverJar: '/runtime/server.jar',
          cliEntry: '/cli/index.js',
        },
        [],
        'default',
        undefined,
        database,
      );
      expect(env['OLD_MYSQL_PASSWORD']).toBeUndefined();
      expect(env['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();
      expect(env['SPRING_DATASOURCE_PASSWORD']).toBe('cli-wins-secret');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('checks all explicit Managed directories before starting children', async () => {
    mocks.spawn.mockClear();
    await expect(
      runManagedLocalServe({
        port: 0,
        managedOnly: true,
        workspace: [process.cwd(), 'relative'],
      }),
    ).rejects.toThrow(/absolute path/u);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(['none', 'interrupt', 'explicit'])('imports: %s', async (mode) => {
    const explicit = mode !== 'none';
    const directory = realpathSync.native(
      await mkdtemp(path.join(os.tmpdir(), 'managed-local-only-serve-')),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    await mkdir(path.join(directory, 'harness'), { recursive: true });
    const release = vi.fn(async () => {});
    const gatewayClose = vi.fn(async () => {});
    const children: ChildProcess[] = [];

    try {
      mocks.loadModels.mockReturnValue({ models: [], defaultModelId: null });
      mocks.stdout.mockClear();
      mocks.stderr.mockClear();
      mocks.startWeb.mockClear();
      mocks.startGateway.mockClear();
      mocks.validateWorkspace.mockClear();
      mocks.openState.mockResolvedValueOnce({
        directory,
        state: {
          schemaVersion: 1,
          installationId: '11111111-1111-4111-8111-111111111111',
          publicToken: 'state-public-token',
          harnessToken: 'harness-tok',
          brokerToken: 'broker-tok',
          signingKey: 'signing-key-0123456789abcdef0123456789',
          writerBindingKey: 'writer-key',
          runtimeCredentialKey: 'runtime-cred-key',
          capabilityDigest: 'sha256:digest',
          javaPort: 5011,
          harnessPort: 5012,
        } satisfies ManagedLocalState,
        release,
      });
      mocks.spawn.mockImplementation((_command, _args, options) => {
        const pid = 334_567 + children.length;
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
                bootId: '33333333-3333-4333-8333-333333333333',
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
      const request = vi
        .fn()
        .mockResolvedValueOnce(new Response('ready'))
        .mockResolvedValueOnce(new Response('{}'))
        .mockImplementation(async () =>
          Response.json({ workspaceId: 'imported' }),
        );
      vi.stubGlobal('fetch', request);
      mocks.startGateway.mockResolvedValueOnce({
        url: 'http://127.0.0.1:4199',
        port: 4199,
        server: new EventEmitter(),
        close: gatewayClose,
      });

      const a = path.join(directory, 'logs');
      const b = path.join(directory, 'harness');
      const options = {
        port: 4199,
        managedOnly: true,
        ...(explicit ? { workspace: [a, b, a] } : {}),
        token: 'explicit-frontdoor-token',
      };
      if (mode === 'interrupt') {
        const admit = vi.fn();
        vi.doMock('./managed-local-channels.js', () => {
          process.emit('SIGTERM');
          return { admitManagedLocalWorkspace: admit };
        });
        try {
          await expect(runManagedLocalServe(options)).rejects.toThrow(
            /startup interrupted/u,
          );
          expect(admit).not.toHaveBeenCalled();
          expect(mocks.startGateway).not.toHaveBeenCalled();
          expect(release).toHaveBeenCalledOnce();
        } finally {
          vi.doUnmock('./managed-local-channels.js');
          mocks.startGateway.mockReset();
        }
        return;
      }
      const handle = await runManagedLocalServe(options);

      expect(mocks.startWeb).not.toHaveBeenCalled();
      expect(mocks.validateWorkspace.mock.calls.flat()).toEqual(
        explicit ? [a, b, a] : [],
      );
      expect(
        request.mock.calls
          .slice(2)
          .map(([, init]) => JSON.parse(init.body.toString()).localPath),
      ).toEqual(explicit ? [a, b] : []);
      expect(mocks.startGateway).toHaveBeenCalledOnce();
      expect(mocks.startGateway.mock.calls[0]?.[0]).toMatchObject({
        managedOnlyWorkspaces: explicit ? [a, b] : [],
        port: 4199,
        hostname: '127.0.0.1',
        token: 'explicit-frontdoor-token',
        dataDirectory: directory,
        webShellDir: '/package/web-shell',
        managedLocalWeb: {
          javaUrl: 'http://127.0.0.1:5011',
          dataDirectory: directory,
          localOps: { javaPid: 334_568, harnessPid: 334_567 },
        },
      });
      const stdoutLines = mocks.stdout.mock.calls.flat().join('\n');
      expect(stdoutLines).toContain(
        'Mode: managed-only (no legacy local daemon)',
      );
      expect(stdoutLines).toContain(
        'WebShell: http://127.0.0.1:4199/#token=explicit-frontdoor-token',
      );
      expect(handle.url).toBe('http://127.0.0.1:4199');
      expect(handle.resolvedToken).toBe('explicit-frontdoor-token');

      await handle.close();
      expect(gatewayClose).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects --reset-local-storage under external MySQL before touching local storage', async () => {
    mocks.resetStorage.mockClear();
    mocks.openState.mockClear();
    await expect(
      runManagedLocalServe({
        port: 0,
        resetLocalStorage: true,
        databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen_managed',
        databaseUsername: 'qwen',
        databasePassword: 'secret',
      }),
    ).rejects.toThrow(
      /--reset-local-storage only applies to the embedded local H2 database/u,
    );
    expect(mocks.resetStorage).not.toHaveBeenCalled();
    expect(mocks.openState).not.toHaveBeenCalled();
  });

  it('runs resetManagedLocalStorageBeforeStartup before openManagedLocalState when resetLocalStorage is set', async () => {
    const callOrder: string[] = [];
    mocks.stdout.mockClear();
    mocks.resetStorage.mockReset().mockImplementation(async (dir?: string) => {
      callOrder.push(`reset:${dir ?? 'default'}`);
      return {
        directory: dir ?? '/tmp/managed-local',
        archivePath: '/tmp/managed-local/backups/archived-reset-20261221',
        archivedFiles: ['database/managed.mv.db', 'workspaces/'],
        databaseReset: true,
        workspacesReset: true,
      };
    });
    mocks.openState.mockReset().mockImplementation(async () => {
      callOrder.push('openState');
      throw new Error('stop after openState');
    });

    await expect(
      runManagedLocalServe({
        port: 0,
        dataDirectory: '/tmp/custom-managed-data',
        resetLocalStorage: true,
      }),
    ).rejects.toThrow('stop after openState');
    expect(callOrder).toEqual(['reset:/tmp/custom-managed-data', 'openState']);
    expect(mocks.stdout.mock.calls.flat().join('\n')).toContain(
      'Archived local database and workspaces to /tmp/managed-local/backups/archived-reset-20261221 (preserved state.json)',
    );
  });
});
