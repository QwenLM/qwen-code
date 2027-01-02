/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as runtimeInfo from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedLocalOpsStatusResponse } from '@qwen-code/sdk/daemon';
import type { DaemonDiscoveryRecord } from '../../daemon-discovery.js';
import { openManagedLocalState } from '../../managed-local-state.js';
import {
  resetWorkerGatewaySqliteProbeForTesting,
  resolveDefaultManagedWorkerGatewayEntry,
} from '../../managed-local-worker-gateway.js';
import { runDaemonRestart, type DaemonRestartDeps } from './daemon.js';
import {
  buildManagedLocalRestartPlan,
  buildManagedLocalWorkerGatewayChildEnv,
  fetchManagedLocalOpsDetail,
  formatManagedLocalOpsDetail,
  prepareManagedStartChildEnv,
  validateManagedLocalRestartDatabase,
  validateManagedStartOptions,
} from './daemon-managed.js';

const { probe } = vi.hoisted(() => ({ probe: vi.fn(() => ({ status: 0 })) }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: probe,
}));

const VALID_PROVIDER_TOKEN = 'provider-token-valid-1234567890';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  probe.mockReset();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function makeManagedRecord(
  overrides: Partial<DaemonDiscoveryRecord> = {},
): DaemonDiscoveryRecord {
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
    ...overrides,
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
    it('defaults to off and normalizes valid opt-in env URLs', () => {
      expect(buildManagedLocalWorkerGatewayChildEnv({})).toEqual({});
      expect(
        buildManagedLocalWorkerGatewayChildEnv({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false',
        }),
      ).toEqual({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false',
      });
      expect(
        buildManagedLocalWorkerGatewayChildEnv({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.com/',
        }),
      ).toEqual({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.com',
      });
      expect(
        buildManagedLocalWorkerGatewayChildEnv({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: ` ${process.execPath} `,
        }),
      ).toEqual({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
      });
      expect(
        buildManagedLocalWorkerGatewayChildEnv({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'ftp://ignored.invalid',
        }),
      ).toEqual({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false',
      });
      expect(
        buildManagedLocalWorkerGatewayChildEnv({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.test',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN: 'tiny',
        }),
      ).toEqual({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.test',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN: 'tiny',
      });
      expect(
        buildManagedLocalWorkerGatewayChildEnv({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
        }),
      ).toEqual({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
      });
    });

    it('rejects invalid URLs, booleans, ports, port collisions, and missing spawn entry files', () => {
      expect(() =>
        buildManagedLocalWorkerGatewayChildEnv({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'ftp://gw.example.com',
        }),
      ).toThrow(/must use http:\/\/ or https:\/\//);
      expect(() =>
        buildManagedLocalWorkerGatewayChildEnv({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY:
            '/definitely/missing/worker-gateway-cli.js',
        }),
      ).toThrow(/entry file does not exist/);

      const invalidEnvs: NodeJS.ProcessEnv[] = [
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'maybe' },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '99999',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18880',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18880',
        },
      ];
      for (const env of invalidEnvs) {
        expect(() => buildManagedLocalWorkerGatewayChildEnv(env)).toThrow(
          /Invalid boolean value|Invalid worker gateway publicPort|conflicts with providerPort/,
        );
      }
    });

    it('validates entry files against the provided child cwd', async () => {
      const cwd = await makeTempDir('worker-gateway-cwd-');
      await writeFile(path.join(cwd, 'worker-gateway-cli.js'), '// entry\n');
      expect(
        buildManagedLocalWorkerGatewayChildEnv(
          {
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: 'worker-gateway-cli.js',
          },
          cwd,
        ),
      ).toMatchObject({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: 'worker-gateway-cli.js',
      });
      expect(() =>
        buildManagedLocalWorkerGatewayChildEnv(
          {
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: 'worker-gateway-cli.js',
          },
          path.join(cwd, 'missing-cwd'),
        ),
      ).toThrow(/entry file does not exist/);
    });
  });

  describe('gateway interpreter without SQLite', () => {
    const command = path.resolve('standalone/node/bin/node');
    const env = { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true' };

    beforeEach(() => {
      // Each case starts with a cold probe memo; failures are memoized too.
      resetWorkerGatewaySqliteProbeForTesting();
      vi.spyOn(runtimeInfo, 'getJsInterpreterCommand').mockReturnValue({
        command,
        runtime: 'node',
      });
      probe.mockReturnValue({ status: 1 });
    });

    it('refuses to stop the daemon when the gateway was explicitly enabled', async () => {
      const record = makeManagedRecord();
      const plan = buildManagedLocalRestartPlan(
        record,
        {},
        command,
        ['cli.js'],
        env,
      );
      expect(plan.error).toMatch(/node:sqlite.*22\.13/);
      expect(probe).toHaveBeenCalledWith(
        command,
        expect.arrayContaining([expect.stringContaining('node:sqlite')]),
        expect.objectContaining({ env: {} }),
      );
      const run = vi.fn(() => ({ status: 0 }));
      vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      await expect(
        runDaemonRestart(record, plan, {
          run,
          entries: () => [],
          hostedBy: () => false,
          validateWorkspaces: async () => undefined,
          rejectsToken: async () => false,
        }),
      ).resolves.toBe(1);
      expect(run).not.toHaveBeenCalled();
    });

    it('restarts with the implicit gateway disabled instead of stranding the daemon', () => {
      const plan = buildManagedLocalRestartPlan(
        makeManagedRecord(),
        {},
        command,
        ['cli.js'],
        {},
      );
      expect(plan.error).toBeUndefined();
      expect(probe).toHaveBeenCalled();
    });

    it('checks an explicit official entry even on a wildcard binding with a token', () => {
      const entry = resolveDefaultManagedWorkerGatewayEntry();
      expect(entry).toBeDefined();
      expect(() =>
        buildManagedLocalWorkerGatewayChildEnv({
          ...env,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: entry,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_HOST: '0.0.0.0',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN: 'explicit-token',
        }),
      ).toThrow(/node:sqlite.*22\.13/);
    });

    it('skips the SQLite check for disabled, custom and external gateways', () => {
      for (const overrides of [
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath },
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.test' },
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false' },
      ]) {
        const input = { ...env, ...overrides };
        expect(buildManagedLocalWorkerGatewayChildEnv(input)).toEqual(input);
      }
      expect(probe).not.toHaveBeenCalled();
    });
  });

  describe('buildManagedLocalRestartPlan & runDaemonRestart', () => {
    it('fails invalid gateway configs before stopping or starting the daemon', async () => {
      const record = makeManagedRecord();
      const dbRoot = await makeTempDir('restart-gw-db-');
      const dbDirectory = path.join(dbRoot, 'db-as-directory');
      await mkdir(dbDirectory);
      const dbFileParent = path.join(dbRoot, 'not-a-directory');
      await writeFile(dbFileParent, 'x');
      const existingDb = path.join(dbRoot, 'existing.db');
      await writeFile(existingDb, '');
      const invalidEnvs: NodeJS.ProcessEnv[] = [
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'maybe' },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MAX_PAYLOAD_BYTES: '-1',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MAX_PAYLOAD_BYTES: '2147418112',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY:
            '/definitely/missing/worker-gateway-cli.js',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_HOST: '0.0.0.0',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_ORIGIN:
            'https://proxy.example.test/prefix',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.test',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_URL:
            'http://127.0.0.1:8781',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN: 'short-token',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_ID: 'worker-gateway',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '99999',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18880',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18880',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '4170',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '4171',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '4172',
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH: dbDirectory,
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH: path.join(
            dbFileParent,
            'worker-gateway.db',
          ),
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH: `file:${existingDb}?mode=ro`,
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH: `file:${existingDb}?mode=MEMORY`,
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH: `file:${path.join(dbRoot, 'duplicate.db')}?mode=invalid&mode=memory`,
        },
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH: `file:${path.join(dbRoot, 'missing', 'db')}?MODE=memory`,
        },
      ];
      const dbPaths = [
        `file:${dbDirectory}?mode=rwc`,
        `file:${path.join(dbRoot, 'missing.db')}?mo%64e=rw`,
        `file:${dbDirectory}?MODE=memory`,
        'file::memory:?mode=ro&mode=rw',
        'file::memory:?mode=rw&cache=bogus',
        `file:${existingDb}?mode=rwc&immutable=1`,
        `file:${path.join(dbRoot, 'immutable.db')}?mode=rwc&immutable=true`,
      ];
      let restoreAliasDir: (() => Promise<void>) | undefined;
      if (process.platform !== 'win32') {
        const dangling = path.join(dbRoot, 'dangling.db');
        await symlink('missing/target.db', dangling);
        dbPaths.push(dangling);
      }
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const readOnlyDb = path.join(dbRoot, 'readonly.db');
        await writeFile(readOnlyDb, '');
        await chmod(readOnlyDb, 0o444);
        dbPaths.push(readOnlyDb, `file:${readOnlyDb}?mode=rw`);
        const writeOnlyDb = path.join(dbRoot, 'writeonly.db');
        await writeFile(writeOnlyDb, '');
        await chmod(writeOnlyDb, 0o200);
        dbPaths.push(writeOnlyDb, `file:${writeOnlyDb}?mode=rw`);
        const actualDir = path.join(dbRoot, 'alias-actual');
        await mkdir(actualDir);
        const actualDb = path.join(actualDir, 'gateway.db');
        await writeFile(actualDb, '');
        await chmod(actualDb, 0o600);
        const aliasDb = path.join(dbRoot, 'alias.db');
        await symlink(actualDb, aliasDb);
        await chmod(actualDir, 0o555);
        restoreAliasDir = async () => {
          await chmod(actualDir, 0o755);
        };
        dbPaths.push(aliasDb, `file:${aliasDb}?mode=rw`);
      }
      for (const dbPath of dbPaths) {
        invalidEnvs.push({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH: dbPath,
        });
      }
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
        await restoreAliasDir?.();
        stderrSpy.mockRestore();
      }
    });

    it('accepts valid external and spawn gateway configs, including relative entries in the serve workspace cwd', async () => {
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
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN:
            VALID_PROVIDER_TOKEN,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18880',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18881',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18882',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MAX_PAYLOAD_BYTES: '2147418111',
        },
      );
      expect('error' in spawnPlan).toBe(false);
      if (!('error' in spawnPlan)) {
        expect(spawnPlan.env?.['QWEN_MANAGED_LOCAL_WORKER_GATEWAY']).toBe(
          'true',
        );
        expect(spawnPlan.env?.['QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY']).toBe(
          process.execPath,
        );
        expect(
          spawnPlan.env?.[
            'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MAX_PAYLOAD_BYTES'
          ],
        ).toBe('2147418111');
      }

      const wildcardWithManagementToken = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_HOST: '0.0.0.0',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN:
            'management-token-123456',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_ORIGIN:
            'https://proxy.example.test',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18880',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18881',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18882',
        },
      );
      expect('error' in wildcardWithManagementToken).toBe(false);

      const workspaceDir = await makeTempDir('restart-ws-');
      await writeFile(path.join(workspaceDir, 'gw.js'), '// entry\n');
      const relativeRecord = makeManagedRecord({
        workspaces: [workspaceDir],
        startupWorkspaces: [workspaceDir],
        primaryWorkspace: workspaceDir,
      });
      const relativePlan = buildManagedLocalRestartPlan(
        relativeRecord,
        {},
        process.execPath,
        ['cli.js'],
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: 'gw.js',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN:
            VALID_PROVIDER_TOKEN,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18880',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18881',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18882',
        },
      );
      expect('error' in relativePlan).toBe(false);
    });

    it('rejects worker-gateway ports colliding with persisted Java port and allows reusing persisted internalPort when channels are not replayed', async () => {
      const dataDirectory = await makeTempDir('restart-state-ports-');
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
          javaPort: 18880,
          harnessPort: 18881,
          internalPort: 18882,
        }),
        { mode: 0o600 },
      );
      const record = makeManagedRecord({
        managedLocal: {
          enabled: true,
          dataDirectory,
          approvalMode: 'default',
        },
      });
      const baseEnv = {
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN: VALID_PROVIDER_TOKEN,
      };
      const conflictingPlan = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        {
          ...baseEnv,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18880',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18890',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18891',
        },
      );
      expect('error' in conflictingPlan).toBe(false);
      const run = vi.fn(() => ({ status: 0 }));
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        await expect(
          runDaemonRestart(record, conflictingPlan, {
            run,
            entries: () => [],
            hostedBy: () => false,
            validateWorkspaces: async () => undefined,
            rejectsToken: async () => false,
          }),
        ).resolves.toBe(1);
        expect(run).not.toHaveBeenCalled();
        expect(stderrSpy).toHaveBeenCalledWith(
          expect.stringMatching(
            /publicPort \(18880\) conflicts with Java control plane port 18880/,
          ),
        );

        const reuseInternalPortPlan = buildManagedLocalRestartPlan(
          record,
          {},
          process.execPath,
          ['cli.js'],
          {
            ...baseEnv,
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18890',
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18882',
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18891',
          },
        );
        expect('error' in reuseInternalPortPlan).toBe(false);
        if (!('error' in reuseInternalPortPlan)) {
          await expect(
            validateManagedLocalRestartDatabase(record, reuseInternalPortPlan),
          ).resolves.toBeUndefined();
        }
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it('validates the default worker-gateway dbPath under the persisted managed-local data directory before stop', async () => {
      const dataDirectory = await makeTempDir('restart-default-dbpath-');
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
          javaPort: 18880,
          harnessPort: 18881,
        }),
        { mode: 0o600 },
      );
      const record = makeManagedRecord({
        managedLocal: {
          enabled: true,
          dataDirectory,
          approvalMode: 'default',
        },
      });
      const gatewayEnv = {
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN: VALID_PROVIDER_TOKEN,
      };
      const planBefore = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        gatewayEnv,
      );
      expect('error' in planBefore).toBe(false);
      await writeFile(path.join(dataDirectory, 'worker-gateway'), 'x');
      if (!('error' in planBefore)) {
        await expect(
          validateManagedLocalRestartDatabase(record, planBefore),
        ).rejects.toThrow(/dbPath parent is not a directory/);
      }
      const planAfter = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        gatewayEnv,
      );
      expect('error' in planAfter).toBe(true);
      if ('error' in planAfter) {
        expect(planAfter.error).toMatch(/dbPath parent is not a directory/);
      }
      const defaultPlan = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        {},
      );
      expect('error' in defaultPlan).toBe(false);
      if (!('error' in defaultPlan)) {
        await expect(
          validateManagedLocalRestartDatabase(record, defaultPlan),
        ).rejects.toThrow(/dbPath parent is not a directory/);
      }
    });

    it('validates worker-gateway preflight against the effective managed data dir instead of the workspace cwd db path', async () => {
      const workspace = await makeTempDir('gw-datadir-workspace-');
      const managedDir = await makeTempDir('gw-datadir-managed-');
      await mkdir(path.join(workspace, 'worker-gateway.db'));
      const env = {
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN: VALID_PROVIDER_TOKEN,
      };
      const record = makeManagedRecord({
        workspaces: [workspace],
        startupWorkspaces: [workspace],
        primaryWorkspace: workspace,
        managedLocal: {
          enabled: true,
          dataDirectory: managedDir,
          approvalMode: 'default',
        },
      });
      const plan = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        env,
      );
      expect('error' in plan).toBe(false);
      expect(() =>
        buildManagedLocalWorkerGatewayChildEnv(env, workspace, managedDir),
      ).not.toThrow();
      const managedConfig = validateManagedStartOptions(
        {
          managed: true,
          web: true,
          'managed-data-dir': managedDir,
        },
        {},
        workspace,
      );
      if (!('managed' in managedConfig) || !managedConfig.managed) {
        throw new Error('expected validated managed options');
      }
      await expect(
        prepareManagedStartChildEnv(
          { ...env, PATH: '/usr/bin' },
          managedConfig,
          undefined,
          workspace,
        ),
      ).resolves.toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')(
      'reports invalid data directories before the default gateway dbPath on daemon start',
      async () => {
        const root = await makeTempDir('daemon-start-data-');
        const dir = path.join(root, 'data');
        const config = validateManagedStartOptions(
          { managed: true, web: true, 'managed-data-dir': dir },
          {},
          root,
        );
        if (!('managed' in config) || !config.managed) {
          throw new Error('expected validated managed options');
        }
        const prepare = () =>
          prepareManagedStartChildEnv({}, config, undefined, root);
        await writeFile(dir, '');
        await expect(prepare()).rejects.toThrow(
          'Managed data directory must be a directory',
        );
        await rm(dir);
        await symlink('missing', dir);
        await expect(prepare()).rejects.toThrow(
          'Managed data directory cannot be a symbolic link',
        );
      },
    );

    it('supports default-gateway EXTERNAL_SHELL restart, checks missing dataDirectory dbPath, honors trusted-local, and detects relaxed profile spellings', async () => {
      const record = makeManagedRecord();
      const shellPlan = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL: 'true' },
      );
      expect('error' in shellPlan).toBe(false);
      if (!('error' in shellPlan)) {
        expect(
          shellPlan.env?.['QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL'],
        ).toBe('true');
      }

      const trustedAllowed = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        { QWEN_MANAGED_AGENT_SECURITY_PROFILE: 'trusted-local' },
      );
      expect('error' in trustedAllowed).toBe(false);

      const trustedBlocked = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        {
          QWEN_MANAGED_AGENT_SECURITY_PROFILE: 'trusted-local',
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'http://127.0.0.1:8780',
        },
      );
      expect('error' in trustedBlocked).toBe(true);
      if ('error' in trustedBlocked) {
        expect(trustedBlocked.error).toBe(
          'trusted-local does not support Worker Gateway.',
        );
      }

      const qwenHome = await mkdtemp(
        path.join(os.tmpdir(), 'daemon-restart-missing-datadir-'),
      );
      tempDirs.push(qwenHome);
      const defaultDir = path.join(qwenHome, 'managed-local');
      await mkdir(defaultDir, { recursive: true });
      await writeFile(path.join(defaultDir, 'worker-gateway'), 'blocker');
      const legacyRecord: DaemonDiscoveryRecord = {
        ...record,
        managedLocal: { enabled: true },
      };
      const legacyPlan = buildManagedLocalRestartPlan(
        legacyRecord,
        {},
        process.execPath,
        ['cli.js'],
        { QWEN_HOME: qwenHome },
      );
      expect('error' in legacyPlan).toBe(true);
      if ('error' in legacyPlan) {
        expect(legacyPlan.error).toMatch(/dbPath parent is not a directory/);
      }

      const managedConfig = validateManagedStartOptions(
        { managed: true, web: true, 'managed-data-dir': defaultDir },
        {},
        qwenHome,
      );
      if (!('managed' in managedConfig) || !managedConfig.managed) {
        throw new Error('expected validated managed options');
      }
      await expect(
        prepareManagedStartChildEnv(
          { PATH: '/usr/bin' },
          managedConfig,
          undefined,
          qwenHome,
        ),
      ).rejects.toThrow(/dbPath parent is not a directory/);
      // Non-canonical spellings are rejected by `serve --managed` itself; the
      // launcher must refuse them too instead of reporting success.
      await expect(
        prepareManagedStartChildEnv(
          {
            PATH: '/usr/bin',
            qwen_managed_agent_security_profile: 'trusted-local',
          },
          managedConfig,
          undefined,
          qwenHome,
        ),
      ).rejects.toThrow(
        /^Use only QWEN_MANAGED_AGENT_SECURITY_PROFILE for Managed startup\.$/,
      );

      await expect(
        prepareManagedStartChildEnv(
          {
            PATH: '/usr/bin',
            qwenManagedAgentSecurityProfile: 'trusted-local',
          },
          managedConfig,
          undefined,
          qwenHome,
        ),
      ).rejects.toThrow(
        /^Use only QWEN_MANAGED_AGENT_SECURITY_PROFILE for Managed startup\.$/,
      );

      await expect(
        prepareManagedStartChildEnv(
          {
            PATH: '/usr/bin',
            QWEN_MANAGED_AGENT_SECURITY_PROFILE: 'trusted-local',
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
          },
          managedConfig,
          undefined,
          qwenHome,
        ),
      ).rejects.toThrow(/^trusted-local does not support Worker Gateway\.$/);

      const teamConfig = validateManagedStartOptions(
        {
          managed: true,
          'managed-only': true,
          team: true,
          web: true,
          'managed-data-dir': defaultDir,
        },
        {},
        qwenHome,
      );
      if (!('managed' in teamConfig) || !teamConfig.managed) {
        throw new Error('expected validated team managed options');
      }
      await expect(
        prepareManagedStartChildEnv(
          { PATH: '/usr/bin' },
          teamConfig,
          undefined,
          qwenHome,
        ),
      ).resolves.toBeUndefined();

      // Legacy discovery record (dataDirectory omitted) with an explicit port
      // colliding with the default data directory's persisted javaPort must
      // fail before stop in validateManagedLocalRestartDatabase.
      const cleanHome = await mkdtemp(
        path.join(os.tmpdir(), 'daemon-restart-legacy-javaport-'),
      );
      tempDirs.push(cleanHome);
      const cleanDefaultDir = path.join(cleanHome, 'managed-local');
      const opened = await openManagedLocalState(cleanDefaultDir);
      const persistedJavaPort = opened.state.javaPort;
      await opened.release();
      const collisionPlan = buildManagedLocalRestartPlan(
        legacyRecord,
        {},
        process.execPath,
        ['cli.js'],
        {
          QWEN_HOME: cleanHome,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT:
            String(persistedJavaPort),
        },
      );
      expect('error' in collisionPlan).toBe(false);
      if (!('error' in collisionPlan)) {
        await expect(
          validateManagedLocalRestartDatabase(legacyRecord, collisionPlan),
        ).rejects.toThrow(/conflicts with Java control plane port/);
      }
    });

    it('rejects an explicit gateway for a directory created under persisted trusted-local', async () => {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), 'daemon-restart-persisted-profile-'),
      );
      tempDirs.push(directory);
      const opened = await openManagedLocalState(directory, {
        securityProfile: 'trusted-local',
      });
      await opened.release();
      const record: DaemonDiscoveryRecord = {
        ...makeManagedRecord(),
        managedLocal: { enabled: true, dataDirectory: directory },
      };
      const plan = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'http://127.0.0.1:8780' },
      );
      expect('error' in plan).toBe(false);
      if ('error' in plan) return;
      await expect(
        validateManagedLocalRestartDatabase(record, plan),
      ).rejects.toThrow(/^trusted-local does not support Worker Gateway\.$/);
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
