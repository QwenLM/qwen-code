/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyInheritedEnvProvenanceFromEnv,
  recordWorkspaceSourcedEnvKeys,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from '@qwen-code/settings/config/shared-env-keys.js';
import type { DaemonDiscoveryRecord } from './daemon-discovery.js';
import {
  managedLocalJavaEnvironment,
  runManagedLocalServe,
} from './managed-local-serve.js';
import { MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS } from './managed-local-worker-gateway.js';
import { buildDaemonStartEnv } from './support/commands/daemon.js';
import {
  buildManagedLocalRestartPlan,
  prepareManagedStartChildEnv,
} from './support/commands/daemon-managed.js';

const { spawn, openState, resolveRuntime } = vi.hoisted(() => ({
  spawn: vi.fn(),
  openState: vi.fn(),
  resolveRuntime: vi.fn(),
}));
vi.mock('node:child_process', () => ({ spawn, execFile: vi.fn() }));
vi.mock('./managed-local-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./managed-local-state.js')>()),
  openManagedLocalState: openState,
}));
vi.mock('./managed-local-runtime.js', () => ({
  resolveManagedLocalRuntime: resolveRuntime,
}));
vi.mock('./host.js', () => ({
  getServeHost: () => ({
    selfUpdate: {
      recoverManagedUpdate: async () => ({ file: '/fake/cli', args: [] }),
    },
  }),
}));
vi.mock('./managed-local-models.js', () => ({
  loadManagedLocalModels: () => ({ models: [] }),
}));
vi.mock('./managed-local-channels.js', () => ({
  resolveManagedLocalChannels: async () => {
    vi.stubEnv(key, 'true');
    vi.stubEnv(localKey, 'true');
    return [];
  },
}));
vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: () => '/web',
}));
vi.mock('./managed-local-gateway.js', () => ({}));
vi.mock('./run-qwen-serve.js', () => ({}));

const key = 'QWEN_MANAGED_LOCAL_CROSS_WORKSPACE_DELEGATION_ENABLED';
const property =
  'qwen.managed-agent.harness.cross-workspace-delegation-enabled';
const localKey =
  'QWEN_MANAGED_LOCAL_SAME_WORKSPACE_WORKTREE_DELEGATION_ENABLED';
const localProperty =
  'qwen.managed-agent.harness.same-workspace-worktree-delegation-enabled';
const runtime = {
  java: '/fake/java',
  serverJar: '/fake/server.jar',
  cliEntry: '/fake/cli.js',
};
const state = {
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
  internalPort: 5013,
} as const;

