/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectManagedLocalOpsStatus } from './managed-local-diagnostics.js';
import {
  assertExternalWorkspaceShellApprovalMode,
  buildManagedLocalWorkerGatewayJavaEnv,
  MANAGED_LOCAL_EXTERNAL_SHELL_TOOL_PUBLICATION_DEFAULTS,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS,
  resolveManagedLocalWorkerGatewayConfig,
  startManagedLocalWorkerGateway,
  type ManagedLocalWorkerGatewayHandle,
} from './managed-local-worker-gateway.js';
import { managedLocalJavaEnvironment } from './managed-local-serve.js';
import {
  buildManagedLocalWorkerGatewayChildEnv,
  fetchManagedLocalOpsDetail,
  formatManagedLocalOpsDetail,
  prepareManagedStartChildEnv,
} from './support/commands/daemon-managed.js';
import type { ManagedLocalOpsStatusResponse } from '@qwen-code/sdk/daemon';
import type { DaemonDiscoveryRecord } from './daemon-discovery.js';
import type { ManagedLocalState } from './managed-local-state.js';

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

describe('managed-local external-workspace Shell opt-in', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([false, true])(
    'keeps inherited external user and terminal grants out of daemon-managed Java startup (model Shell: %s)',
    async (modelShell) => {
      const aliases = [
        'QWEN_MANAGEDAGENT_RUNTIMEBROKER_EXTERNALUSERSHELL',
        'qwen.managed-agent.runtime-broker.external-user-shell',
        'QWEN_MANAGEDAGENT_RUNTIMEBROKER_EXTERNALWEBTERMINAL',
        'qwen.managed-agent.runtime-broker.externalWebTerminal',
        'QWEN_MANAGED_AGENT_EXTERNAL_WEB_TERMINAL',
        'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_USER_SHELL',
      ];
      const child: NodeJS.ProcessEnv = {
        ...Object.fromEntries(aliases.map((key) => [key, 'true'])),
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'http://127.0.0.1:8780',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_URL: 'http://127.0.0.1:8781',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN: 'provider-test-token',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL: String(modelShell),
      };
      await prepareManagedStartChildEnv(
        child,
        { managed: true, managedOnly: true, effectiveDataDir: '/private/data' },
        undefined,
      );
      for (const [key, value] of Object.entries(child)) vi.stubEnv(key, value);
      const config = resolveManagedLocalWorkerGatewayConfig({}, child);
      if (config.mode !== 'external') throw new Error('expected external mode');
      const java = managedLocalJavaEnvironment(
        sampleState(),
        '/private/data',
        { java: '/java', serverJar: '/server.jar', cliEntry: '/cli.js' },
        [],
        'default',
        undefined,
        undefined,
        {
          externalWorkspaceCompanionEnabled: true,
          externalWorkspaceShellEnabled: config.externalShell,
        },
      );
      expect(aliases.filter((key) => key in java)).toEqual([]);
      const spring = JSON.parse(java['SPRING_APPLICATION_JSON']!) as Record<
        string,
        unknown
      >;
      expect(spring).toMatchObject({
        'qwen.managed-agent.runtime-broker.web-terminal': true,
        'qwen.managed-agent.runtime-broker.external-user-shell': false,
        'qwen.managed-agent.runtime-broker.external-web-terminal': false,
      });
      expect(
        spring['qwen.managed-agent.harness.external-workspace-shell-enabled'],
      ).toBe(modelShell ? true : undefined);
    },
  );

  it('defaults externalShell to off for both spawn and external worker gateways', () => {
    const spawnCfg = resolveManagedLocalWorkerGatewayConfig(
      { dataDirectory: '/tmp/managed-local' },
      {
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: 'true',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.entry]: process.execPath,
      },
    );
    expect(spawnCfg.mode).toBe('spawn');
    if (spawnCfg.mode === 'spawn') {
      expect(spawnCfg.externalShell).toBeUndefined();
    }

    const externalCfg = resolveManagedLocalWorkerGatewayConfig(
      {},
      {
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url]: 'http://127.0.0.1:8780',
      },
    );
    expect(externalCfg.mode).toBe('external');
    if (externalCfg.mode === 'external') {
      expect(externalCfg.externalShell).toBeUndefined();
    }
  });

  it('fails closed when external Shell is requested while worker gateway is disabled', () => {
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig(
        {},
        { [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]: 'true' },
      ),
    ).toThrow(/requires the worker gateway to be enabled/);

    expect(() =>
      resolveManagedLocalWorkerGatewayConfig(
        {},
        {
          [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: 'false',
          [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]: 'true',
        },
      ),
    ).toThrow(/requires the worker gateway to be enabled/);

    expect(() =>
      buildManagedLocalWorkerGatewayChildEnv({
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: 'false',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]: 'true',
      }),
    ).toThrow(/requires the worker gateway to be enabled/);
  });

  it('fails closed in external gateway mode without providerUrl and providerToken', () => {
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig(
        {},
        {
          [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url]: 'http://127.0.0.1:8780',
          [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]: 'true',
        },
      ),
    ).toThrow(/PROVIDER_URL.*PROVIDER_TOKEN/);
  });

  it('enforces approvalMode in {default, auto-edit} and rejects yolo', () => {
    expect(assertExternalWorkspaceShellApprovalMode('default')).toBe('default');
    expect(assertExternalWorkspaceShellApprovalMode('auto-edit')).toBe(
      'auto-edit',
    );
    expect(() => assertExternalWorkspaceShellApprovalMode('yolo')).toThrow(
      /deployment default must be/,
    );
    expect(() => assertExternalWorkspaceShellApprovalMode('plan')).toThrow(
      /default.*auto-edit/,
    );
    expect(() => assertExternalWorkspaceShellApprovalMode(undefined)).toThrow(
      /default.*auto-edit/,
    );
  });

  it('wires Java env and SPRING_APPLICATION_JSON for external Shell with loopback tool-publication and OSS disabled', () => {
    const config = resolveManagedLocalWorkerGatewayConfig(
      { dataDirectory: '/tmp/managed-local' },
      {
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url]: 'http://127.0.0.1:8780',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerUrl]:
          'http://127.0.0.1:8781',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerToken]:
          'provider-secret-token-1234',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]: 'true',
      },
    );
    expect(config.mode).toBe('external');
    if (config.mode !== 'external') {
      throw new Error('expected external config');
    }
    expect(config.externalShell).toBe(true);

    const handle: Pick<
      ManagedLocalWorkerGatewayHandle,
      'enabled' | 'publicUrl' | 'providerUrl' | 'proxyOrigin' | 'config'
    > = {
      enabled: true,
      publicUrl: config.publicUrl,
      providerUrl: config.providerUrl,
      proxyOrigin: config.proxyOrigin,
      config,
    };

    expect(() =>
      buildManagedLocalWorkerGatewayJavaEnv(handle, {
        approvalMode: 'yolo',
        publicationServiceBaseUrl: 'http://127.0.0.1:5011',
      }),
    ).toThrow(/deployment default must be/);

    expect(() =>
      buildManagedLocalWorkerGatewayJavaEnv(handle, {
        approvalMode: 'default',
        publicationServiceBaseUrl: 'http://10.0.0.5:5011',
      }),
    ).toThrow(/loopback/);

    const overlayEnv = buildManagedLocalWorkerGatewayJavaEnv(handle, {
      approvalMode: 'auto-edit',
      publicationServiceBaseUrl: 'http://127.0.0.1:5011',
    });
    expect(
      overlayEnv['QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED'],
    ).toBe('true');
    expect(
      overlayEnv['QWEN_MANAGED_AGENT_EXTERNAL_OWNER_RECOVERY_ENABLED'],
    ).toBe('true');
    expect(
      overlayEnv['QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_SHELL_ENABLED'],
    ).toBe('true');
    expect(
      overlayEnv[
        'QWEN_MANAGED_AGENT_RUNTIME_BROKER_BOUND_SESSION_ISOLATION_CLASS'
      ],
    ).toBe('session');
    expect(overlayEnv['QWEN_MANAGED_AGENT_OBJECT_STORAGE_ENABLED']).toBe(
      'false',
    );
    expect(overlayEnv['QWEN_MANAGED_AGENT_TOOL_PUBLICATION_ENABLED']).toBe(
      'true',
    );
    expect(overlayEnv['QWEN_MANAGED_AGENT_TOOL_PUBLICATION_GC_ENABLED']).toBe(
      'true',
    );
    expect(
      overlayEnv['QWEN_MANAGED_AGENT_TOOL_PUBLICATION_SERVICE_BASE_URL'],
    ).toBe('http://127.0.0.1:5011');
    expect(
      overlayEnv['QWEN_MANAGED_AGENT_TOOL_PUBLICATION_EXECUTION_BYTES'],
    ).toBe(
      String(
        MANAGED_LOCAL_EXTERNAL_SHELL_TOOL_PUBLICATION_DEFAULTS.executionBytes,
      ),
    );

    const javaEnv = managedLocalJavaEnvironment(
      sampleState(),
      '/private/data',
      {
        java: '/package/jre/bin/java',
        serverJar: '/package/server.jar',
        cliEntry: '/package/cli.js',
      },
      [],
      'auto-edit',
      undefined,
      undefined,
      {
        externalWorkspaceCompanionEnabled: true,
        externalWorkspaceShellEnabled: true,
      },
    );
    const springJson = JSON.parse(
      javaEnv['SPRING_APPLICATION_JSON']!,
    ) as Record<string, unknown>;
    expect(
      springJson['qwen.managed-agent.harness.external-workspace-shell-enabled'],
    ).toBe(true);
    expect(springJson['qwen.managed-agent.tool-publication.enabled']).toBe(
      true,
    );
    expect(springJson['qwen.managed-agent.tool-publication.gc-enabled']).toBe(
      true,
    );
    expect(springJson['qwen.managed-agent.object-storage.enabled']).toBe(false);
    expect(
      springJson['qwen.managed-agent.tool-publication.service-base-url'],
    ).toBe('http://127.0.0.1:5011');
    expect(
      springJson[
        'qwen.managed-agent.runtime-broker.bound-session-isolation-class'
      ],
    ).toBe('session');
  });

  it('rejects externalWorkspaceShellEnabled in managedLocalJavaEnvironment without companion and leaves yolo to the front-door parser', () => {
    const runtime = {
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    };
    expect(() =>
      managedLocalJavaEnvironment(
        sampleState(),
        '/private/data',
        runtime,
        [],
        'default',
        undefined,
        undefined,
        { externalWorkspaceShellEnabled: true },
      ),
    ).toThrow(/companion/);

    expect(() =>
      managedLocalJavaEnvironment(
        sampleState(),
        '/private/data',
        runtime,
        [],
        'yolo' as unknown as 'default',
        undefined,
        undefined,
        {
          externalWorkspaceCompanionEnabled: true,
          externalWorkspaceShellEnabled: true,
        },
      ),
    ).toThrow(/Hosted Workspace Shell requires a deployment default/u);
  });

  it('forwards externalShell env key in daemon-managed child env and surfaces externalShell=on in ops detail', async () => {
    const childEnv = buildManagedLocalWorkerGatewayChildEnv(
      {
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: 'true',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.entry]: process.execPath,
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]: 'true',
      },
      '/tmp/managed-local',
    );
    expect(childEnv[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]).toBe(
      'true',
    );

    const record = { port: 4170 } as DaemonDiscoveryRecord;
    const baseOps: ManagedLocalOpsStatusResponse = {
      schemaVersion: 1,
      generatedAt: '2026-12-26T00:00:00Z',
      overallStatus: 'ok',
      dataDirectory: '/tmp/managed-local',
      java: {
        status: 'up',
        ready: true,
        httpStatus: 200,
        pid: 1001,
        pidAlive: true,
        actuatorStatus: 'UP',
        components: {},
        checkedAt: '2026-12-26T00:00:00Z',
        latencyMs: 5,
      },
      harness: {
        status: 'ok',
        state: 'connected',
        pollStatus: 'idle',
        pid: 1002,
        pidAlive: true,
        instanceId: 'harness-1',
        startedAt: '2026-12-26T00:00:00Z',
        lastPollAt: '2026-12-26T00:00:00Z',
        updatedAt: '2026-12-26T00:00:00Z',
        stale: false,
      },
      storage: {
        status: 'ok',
        databaseEngine: 'h2',
        dataDirectoryBytes: 1024,
        dataDirectoryBytesTruncated: false,
        databaseBytes: 512,
        logsBytes: 256,
        diskFreeBytes: 1_000_000,
        diskTotalBytes: 2_000_000,
        diskUsedPercent: 50,
      },
      workers: {
        status: 'ok',
        total: 0,
        alive: 0,
        ready: 0,
        retiring: 0,
        retired: 0,
        stale: 0,
        truncated: false,
        itemsTruncated: false,
        items: [],
      },
      takeover: {
        startedAt: '2026-12-26T00:00:00Z',
        uptimeMs: 10_000,
        writerLeaseDurationMs: 30_000,
        leaseTakeoverRemainingMs: 0,
        leaseTakeoverActive: false,
        phase: 'steady',
        adoptableWorkers: 0,
      },
      logs: { sources: [] },
      workerGateway: {
        enabled: true,
        mode: 'spawn',
        healthy: true,
        externalShellEnabled: true,
        publicUrl: 'http://127.0.0.1:8780',
      },
    };
    const enabledLine = formatManagedLocalOpsDetail(record, baseOps, (v) => v);
    expect(enabledLine).toContain('workerGateway=spawn:healthy');
    expect(enabledLine).toContain('externalShell=on');

    const disabledLine = formatManagedLocalOpsDetail(
      record,
      {
        ...baseOps,
        workerGateway: {
          ...baseOps.workerGateway!,
          externalShellEnabled: false,
        },
      },
      (v) => v,
    );
    expect(disabledLine).not.toContain('externalShell=on');

    const malformedLine = formatManagedLocalOpsDetail(
      record,
      {
        ...baseOps,
        workerGateway: {
          ...baseOps.workerGateway!,
          externalShellEnabled: 'true' as unknown as boolean,
        },
      },
      (v) => v,
    );
    expect(malformedLine).not.toContain('externalShell=on');

    const rejected = await fetchManagedLocalOpsDetail(
      {
        ...record,
        url: 'http://127.0.0.1:4170',
        auth: 'none',
        managedLocal: { enabled: true },
      } as DaemonDiscoveryRecord,
      true,
      undefined,
      5_000,
      async () =>
        new Response(
          JSON.stringify({
            ...baseOps,
            workerGateway: {
              ...baseOps.workerGateway!,
              externalShellEnabled: 'true',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    expect(rejected).toBe('invalid managed ops status response');
  });

  it('honors explicit input.externalShell precedence over environment values', () => {
    const disabledByInput = resolveManagedLocalWorkerGatewayConfig(
      {
        dataDirectory: '/tmp/managed-local',
        enabled: true,
        entryPath: process.execPath,
        externalShell: false,
      },
      { [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]: 'true' },
    );
    expect(disabledByInput.mode).toBe('spawn');
    if (disabledByInput.mode === 'spawn') {
      expect(disabledByInput.externalShell).toBeUndefined();
    }

    const enabledByInput = resolveManagedLocalWorkerGatewayConfig(
      {
        dataDirectory: '/tmp/managed-local',
        enabled: true,
        entryPath: process.execPath,
        externalShell: true,
      },
      { [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]: 'false' },
    );
    expect(enabledByInput.mode).toBe('spawn');
    if (enabledByInput.mode === 'spawn') {
      expect(enabledByInput.externalShell).toBe(true);
    }
  });

  it('reports externalShellEnabled from real handle.getStatus() in external and spawn modes', async () => {
    const externalCfg = resolveManagedLocalWorkerGatewayConfig(
      {},
      {
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url]: 'http://127.0.0.1:8780',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerUrl]:
          'http://127.0.0.1:8781',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerToken]:
          'provider-secret-token-1234',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]: 'true',
      },
    );
    const externalHandle = await startManagedLocalWorkerGateway(externalCfg, {
      waitForReady: false,
    });
    expect(externalHandle.getStatus().mode).toBe('external');
    expect(externalHandle.getStatus().externalShellEnabled).toBe(true);
    await externalHandle.stop();

    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-local-gw-status-'),
    );
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 123_456,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => {
        fakeChild.emit('exit', 0, 'SIGTERM');
        return true;
      },
    });
    const spawnHandle = await startManagedLocalWorkerGateway(
      resolveManagedLocalWorkerGatewayConfig({
        dataDirectory: directory,
        enabled: true,
        entryPath: process.execPath,
        externalShell: true,
        dbPath: ':memory:',
      }),
      {
        waitForReady: false,
        spawnImpl: (() =>
          fakeChild) as unknown as typeof import('node:child_process').spawn,
      },
    );
    try {
      expect(spawnHandle.getStatus().mode).toBe('spawn');
      expect(spawnHandle.getStatus().externalShellEnabled).toBe(true);
    } finally {
      await spawnHandle.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('measures tool-publications directory bytes in collectManagedLocalOpsStatus storage summary', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ml-pub-storage-'));
    try {
      const pubDir = path.join(tempDir, 'tool-publications');
      await mkdir(pubDir, { recursive: true });
      const payload = Buffer.alloc(4096, 0x61);
      await writeFile(path.join(pubDir, 'sample.bin'), payload);

      const status = await collectManagedLocalOpsStatus(
        {
          javaUrl: 'http://127.0.0.1:19999',
          signingKey: 'test-signing-key-1234',
          tenantId: 'tenant-1',
          actorId: 'actor-1',
          productScope: 'local:test',
          agentId: 'qwen-code',
          dataDirectory: tempDir,
          localOps: { startedAt: '2026-12-26T00:00:00.000Z' },
        },
        {
          fetchImpl: async () =>
            new Response(JSON.stringify({ status: 'UP' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        },
      );
      expect(status.storage.status).toBe('ok');
      expect(status.storage.dataDirectoryBytes).toBeGreaterThanOrEqual(
        payload.length,
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
