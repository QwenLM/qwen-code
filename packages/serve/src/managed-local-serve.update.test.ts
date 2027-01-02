/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS } from './managed-local-worker-gateway.js';
import {
  recordWorkspaceSourcedEnvKeys,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
import {
  readDaemonToken,
  removeDaemonToken,
  writeDaemonToken,
} from './daemon-discovery.js';
import {
  DAEMON_UPDATE_PROCESS_STARTED_AT_ENV,
  formatExecveProcessStartedAt,
} from './daemon-identity.js';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import { DELEGATION_ENV } from './managed-local-delegation-env.js';
import {
  managedLocalStandaloneArtifactName,
  runManagedLocalServe,
} from './managed-local-serve.js';
import { resetServeHost, setServeHost } from './host.js';
import type { ManagedLocalState } from './managed-local-state.js';
import type { ManagedLocalRuntimeSource } from './managed-local-runtime.js';
import { WorktreeRetentionFlushError } from './server/workspace-shutdown.js';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  openState: vi.fn(),
  resolveRuntime: vi.fn(),
  readRuntimeMetadata: vi.fn(),
  startWeb: vi.fn(),
  startGateway: vi.fn(),
  loadModels: vi.fn(),
  execve: vi.fn(),
  execTrackedGh: vi.fn(),
  terminateGh: vi.fn(),
  writeStderr: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
}));
vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
      >();
    return {
      ...actual,
      execTrackedGhSubprocess: mocks.execTrackedGh,
      terminateAndReapActiveGhSubprocesses: mocks.terminateGh,
    };
  },
);
vi.mock('./managed-local-runtime.js', () => ({
  resolveManagedLocalRuntime: mocks.resolveRuntime,
  readManagedLocalRuntimeMetadata: mocks.readRuntimeMetadata,
}));
vi.mock('./managed-local-state.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-local-state.js')>();
  return {
    ...actual,
    openManagedLocalState: mocks.openState,
    resetManagedLocalStorageBeforeStartup: vi.fn(),
  };
});
vi.mock('./managed-local-web.js', () => ({
  signedManagedHeaders: () => ({}),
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
vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: () => '/package/web-shell',
}));
vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: mocks.writeStderr,
  writeStderrLineSafe: (line: string) => {
    try {
      mocks.writeStderr(line);
    } catch {
      // Mirror the production safe writer when stderr is closed.
    }
  },
}));

function sampleState(): ManagedLocalState {
  return {
    schemaVersion: 1,
    installationId: 'local-update-test-id',
    publicToken: 'persisted-public-token',
    harnessToken: 'private-harness-token',
    brokerToken: 'private-broker-token',
    signingKey: 'private-signing-key',
    writerBindingKey: 'private-writer-key',
    runtimeCredentialKey: 'private-runtime-key',
    capabilityDigest: `sha256:${'b'.repeat(64)}`,
    javaPort: 5021,
    harnessPort: 5022,
  };
}

function fakeChild(pid: number): ChildProcess {
  const emitter = new EventEmitter() as ChildProcess;
  Object.defineProperty(emitter, 'pid', { value: pid });
  Object.defineProperty(emitter, 'exitCode', { value: null, writable: true });
  Object.defineProperty(emitter, 'signalCode', { value: null, writable: true });
  emitter.kill = vi.fn(() => {
    Object.defineProperty(emitter, 'exitCode', { value: 0, writable: true });
    emitter.emit('exit', 0, null);
    return true;
  }) as ChildProcess['kill'];
  return emitter;
}