async function launch(managedOnly: boolean, channels = false) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), 'managed-delegation-'),
  );
  try {
    await mkdir(path.join(directory, 'logs'));
    resolveRuntime.mockResolvedValue(runtime);
    openState.mockResolvedValue({ directory, state, release: vi.fn() });
    spawn
      .mockReset()
      .mockReturnValueOnce(new EventEmitter())
      .mockImplementation(() => {
        throw new Error('captured Java launch');
      });
    await expect(
      runManagedLocalServe({
        port: 0,
        managedOnly,
        dataDirectory: directory,
        channelSelection: channels ? { mode: 'all' } : undefined,
      }),
    ).rejects.toThrow('captured Java launch');
    expect(spawn.mock.calls[0]![1]).toContain('hosted-harness');
    expect(spawn.mock.calls[0]![2].env[key]).toBeUndefined();
    expect(spawn.mock.calls[1]![0]).toBe(runtime.java);
    const env: NodeJS.ProcessEnv = spawn.mock.calls[1]![2].env;
    expect(env[key]).toBeUndefined();
    expect(env[localKey]).toBeUndefined();
    expect(spawn.mock.calls[0]![2].env[localKey]).toBeUndefined();
    expect(env['QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED']).toBe('true');
    expect(env['QWEN_MANAGED_AGENT_RUNTIME_PROVISIONER']).toBe('local-process');
    expect(env['QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS']).toBe(
      'true',
    );
    expect(env['QWEN_MANAGED_AGENT_AUTH_MODE']).toBe('signed');
    return JSON.parse(env['SPRING_APPLICATION_JSON']!) as Record<
      string,
      unknown
    >;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe('managed-local delegation', () => {
  beforeEach(() => {
    for (const gatewayKey of Object.values(
      MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS,
    )) {
      vi.stubEnv(gatewayKey, '');
    }
    vi.stubEnv(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled, 'false');
  });

  it.each([false, true])(
    'only changes the requested grant (managedOnly=%s)',
    async (managedOnly) => {
      vi.stubEnv(key, undefined);
      vi.stubEnv(localKey, undefined);
      const off = await launch(managedOnly);
      expect(off[localProperty]).toBe(false);
      expect(
        off['qwen.managed-agent.runtime-broker.session-worktrees-enabled'],
      ).toBe(process.platform !== 'win32');
      vi.stubEnv(localKey, 'true');
      expect(await launch(managedOnly)).toEqual({
        ...off,
        [localProperty]: true,
      });
      vi.stubEnv(key, 'true');
      expect(await launch(managedOnly)).toEqual({
        ...off,
        [property]: true,
        [localProperty]: true,
      });
      for (const source of ['workspace', 'dotEnv', 'settingsEnv']) {
        resetEnvironmentTrackingForTesting();
        applyInheritedEnvProvenanceFromEnv({
          [PRIVATE_RELAUNCH_ENV_PROVENANCE]: JSON.stringify({
            dotEnv: [],
            settingsEnv: [],
            [source]: [localKey],
          }),
        });
        expect(await launch(managedOnly)).toEqual({ ...off, [property]: true });
      }
    },
  );
  afterEach(() => {
    vi.unstubAllEnvs();
    resetEnvironmentTrackingForTesting();
  });

  it.each([false, true])(
    'pins just the Harness option (managedOnly=%s)',
    async (managedOnly) => {
      vi.stubEnv(key, undefined);
      vi.stubEnv(
        'QWEN_MANAGED_AGENT_CROSS_WORKSPACE_DELEGATION_ENABLED',
        'true',
      );
      const off = await launch(managedOnly);
      expect(off[property]).toBe(false);
      vi.stubEnv(key, 'true');
      expect(await launch(managedOnly)).toEqual({ ...off, [property]: true });
    },
  );

  it.each(['false', '', '1', 'yes', 'TRUE', ' true '])(
    'keeps %j off',
    async (value) => {
      vi.stubEnv(key, value);
      vi.stubEnv(localKey, value);
      expect(await launch(true)).toMatchObject({
        [property]: false,
        [localProperty]: false,
      });
    },
  );

  it('ignores workspace and inherited file opt-ins', async () => {
    vi.stubEnv(key, 'true');
    recordWorkspaceSourcedEnvKeys([key]);
    expect((await launch(true))[property]).toBe(false);
    resetEnvironmentTrackingForTesting();
    applyInheritedEnvProvenanceFromEnv({
      [PRIVATE_RELAUNCH_ENV_PROVENANCE]: JSON.stringify({
        dotEnv: [key],
        settingsEnv: [],
      }),
    });
    expect((await launch(true))[property]).toBe(false);
  });

  it('does not pick up a later channel configuration change', async () => {
    vi.stubEnv(key, undefined);
    const spring = await launch(true, true);
    expect(spring['qwen.managed-agent.channels.enabled']).toBe(true);
    expect(spring[property]).toBe(false);
    expect(spring[localProperty]).toBe(false);
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'preserves cross=%s and worktree=%s on rollback despite channel settings',
    async (cross, worktree) => {
      vi.stubEnv(key, cross ? 'true' : undefined);
      vi.stubEnv(localKey, worktree ? 'true' : undefined);
      vi.stubEnv('QWEN_MANAGED_UPDATE_RECOVERY', 'a'.repeat(64));
      vi.stubEnv(
        'QWEN_SERVE_PROCESS_STARTED_AT',
        `${process.pid}:${new Date().toISOString()}`,
      );
      resolveRuntime.mockRejectedValueOnce(new Error('preflight failed'));
      const execve = vi.fn(
        (_file: string, _args: string[], env: NodeJS.ProcessEnv) => {
          expect(env[key]).toBe(String(cross));
          expect(env[localKey]).toBe(String(worktree));
          throw new Error('captured rollback');
        },
      );
      const original = Object.getOwnPropertyDescriptor(process, 'execve');
      Object.defineProperty(process, 'execve', {
        value: execve,
        configurable: true,
      });
      try {
        await expect(
          runManagedLocalServe(
            { port: 0, managedOnly: true, channelSelection: { mode: 'all' } },
            { updateRestartArgv: ['serve', '--managed', '--managed-only'] },
          ),
        ).rejects.toThrow('captured rollback');
        expect(execve).toHaveBeenCalledOnce();
      } finally {
        if (original) Object.defineProperty(process, 'execve', original);
        else Reflect.deleteProperty(process, 'execve');
      }
    },
  );

  it('scrubs file-sourced delegation aliases on rollback', async () => {
    vi.stubEnv(key, 'true');
    vi.stubEnv(key.toLowerCase(), 'true');
    recordWorkspaceSourcedEnvKeys([key]);
    vi.stubEnv('QWEN_MANAGED_UPDATE_RECOVERY', 'a'.repeat(64));
    vi.stubEnv(
      'QWEN_SERVE_PROCESS_STARTED_AT',
      `${process.pid}:${new Date().toISOString()}`,
    );
    resolveRuntime.mockRejectedValueOnce(new Error('preflight failed'));
    const execve = vi.fn(
      (_file: string, _args: string[], env: NodeJS.ProcessEnv) => {
        expect(env[key]).toBe('false');
        expect(env[key.toLowerCase()]).toBeUndefined();
        throw new Error('captured rollback');
      },
    );
    const original = Object.getOwnPropertyDescriptor(process, 'execve');
    Object.defineProperty(process, 'execve', {
      value: execve,
      configurable: true,
    });
    try {
      await expect(
        runManagedLocalServe(
          { port: 0, managedOnly: true, channelSelection: { mode: 'all' } },
          { updateRestartArgv: ['serve', '--managed', '--managed-only'] },
        ),
      ).rejects.toThrow('captured rollback');
      expect(execve).toHaveBeenCalledOnce();
    } finally {
      if (original) Object.defineProperty(process, 'execve', original);
      else Reflect.deleteProperty(process, 'execve');
    }
  });

  it.each([false, true])(
    'scrubs server aliases and overrides (companion=%s)',
    (externalWorkspaceCompanionEnabled) => {
      const overrides = [
        'QWEN_MANAGED_AGENT_CROSS_WORKSPACE_DELEGATION_ENABLED',
        'QWEN_MANAGED_AGENT_HARNESS_CROSS_WORKSPACE_DELEGATION_ENABLED',
        'QWEN_MANAGEDAGENT_HARNESS_CROSSWORKSPACEDELEGATIONENABLED',
        'QWEN_MANAGED_AGENT_SAME_WORKSPACE_WORKTREE_DELEGATION_ENABLED',
        'QWEN_MANAGEDAGENT_HARNESS_SAMEWORKSPACEWORKTREEDELEGATIONENABLED',
        localProperty,
        property,
        'spring.application.json',
        'JAVA_TOOL_OPTIONS',
        'JDK_JAVA_OPTIONS',
        '_JAVA_OPTIONS',
      ];
      for (const name of overrides) vi.stubEnv(name, 'true');
      vi.stubEnv(
        'SPRING_APPLICATION_JSON',
        JSON.stringify({ [property]: true, 'server.address': '0.0.0.0' }),
      );
      for (const enabled of [false, true]) {
        const env = managedLocalJavaEnvironment(
          state,
          '/private/data',
          runtime,
          [],
          'default',
          undefined,
          undefined,
          { externalWorkspaceCompanionEnabled },
          enabled,
          !enabled,
        );
        for (const name of overrides) expect(env[name]).toBeUndefined();
        const spring = JSON.parse(env['SPRING_APPLICATION_JSON']!);
        expect(spring[property]).toBe(enabled);
        expect(spring[localProperty]).toBe(!enabled);
        expect(
          spring['qwen.managed-agent.runtime-broker.external-user-shell'],
        ).toBe(false);
        expect(
          spring['qwen.managed-agent.runtime-broker.external-web-terminal'],
        ).toBe(false);
        expect(spring['qwen.managed-agent.runtime-broker.web-terminal']).toBe(
          true,
        );
        expect(spring['server.address']).toBe('127.0.0.1');
        expect(spring['qwen.managed-agent.harness.approval-mode']).toBe(
          'default',
        );
      }
    },
  );

  it.each([false, true])(
    'uses the current daemon start/restart environment (managedOnly=%s)',
    async (managedOnly) => {
      const dir = os.tmpdir();
      const record: DaemonDiscoveryRecord = {
        v: 1,
        pid: 123,
        port: 5010,
        hostname: '127.0.0.1',
        url: 'http://127.0.0.1:5010',
        workspaces: [dir],
        primaryWorkspace: dir,
        startedAt: '2026-12-31T00:00:00.000Z',
        auth: 'bearer',
        managedLocal: { enabled: true, dataDirectory: dir, managedOnly },
      };
      for (const value of ['true', '1', undefined]) {
        const plan = buildManagedLocalRestartPlan(record, {}, 'qwen', [], {
          [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: 'false',
          ...(value ? { [key]: value } : {}),
        });
        expect(plan.error).toBeUndefined();
        const env = buildDaemonStartEnv(plan.env!, undefined);
        await prepareManagedStartChildEnv(
          env,
          { managed: true, managedOnly, effectiveDataDir: dir },
          undefined,
          dir,
          { readSettings: () => ({}) },
        );
        expect(env[key]).toBe(value);
        vi.stubEnv(key, env[key]);
        expect((await launch(managedOnly))[property]).toBe(value === 'true');
      }
    },
  );
});
