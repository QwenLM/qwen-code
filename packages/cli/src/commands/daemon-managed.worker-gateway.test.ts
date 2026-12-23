/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ManagedLocalOpsStatusResponse } from '@qwen-code/sdk/daemon';
import type { DaemonDiscoveryRecord } from '@qwen-code/serve/daemon-discovery.js';
import { runDaemonRestart, type DaemonRestartDeps } from './daemon.js';
import {
  buildManagedLocalRestartPlan,
  buildManagedLocalWorkerGatewayChildEnv,
  fetchManagedLocalOpsDetail,
  formatManagedLocalOpsDetail,
} from './daemon-managed.js';

function makeManagedRecord(): DaemonDiscoveryRecord {
  return {
    v: 1,
    pid: 6170,
    port: 4170,
    hostname: '127.0.0.1',
    url: 'http://127.0.0.1:4170',
    workspaces: ['/tmp/project-4170'],
    startupWorkspaces: ['/tmp/project-4170'],
    primaryWorkspace: '/tmp/project-4170',
    startedAt: '2026-12-23T00:00:00.000Z',
    auth: 'bearer',
    web: true,
    requireAuth: true,
    logPath: '/tmp/daemon.log',
    managedLocal: {
      enabled: true,
      dataDirectory: '/tmp/managed-local-data',
      approvalMode: 'default',
    },
  };
}

function minimalOpsPayload(
  workerGateway?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    overallStatus: 'ok',
    java: { status: 'up', actuatorStatus: 'UP' },
    harness: { status: 'ok', state: 'ACCEPTING' },
    ...(workerGateway ? { workerGateway } : {}),
  };
}

describe('daemon-managed worker-gateway wiring', () => {
  describe('buildManagedLocalWorkerGatewayChildEnv', () => {
    it('defaults to off and normalizes valid opt-in URLs', () => {
      expect(buildManagedLocalWorkerGatewayChildEnv({}, {})).toEqual({});
      expect(
        buildManagedLocalWorkerGatewayChildEnv(
          { workerGateway: false },
          { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true' },
        ),
      ).toEqual({ QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false' });
      expect(
        buildManagedLocalWorkerGatewayChildEnv({
          workerGatewayUrl: 'https://gw.example.com/',
        }),
      ).toEqual({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.com',
      });
      expect(
        buildManagedLocalWorkerGatewayChildEnv(
          { workerGateway: true },
          { QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: '/opt/gw.js' },
        ),
      ).toEqual({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: '/opt/gw.js',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
      });
      expect(
        buildManagedLocalWorkerGatewayChildEnv(
          {},
          {
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false',
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'ftp://ignored.invalid',
          },
        ),
      ).toEqual({ QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false' });
    });

    it('rejects invalid URLs, booleans, ports, port collisions, and missing spawn entry', () => {
      expect(() =>
        buildManagedLocalWorkerGatewayChildEnv({
          workerGatewayUrl: 'ftp://gw.example.com',
        }),
      ).toThrow(/must use http:\/\/ or https:\/\//);
      expect(() =>
        buildManagedLocalWorkerGatewayChildEnv({ workerGateway: true }, {}),
      ).toThrow(/Spawn mode requires entryPath/);

      const invalidEnvs: NodeJS.ProcessEnv[] = [
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'maybe' },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: '/opt/gw.js',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '99999',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: '/opt/gw.js',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18880',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18880',
        },
      ];
      for (const env of invalidEnvs) {
        expect(() => buildManagedLocalWorkerGatewayChildEnv({}, env)).toThrow(
          /Invalid boolean value|Invalid worker gateway publicPort|conflicts with providerPort/,
        );
      }
    });
  });

  describe('buildManagedLocalRestartPlan & runDaemonRestart', () => {
    it('fails invalid gateway configs before stopping or starting the daemon', async () => {
      const record = makeManagedRecord();
      const invalidEnvs: NodeJS.ProcessEnv[] = [
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true' },
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'maybe' },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: '/opt/gw.js',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '99999',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: '/opt/gw.js',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18880',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18880',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: '/opt/gw.js',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '4170',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '4171',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '4172',
        },
      ];
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        for (const env of invalidEnvs) {
          const plan = buildManagedLocalRestartPlan(
            record,
            {},
            process.execPath,
            ['cli.js'],
            env,
          );
          expect('error' in plan).toBe(true);
          const run = vi.fn(() => ({ status: 0 }));
          const deps: DaemonRestartDeps = {
            run,
            entries: () => [],
            hostedBy: () => false,
            validateWorkspaces: async () => undefined,
            rejectsToken: async () => false,
          };
          await expect(runDaemonRestart(record, plan, deps)).resolves.toBe(1);
          expect(run).not.toHaveBeenCalled();
        }
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it('accepts valid external and spawn gateway configs and normalizes the recorded env', () => {
      const record = makeManagedRecord();
      const externalPlan = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.com///',
        },
      );
      expect('error' in externalPlan).toBe(false);
      if (!('error' in externalPlan)) {
        expect(
          externalPlan.env?.['QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL'],
        ).toBe('https://gw.example.com');
      }

      const spawnPlan = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: '/opt/gw.js',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18880',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18881',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18882',
        },
      );
      expect('error' in spawnPlan).toBe(false);
      if (!('error' in spawnPlan)) {
        expect(spawnPlan.env?.['QWEN_MANAGED_LOCAL_WORKER_GATEWAY']).toBe(
          'true',
        );
        expect(spawnPlan.env?.['QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY']).toBe(
          '/opt/gw.js',
        );
      }
    });
  });

  describe('ops detail workerGateway schema and display', () => {
    it('validates workerGateway and shows spawn/external mode in text detail', async () => {
      const record = makeManagedRecord();
      const fetchWith = (payload: Record<string, unknown>) =>
        fetchManagedLocalOpsDetail(
          record,
          true,
          'tok',
          1_500,
          async () => new Response(JSON.stringify(payload), { status: 200 }),
        );

      const external = await fetchWith(
        minimalOpsPayload({
          enabled: true,
          mode: 'external',
          healthy: true,
          publicUrl: 'http://127.0.0.1:8780',
        }),
      );
      expect(typeof external).toBe('object');
      expect(
        formatManagedLocalOpsDetail(
          record,
          external as ManagedLocalOpsStatusResponse,
          (value) => value,
        ),
      ).toContain('workerGateway=external:healthy(http://127.0.0.1:8780)');

      const spawn = await fetchWith(
        minimalOpsPayload({
          enabled: true,
          mode: 'spawn',
          healthy: false,
        }),
      );
      expect(typeof spawn).toBe('object');
      expect(
        formatManagedLocalOpsDetail(
          record,
          spawn as ManagedLocalOpsStatusResponse,
          (value) => value,
        ),
      ).toContain('workerGateway=spawn:unhealthy');

      const invalid = await fetchWith(
        minimalOpsPayload({
          enabled: true,
          mode: 'bogus',
          healthy: true,
        }),
      );
      expect(invalid).toBe('invalid managed ops status response');
    });
  });
});