describe('runManagedLocalServe update restart wiring', () => {
  const gatewayEnv = {
    QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false',
    QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'http://127.0.0.1:9100',
    QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_URL: 'http://127.0.0.1:9101',
    QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN: 'operator-provider-token',
    QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '9100',
    QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH: 'operator.db',
  };

  function stubGatewayEnv() {
    for (const [key, value] of Object.entries(gatewayEnv))
      vi.stubEnv(key, value);
    const fileKey = MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.managementToken;
    vi.stubEnv(fileKey, 'workspace-value');
    recordWorkspaceSourcedEnvKeys([fileKey]);
    vi.stubEnv(
      'QWEN_MANAGED_WORKER_GATEWAY_PUBLIC_URL',
      'http://127.0.0.1:9999',
    );
  }

  function expectOperatorGatewayEnv(env: NodeJS.ProcessEnv) {
    for (const [key, value] of Object.entries(gatewayEnv)) {
      expect(env[key]).toBe(value);
    }
    expect(
      env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.managementToken],
    ).toBeUndefined();
    expect(env['QWEN_MANAGED_WORKER_GATEWAY_PUBLIC_URL']).toBeUndefined();
  }

  let tempDir: string;
  let dataDir: string;
  let launcherFile: string;
  let releaseLock: ReturnType<typeof vi.fn>;
  let frontDoorClose: ReturnType<typeof vi.fn>;
  let originalExecveDescriptor: PropertyDescriptor | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    for (const key of Object.values(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS)) {
      vi.stubEnv(key, '');
    }
    vi.stubEnv(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled, 'false');
    mocks.execTrackedGh.mockResolvedValue({
      error: null,
      stdout: '1.0.0\n',
      stderr: '',
      aborted: false,
    });
    mocks.terminateGh.mockResolvedValue(undefined);
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'managed-local-upd-'));
    dataDir = path.join(tempDir, 'data');
    launcherFile = path.join(tempDir, 'cli.js');
    mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
    mkdirSync(path.join(dataDir, 'runtime'), { recursive: true });
    await writeFile(launcherFile, '// launcher\n');

    releaseLock = vi.fn(async () => {});
    frontDoorClose = vi.fn(async () => {});

    mocks.openState.mockResolvedValue({
      state: sampleState(),
      directory: dataDir,
      release: releaseLock,
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.resolveRuntime.mockResolvedValue({
      java: '/usr/bin/java',
      serverJar: '/opt/server.jar',
      cliEntry: launcherFile,
      source: 'installed' satisfies ManagedLocalRuntimeSource,
    });
    mocks.readRuntimeMetadata.mockResolvedValue({ javaSource: 'system' });

    let nextPid = 41000;
    mocks.spawn.mockImplementation((_command, _args, spawnOptions) => {
      const pid = nextPid++;
      const child = fakeChild(pid);
      const runtimeDir = (
        spawnOptions as { env?: NodeJS.ProcessEnv } | undefined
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
      return child;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ status: 'ok' }), { status: 200 }),
      ),
    );

    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      const children = mocks.spawn.mock.results
        .map((r) => r.value as ChildProcess | undefined)
        .filter((c): c is ChildProcess => Boolean(c));
      const target = children.find(
        (c) => c.pid === pid || (typeof pid === 'number' && c.pid === -pid),
      );
      if (target && target.exitCode === null) {
        Object.defineProperty(target, 'exitCode', { value: 0, writable: true });
        target.emit('exit', 0, null);
      }
      return true;
    });
    void killSpy;

    const fakeFrontDoor = (port: number) => ({
      url: `http://127.0.0.1:${port}`,
      port,
      server: Object.assign(new EventEmitter(), {
        listening: true,
        address: () => ({ port, address: '127.0.0.1', family: 'IPv4' }),
      }),
      close: frontDoorClose,
    });
    mocks.startWeb.mockResolvedValue(fakeFrontDoor(4173));
    mocks.startGateway.mockResolvedValue(fakeFrontDoor(4174));

    originalExecveDescriptor = Object.getOwnPropertyDescriptor(
      process,
      'execve',
    );
    Object.defineProperty(process, 'execve', {
      value: mocks.execve,
      configurable: true,
      writable: true,
    });
  });

  afterEach(async () => {
    if (originalExecveDescriptor) {
      Object.defineProperty(process, 'execve', originalExecveDescriptor);
    } else {
      Reflect.deleteProperty(process, 'execve');
    }
    resetServeHost();
    resetEnvironmentTrackingForTesting();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('wires restartForUpdate for dual-track --managed, tears down without resolving finished before execve, and restores scrubbed DB env', async () => {
    const delegationEnv =
      'QWEN_MANAGED_LOCAL_CROSS_WORKSPACE_DELEGATION_ENABLED';
    vi.stubEnv(delegationEnv, 'true');
    vi.stubEnv(delegationEnv.toLowerCase(), 'true');
    recordWorkspaceSourcedEnvKeys([delegationEnv]);
    const worktree =
      'QWEN_MANAGED_LOCAL_SAME_WORKSPACE_WORKTREE_DELEGATION_ENABLED';
    vi.stubEnv(worktree, 'TRUE');
    vi.stubEnv('QWEN_MANAGED_LOCAL_DB_PASSWORD', 'mysql-secret-from-env');
    stubGatewayEnv();
    const handle = await runManagedLocalServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        dataDirectory: dataDir,
        databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen',
        databaseUsername: 'qwen',
      },
      {
        updateRestartArgv: [
          'serve',
          '--managed',
          '--reset-local-storage',
          '--open',
          '--port',
          '0',
        ],
      },
    );

    expect(mocks.startWeb).toHaveBeenCalledTimes(1);
    const serveDeps = mocks.startWeb.mock.calls[0]![1] as {
      restartForUpdate?: (launcher: string) => Promise<void>;
      daemonUpdateManualOnlyInstructions?: (v: string) => readonly string[];
    };
    expect(serveDeps.restartForUpdate).toBeTypeOf('function');
    expect(serveDeps.daemonUpdateManualOnlyInstructions).toBeTypeOf('function');

    // Child processes never received the scrubbed MySQL env var.
    for (const call of mocks.spawn.mock.calls) {
      const childEnv = (call[2] as { env?: NodeJS.ProcessEnv })?.env;
      expect(childEnv?.['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();
    }

    let finishedSettled = false;
    void handle.finished.then(() => {
      finishedSettled = true;
    });

    mocks.execve.mockReturnValue(undefined as never);
    await serveDeps.restartForUpdate!(launcherFile);

    expect(frontDoorClose).toHaveBeenCalledTimes(1);
    expect(frontDoorClose).toHaveBeenCalledWith({
      preserveDaemonToken: true,
    });
    expect(releaseLock).toHaveBeenCalledTimes(1);
    expect(mocks.execve).toHaveBeenCalledTimes(1);
    const [, execArgs, execEnv] = mocks.execve.mock.calls[0] as [
      string,
      string[],
      NodeJS.ProcessEnv,
    ];
    expect(execArgs).toContain('--managed');
    expect(execArgs).toContain('--port');
    expect(execArgs).toContain('4173');
    expect(execArgs).not.toContain('--reset-local-storage');
    expect(execArgs).not.toContain('--open');
    expect(execEnv['QWEN_SERVER_TOKEN']).toBe('persisted-public-token');
    expectOperatorGatewayEnv(execEnv);
    expect(execEnv[worktree]).toBe('false');
    expect(execEnv['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBe(
      'mysql-secret-from-env',
    );
    expect(execEnv[delegationEnv]).toBe('false');
    expect(execEnv[delegationEnv.toLowerCase()]).toBeUndefined();
    expect(execEnv[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]).toMatch(
      new RegExp(`^${process.pid}:\\d{4}-\\d{2}-\\d{2}T`),
    );

    // Crucial: finished must NOT resolve before execve replaces the process.
    await new Promise((resolve) => setImmediate(resolve));
    expect(finishedSettled).toBe(false);
  });

  it('normal close during update launcher version validation does not preserve the token sidecar', async () => {
    const versionLauncher = path.join(tempDir, 'version-check.sh');
    await writeFile(versionLauncher, '#!/usr/bin/env sh\n', { mode: 0o755 });
    const discoveryDir = path.join(tempDir, 'discovery');
    frontDoorClose.mockImplementation(
      async (closeOptions?: { preserveDaemonToken?: boolean }) => {
        if (!closeOptions?.preserveDaemonToken) {
          removeDaemonToken(4174, process.pid, discoveryDir);
        }
      },
    );
    const handle = await runManagedLocalServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        dataDirectory: dataDir,
        managedOnly: true,
      },
      {
        updateRestartArgv: [
          'serve',
          '--managed',
          '--managed-only',
          '--port',
          '0',
        ],
      },
    );
    const gatewayOptions = mocks.startGateway.mock.calls[0]![0] as {
      restartForUpdate?: (launcher: string) => Promise<void>;
    };
    writeDaemonToken(4174, process.pid, 'saved-token', discoveryDir);

    let resolveVersion: (result: {
      error: null;
      stdout: string;
      stderr: string;
      aborted: boolean;
    }) => void = () => {};
    mocks.execTrackedGh.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveVersion = resolve;
      }),
    );
    const restartAttempt = gatewayOptions.restartForUpdate!(versionLauncher);
    await vi.waitFor(() =>
      expect(mocks.execTrackedGh).toHaveBeenCalledTimes(1),
    );
    await handle.close();
    expect(frontDoorClose).toHaveBeenCalledWith(undefined);
    expect(readDaemonToken(4174, process.pid, discoveryDir)).toBeUndefined();

    resolveVersion({
      error: null,
      stdout: '1.0.0\n',
      stderr: '',
      aborted: false,
    });
    await expect(restartAttempt).rejects.toThrow('already shutting down');
  });

  it.each([
    { managedOnly: false, delegation: undefined },
    { managedOnly: true, delegation: 'true' },
  ])(
    'preserves the original process start time and delegation decision across another execve (managedOnly=$managedOnly)',
    async ({ managedOnly, delegation }) => {
      vi.stubEnv(DELEGATION_ENV, delegation);
      const originalStartIso = new Date(Date.now() - 30 * 60_000).toISOString();
      vi.stubEnv(
        DAEMON_UPDATE_PROCESS_STARTED_AT_ENV,
        formatExecveProcessStartedAt(process.pid, originalStartIso),
      );
      await runManagedLocalServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          dataDirectory: dataDir,
          ...(managedOnly ? { managedOnly: true } : {}),
        },
        {
          updateRestartArgv: [
            'serve',
            '--managed',
            ...(managedOnly ? ['--managed-only'] : []),
            '--port',
            '0',
          ],
        },
      );

      // Consumed once at boot; neither process.env nor child processes retain it.
      expect(process.env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]).toBeUndefined();
      for (const call of mocks.spawn.mock.calls) {
        const childEnv = (call[2] as { env?: NodeJS.ProcessEnv })?.env;
        expect(
          childEnv?.[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV],
        ).toBeUndefined();
      }

      const frontDoorArgs = (
        managedOnly
          ? mocks.startGateway.mock.calls[0]![0]
          : mocks.startWeb.mock.calls[0]![1]
      ) as {
        processStartedAt?: string;
        restartForUpdate?: (launcher: string) => Promise<void>;
      };
      expect(frontDoorArgs.processStartedAt).toBe(originalStartIso);

      mocks.execve.mockReturnValue(undefined as never);
      await frontDoorArgs.restartForUpdate!(launcherFile);
      const [, , nextEnv] = mocks.execve.mock.calls[0] as [
        string,
        string[],
        NodeJS.ProcessEnv,
      ];
      expect(nextEnv[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]).toBe(
        `${process.pid}:${originalStartIso}`,
      );
      expect(nextEnv[DELEGATION_ENV]).toBe(delegation ?? 'false');
    },
  );

  it('recovers once before state opens and logs the original preflight failure', async () => {
    stubGatewayEnv();
    const start = async (fails: boolean, stderrThrows = false) => {
      const started = new Date(Date.now() - 30 * 60_000).toISOString();
      vi.stubEnv(
        DAEMON_UPDATE_PROCESS_STARTED_AT_ENV,
        formatExecveProcessStartedAt(process.pid, started),
      );
      vi.stubEnv('QWEN_MANAGED_UPDATE_RECOVERY', 'a'.repeat(64));
      vi.stubEnv('QWEN_CODE_STARTUP_VERSION', '9.9.9');
      const recover = vi.fn(async () => ({
        file: '/previous/bin/node',
        args: ['/previous/bin/node', '/previous/lib/cli-entry.js'],
      }));
      setServeHost({
        getVersion: async () => '1.0.0',
        selfUpdate: {
          recoverManagedUpdate: recover,
          checkForUpdatesDetailed: vi.fn(),
          describeUpdateCheckFailure: () => '',
          getInstallationInfo: vi.fn(),
          formatUpdateInstructions: vi.fn(),
          prepareStandaloneUpdate: vi.fn(),
          stageManagedNpmUpdate: vi.fn(),
          ensureManagedNpmVersionLease: async () => null,
          pruneManagedNpmVersions: vi.fn(),
        },
      });
      mocks.resolveRuntime.mockRejectedValueOnce(
        new Error('runtime preflight broke'),
      );
      if (stderrThrows) {
        const closedStderr = () => {
          throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
        };
        mocks.writeStderr
          .mockImplementationOnce(closedStderr)
          .mockImplementationOnce(closedStderr);
      }
      if (fails) recover.mockRejectedValueOnce(new Error('rollback blocked'));
      else mocks.execve.mockReturnValue(undefined as never);
      await expect(
        runManagedLocalServe(
          { port: 0, hostname: '127.0.0.1', dataDirectory: dataDir },
          { updateRestartArgv: ['serve', '--managed', '--port', '0'] },
        ),
      ).rejects.toThrow(fails ? 'rollback blocked' : 'runtime preflight broke');
      expect(mocks.openState).not.toHaveBeenCalled();
      expect(recover).toHaveBeenCalledWith('a'.repeat(64));
      expect(process.env['QWEN_MANAGED_UPDATE_RECOVERY']).toBeUndefined();
      expect(mocks.writeStderr).toHaveBeenCalledWith(
        'Managed runtime preflight error: runtime preflight broke',
      );
      if (fails) {
        expect(mocks.execve).not.toHaveBeenCalled();
        return;
      }
      expect(mocks.execve).toHaveBeenCalledTimes(1);
      const [launcher, args, env] = mocks.execve.mock.calls[0] as [
        string,
        string[],
        NodeJS.ProcessEnv,
      ];
      expect(launcher).toBe('/previous/bin/node');
      expect(args).toEqual([
        '/previous/bin/node',
        '/previous/lib/cli-entry.js',
        'serve',
        '--managed',
        '--port',
        '0',
      ]);
      expect(env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]).toBe(
        `${process.pid}:${started}`,
      );
      expect(env['QWEN_CODE_STARTUP_VERSION']).toBeUndefined();
      expectOperatorGatewayEnv(env);
    };
    await start(false);
    vi.clearAllMocks();
    await start(true);
    vi.clearAllMocks();
    await start(false, true);
  });

  it.each([false, true] as const)(
    'requires manual update when an installed runtime relies on a bundled Java runtime (managedOnly=%s)',
    async (managedOnly) => {
      mocks.readRuntimeMetadata.mockResolvedValue({ javaSource: 'bundled' });
      const handle = await runManagedLocalServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          dataDirectory: dataDir,
          ...(managedOnly ? { managedOnly: true } : {}),
        },
        {
          updateRestartArgv: [
            'serve',
            '--managed',
            ...(managedOnly ? ['--managed-only'] : []),
            '--port',
            '0',
          ],
        },
      );
      const updateDeps = (
        managedOnly
          ? mocks.startGateway.mock.calls[0]![0]
          : mocks.startWeb.mock.calls[0]![1]
      ) as {
        daemonUpdateManualOnlyInstructions?: (
          version: string,
        ) => readonly string[];
      };
      expect(updateDeps.daemonUpdateManualOnlyInstructions).toBeTypeOf(
        'function',
      );
      const lines = updateDeps.daemonUpdateManualOnlyInstructions!('0.32.0');
      expect(lines[0]).toContain('Java 21');
      expect(lines[0]).toContain('0.32.0');
      expect(lines[0]).toContain(
        managedOnly
          ? 'qwen serve --managed --managed-only'
          : 'qwen serve --managed',
      );
      await handle.close();
      expect(await handle.finished).toBe(0);
    },
  );

  it('keeps managed updates available for a fallback cached runtime with system Java', async () => {
    mocks.resolveRuntime.mockResolvedValue({
      java: '/usr/bin/java',
      serverJar: '/opt/server.jar',
      cliEntry: launcherFile,
      source: 'fallback' satisfies ManagedLocalRuntimeSource,
      serverSha256: 'a'.repeat(64),
      protocolVersion: 1,
    });
    const handle = await runManagedLocalServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        dataDirectory: dataDir,
        managedOnly: true,
      },
      {
        updateRestartArgv: ['serve', '--managed', '--managed-only'],
      },
    );
    const gatewayOptions = mocks.startGateway.mock.calls[0]![0] as {
      daemonUpdateManualOnlyInstructions?: unknown;
      managedUpdate?: unknown;
      restartForUpdate?: unknown;
    };
    expect(gatewayOptions.restartForUpdate).toBeTypeOf('function');
    expect(gatewayOptions.managedUpdate).toBeDefined();
    expect(gatewayOptions.daemonUpdateManualOnlyInstructions).toBeTypeOf(
      'function',
    );
    await handle.close();
    expect(await handle.finished).toBe(0);
  });

  it('passes --managed-db-password to the restarter via exec env instead of replayed argv', async () => {
    await runManagedLocalServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        dataDirectory: dataDir,
        databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen',
        databaseUsername: 'qwen',
        databasePassword: 'cli-db-secret',
      },
      {
        updateRestartArgv: [
          'serve',
          '--managed',
          '--managed-db-password',
          'cli-db-secret',
          '--port',
          '0',
        ],
      },
    );
    const serveDeps = mocks.startWeb.mock.calls[0]![1] as {
      restartForUpdate?: (launcher: string) => Promise<void>;
    };
    mocks.execve.mockReturnValue(undefined as never);
    await serveDeps.restartForUpdate!(launcherFile);

    const [, execArgs, execEnv] = mocks.execve.mock.calls[0] as [
      string,
      string[],
      NodeJS.ProcessEnv,
    ];
    expect(execArgs).not.toContain('--managed-db-password');
    expect(execArgs).not.toContain('cli-db-secret');
    expect(execEnv['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBe('cli-db-secret');
    expect(execEnv['QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE']).toBeUndefined();
  });

  it('wires restartForUpdate for --managed-only and resolves finished with 1 if execve throws after shutdown', async () => {
    const runtimeDir = path.join(tempDir, 'qwen-home');
    vi.stubEnv('QWEN_HOME', runtimeDir);
    vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
    const discoveryDir = path.join(runtimeDir, 'daemon');
    const handle = await runManagedLocalServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        dataDirectory: dataDir,
        managedOnly: true,
      },
      {
        updateRestartArgv: [
          'serve',
          '--managed',
          '--managed-only',
          '--port',
          '0',
        ],
      },
    );

    expect(mocks.startGateway).toHaveBeenCalledTimes(1);
    expect(mocks.startWeb).not.toHaveBeenCalled();
    const gwOpts = mocks.startGateway.mock.calls[0]![0] as {
      restartForUpdate?: (launcher: string) => Promise<void>;
      daemonUpdateManualOnlyInstructions?: (v: string) => readonly string[];
    };
    expect(gwOpts.restartForUpdate).toBeTypeOf('function');
    expect(gwOpts.daemonUpdateManualOnlyInstructions).toBeTypeOf('function');

    writeDaemonToken(4174, process.pid, 'saved-token', discoveryDir);
    expect(readDaemonToken(4174, process.pid, discoveryDir)).toBe(
      'saved-token',
    );
    mocks.execve.mockImplementation(() => {
      throw new Error('execve EACCES');
    });

    await expect(gwOpts.restartForUpdate!(launcherFile)).rejects.toThrow(
      'execve EACCES',
    );
    expect(frontDoorClose).toHaveBeenCalledWith({
      preserveDaemonToken: true,
    });
    expect(releaseLock).toHaveBeenCalledTimes(1);
    expect(await handle.finished).toBe(1);
    expect(readDaemonToken(4174, process.pid, discoveryDir)).toBeUndefined();
  });

  it.each([0, 1, 2])(
    'keeps managed-only running when workspace %i disappears or changes target before update',
    async (index) => {
      const a = path.join(tempDir, 'a');
      const b = path.join(tempDir, 'b');
      const link = path.join(tempDir, 'current');
      const first = path.join(a, 'repo');
      const second = path.join(b, 'repo');
      mkdirSync(first, { recursive: true });
      mkdirSync(second, { recursive: true });
      await symlink(a, link, 'junction');
      const alias = path.join(link, 'repo');
      const workspace = [first, second, alias];
      const workspaceDir = workspace[index]!;
      const workspaceArgs = [
        '--workspace',
        first,
        `--workspace=${second}`,
        '--workspace',
        alias,
      ];
      vi.stubGlobal('fetch', async () =>
        Response.json({ status: 'ok', workspaceId: 'imported' }),
      );
      await runManagedLocalServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          dataDirectory: dataDir,
          managedOnly: true,
          workspace,
        },
        {
          updateRestartArgv: [
            'serve',
            '--managed',
            '--managed-only',
            ...workspaceArgs,
            '--port',
            '0',
          ],
        },
      );
      const gwOpts = mocks.startGateway.mock.calls[0]![0] as {
        restartForUpdate?: (launcher: string) => Promise<void>;
      };
      const retarget = async (target: string) => {
        await rm(link, { recursive: true });
        await symlink(target, link, 'junction');
      };
      if (workspaceDir === alias) await retarget(b);
      else await rm(workspaceDir, { recursive: true });
      mocks.execve.mockReturnValue(undefined as never);

      await expect(gwOpts.restartForUpdate!(launcherFile)).rejects.toThrow(
        workspaceDir,
      );
      expect(frontDoorClose).not.toHaveBeenCalled();
      expect(releaseLock).not.toHaveBeenCalled();
      expect(mocks.execve).not.toHaveBeenCalled();

      if (workspaceDir === alias) await retarget(a);
      else mkdirSync(workspaceDir);
      await expect(
        gwOpts.restartForUpdate!(launcherFile),
      ).resolves.toBeUndefined();
      expect(mocks.execve).toHaveBeenCalledTimes(1);
      const [, execArgs] = mocks.execve.mock.calls[0] as [string, string[]];
      const workspaceIndex = execArgs.indexOf('--workspace');
      expect(
        execArgs.slice(workspaceIndex, workspaceIndex + workspaceArgs.length),
      ).toEqual(workspaceArgs);
      expect(frontDoorClose).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['%71wen_managed_agent', undefined, true],
    ['qwen_managed_agent_dev', undefined, false],
    ['qwen_managed_agent', '1', false],
  ] as const)(
    'checks shared MySQL before opening state: %s, consent=%s',
    async (catalog, consent, blocked) => {
      vi.stubEnv('QWEN_MANAGED_LOCAL_ALLOW_SHARED_DB', consent);
      mocks.resolveRuntime.mockResolvedValue({
        requiresIsolatedDatabase: true,
      });
      mocks.openState.mockRejectedValueOnce(new Error('reached state'));
      await expect(
        runManagedLocalServe({
          port: 0,
          dataDirectory: dataDir,
          databaseUrl: `jdbc:mysql://localhost/${catalog}`,
          databaseUsername: 'test',
          databasePassword: 'test',
        }),
      ).rejects.toThrow(
        blocked ? 'QWEN_MANAGED_LOCAL_ALLOW_SHARED_DB' : 'reached state',
      );
      expect(mocks.spawn).not.toHaveBeenCalled();
    },
  );

  it.each(['direct', 'nested', 'stable', 'unmarked'])(
    'checks the bootstrap rather than the selected CLI (%s)',
    async (mode) => {
      const entry =
        '/home/test/.qwen/updates/npm/abc/versions/0.33.1/node_modules/@qwen-code/qwen-code/';
      let bootstrap: string | undefined = `${entry}cli-entry.js`;
      if (mode === 'nested')
        bootstrap = bootstrap.replace(
          'abc/versions/0.33.1',
          'def/versions/0.32.0',
        );
      if (mode === 'stable') bootstrap = launcherFile;
      if (mode === 'unmarked') bootstrap = undefined;
      vi.stubEnv('QWEN_CODE_CLI', bootstrap);
      const fixed = mode !== 'stable';
      mocks.resolveRuntime.mockResolvedValue({
        java: '/usr/bin/java',
        serverJar: '/opt/server.jar',
        cliEntry: `${entry}cli.js`,
        source: 'installed',
      });
      const handle = await runManagedLocalServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          dataDirectory: dataDir,
          managedOnly: true,
        },
        { updateRestartArgv: ['serve', '--managed', '--managed-only'] },
      );
      try {
        const instructions =
          mocks.startGateway.mock.calls[0]![0]
            .daemonUpdateManualOnlyInstructions;
        if (fixed)
          expect(instructions('0.33.1')[0]).toContain('startup script');
        else expect(instructions('0.33.1')[0]).not.toContain('startup script');
      } finally {
        await handle.close();
      }
    },
  );

  it.each(['colocated', 'explicit'] as const)(
    'passes manualOnlyInstructions when runtime source is %s',
    async (source) => {
      mocks.resolveRuntime.mockResolvedValue({
        java: '/usr/bin/java',
        serverJar: '/opt/server.jar',
        cliEntry: launcherFile,
        source,
      });

      const handle = await runManagedLocalServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          dataDirectory: dataDir,
          managedOnly: true,
        },
        {
          updateRestartArgv: ['serve', '--managed', '--managed-only'],
        },
      );

      const gwOpts = mocks.startGateway.mock.calls[0]![0] as {
        daemonUpdateManualOnlyInstructions?: (v: string) => readonly string[];
      };
      expect(gwOpts.daemonUpdateManualOnlyInstructions).toBeTypeOf('function');
      const lines = gwOpts.daemonUpdateManualOnlyInstructions!('2.0.0');
      expect(lines.length).toBeGreaterThan(0);
      expect(lines[0]).toContain('2.0.0');
      if (source === 'colocated') {
        expect(lines[0]).toContain('qwen-code-managed-local-');
      } else {
        expect(lines[0]).toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
      }

      await handle.close();
      expect(await handle.finished).toBe(0);
    },
  );

  it('refuses update restart without calling execve when shutdown is already in progress', async () => {
    const handle = await runManagedLocalServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        dataDirectory: dataDir,
        managedOnly: true,
      },
      {
        updateRestartArgv: ['serve', '--managed', '--managed-only'],
      },
    );

    const gwOpts = mocks.startGateway.mock.calls[0]![0] as {
      restartForUpdate?: (launcher: string) => Promise<void>;
    };
    await handle.close();
    await expect(gwOpts.restartForUpdate!(launcherFile)).rejects.toThrow(
      'already shutting down',
    );
    expect(mocks.execve).not.toHaveBeenCalled();
    expect(await handle.finished).toBe(0);
  });

  it('aborts update restart without execve, teardown, or exit when frontDoor close hits a worktree retention flush error', async () => {
    const handle = await runManagedLocalServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        dataDirectory: dataDir,
      },
      {
        updateRestartArgv: ['serve', '--managed', '--port', '0'],
      },
    );
    const serveDeps = mocks.startWeb.mock.calls[0]![1] as {
      restartForUpdate?: (launcher: string) => Promise<void>;
    };
    const retentionError = new WorktreeRetentionFlushError([
      new Error('worktree ownership flush failed'),
    ]);
    // Isolate the retention clause from the listener-still-open fallback.
    const startedFrontDoor = await (mocks.startWeb.mock.results[0]!
      .value as Promise<{
      server?: { listening?: boolean };
    }>);
    if (startedFrontDoor.server) startedFrontDoor.server.listening = false;
    frontDoorClose.mockRejectedValueOnce(retentionError);
    let finishedSettled = false;
    void handle.finished.then(() => {
      finishedSettled = true;
    });

    await expect(serveDeps.restartForUpdate!(launcherFile)).rejects.toBe(
      retentionError,
    );
    expect(mocks.execve).not.toHaveBeenCalled();
    expect(releaseLock).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(finishedSettled).toBe(false);

    // A later normal shutdown still works after the aborted restart and does
    // not keep the token-preservation flag from the failed update attempt.
    expect(frontDoorClose.mock.calls[0]?.[0]).toEqual({
      preserveDaemonToken: true,
    });
    await handle.close();
    expect(frontDoorClose.mock.calls[1]?.[0]).toBeUndefined();
    expect(await handle.finished).toBe(0);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it('aborts --managed-only update restart when the gateway listener remains open after a close error', async () => {
    const handle = await runManagedLocalServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        dataDirectory: dataDir,
        managedOnly: true,
      },
      {
        updateRestartArgv: ['serve', '--managed', '--managed-only'],
      },
    );
    const gwOpts = mocks.startGateway.mock.calls[0]![0] as {
      restartForUpdate?: (launcher: string) => Promise<void>;
    };
    const closeError = new Error('gateway listener did not close');
    frontDoorClose.mockRejectedValueOnce(closeError);

    await expect(gwOpts.restartForUpdate!(launcherFile)).rejects.toBe(
      closeError,
    );
    expect(mocks.execve).not.toHaveBeenCalled();
    expect(releaseLock).not.toHaveBeenCalled();

    await handle.close();
    expect(await handle.finished).toBe(0);
  });

  it('rebuilds dual-track --managed --workspace argv from live frontDoor startup workspaces and drops deleted secondaries', async () => {
    const primaryWs = path.join(tempDir, 'ws-primary');
    const removedWs = path.join(tempDir, 'ws-removed');
    const deletedWs = path.join(tempDir, 'ws-deleted');
    mkdirSync(primaryWs, { recursive: true });
    mkdirSync(removedWs, { recursive: true });
    mkdirSync(deletedWs, { recursive: true });

    let liveStartup = [primaryWs, removedWs, deletedWs];
    mocks.startWeb.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4173',
      port: 4173,
      server: Object.assign(new EventEmitter(), {
        listening: true,
        address: () => ({
          port: 4173,
          address: '127.0.0.1',
          family: 'IPv4',
        }),
      }),
      getStartupWorkspaces: () => liveStartup,
      close: frontDoorClose,
    });

    await runManagedLocalServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        dataDirectory: dataDir,
        workspace: [primaryWs, removedWs, deletedWs],
      },
      {
        updateRestartArgv: [
          'serve',
          '--managed',
          '--workspace',
          primaryWs,
          '--workspace',
          removedWs,
          '--workspace',
          deletedWs,
          '--port',
          '0',
        ],
      },
    );

    const serveDeps = mocks.startWeb.mock.calls[0]![1] as {
      restartForUpdate?: (launcher: string) => Promise<void>;
    };
    liveStartup = [primaryWs, deletedWs];
    await rm(removedWs, { recursive: true, force: true });
    await rm(deletedWs, { recursive: true, force: true });

    mocks.execve.mockReturnValue(undefined as never);
    await serveDeps.restartForUpdate!(launcherFile);

    expect(mocks.execve).toHaveBeenCalledTimes(1);
    const [, execArgs] = mocks.execve.mock.calls[0] as [string, string[]];
    expect(execArgs).not.toContain(removedWs);
    expect(execArgs).not.toContain(deletedWs);
    expect(execArgs.filter((a) => a === '--workspace')).toHaveLength(1);
    expect(execArgs[execArgs.indexOf('--workspace') + 1]).toBe(
      await realpath(primaryWs),
    );
  });

  it('aborts dual-track --managed update restart before shutdown when primary workspace disappears', async () => {
    const primaryWs = path.join(tempDir, 'ws-primary-gone');
    mkdirSync(primaryWs, { recursive: true });

    const handle = await runManagedLocalServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        dataDirectory: dataDir,
        workspace: [primaryWs],
      },
      {
        updateRestartArgv: [
          'serve',
          '--managed',
          '--workspace',
          primaryWs,
          '--port',
          '0',
        ],
      },
    );

    const serveDeps = mocks.startWeb.mock.calls[0]![1] as {
      restartForUpdate?: (launcher: string) => Promise<void>;
    };
    await rm(primaryWs, { recursive: true, force: true });

    await expect(serveDeps.restartForUpdate!(launcherFile)).rejects.toThrow(
      'directory does not exist',
    );
    expect(frontDoorClose).not.toHaveBeenCalled();
    expect(releaseLock).not.toHaveBeenCalled();
    expect(mocks.execve).not.toHaveBeenCalled();

    await handle.close();
    expect(await handle.finished).toBe(0);
  });

  it.skipIf(process.platform === 'win32')(
    'aborts dual-track --managed update restart before shutdown when a secondary workspace resolves to the reserved Conversations root',
    async () => {
      const primaryWs = path.join(tempDir, 'ws-primary-reserved');
      const secondaryWs = path.join(tempDir, 'ws-secondary-reserved');
      const conversationsRoot = path.join(tempDir, 'conversations');
      mkdirSync(primaryWs, { recursive: true });
      mkdirSync(secondaryWs, { recursive: true });
      mkdirSync(conversationsRoot, { recursive: true });
      mocks.startWeb.mockResolvedValueOnce({
        url: 'http://127.0.0.1:4173',
        port: 4173,
        server: Object.assign(new EventEmitter(), {
          listening: true,
          address: () => ({
            port: 4173,
            address: '127.0.0.1',
            family: 'IPv4',
          }),
        }),
        getConversationsRootPath: () => conversationsRoot,
        close: frontDoorClose,
      });

      const handle = await runManagedLocalServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          dataDirectory: dataDir,
          workspace: [primaryWs, secondaryWs],
        },
        {
          updateRestartArgv: [
            'serve',
            '--managed',
            '--workspace',
            primaryWs,
            '--workspace',
            secondaryWs,
            '--port',
            '0',
          ],
        },
      );

      const serveDeps = mocks.startWeb.mock.calls[0]![1] as {
        restartForUpdate?: (launcher: string) => Promise<void>;
      };
      await rm(secondaryWs, { recursive: true, force: true });
      await symlink(conversationsRoot, secondaryWs);

      await expect(serveDeps.restartForUpdate!(launcherFile)).rejects.toThrow(
        'is reserved for Conversations',
      );
      expect(frontDoorClose).not.toHaveBeenCalled();
      expect(releaseLock).not.toHaveBeenCalled();
      expect(mocks.execve).not.toHaveBeenCalled();

      await handle.close();
      expect(await handle.finished).toBe(0);
    },
  );

  it.each([
    ['linux', 'x64', 'qwen-code-managed-local-linux-x64.tar.gz'],
    ['darwin', 'arm64', 'qwen-code-managed-local-darwin-arm64.tar.gz'],
  ])(
    'names the standalone artifact for %s/%s as %s',
    (platform, arch, expected) => {
      expect(
        managedLocalStandaloneArtifactName(platform as NodeJS.Platform, arch),
      ).toBe(expected);
    },
  );
});
