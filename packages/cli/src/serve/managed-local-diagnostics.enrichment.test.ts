/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import {
  collectManagedLocalOpsStatus,
  parseLinuxBootTimeSeconds,
  resolveWorkerStartedAt,
} from './managed-local-diagnostics.js';
import { readManagedLocalRuntimeMetadata } from './managed-local-runtime.js';
import type { ManagedLocalWebOptions } from './managed-local-web.js';

const SECRET_TOKEN = 'sk_secret_token_9876543210abcdef';

describe('managed-local diagnostics enrichment (Step 1)', () => {
  let rootDir: string;
  let dataDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), 'qwen-managed-enrich-'));
    dataDir = path.join(rootDir, 'managed-local');
    await mkdir(path.join(dataDir, 'harness'), { recursive: true });
    await mkdir(path.join(dataDir, 'database'), { recursive: true });
    await mkdir(path.join(dataDir, 'logs'), { recursive: true });
    await mkdir(path.join(dataDir, 'backups', '2026-12-15-v1'), {
      recursive: true,
    });
    await mkdir(path.join(dataDir, 'workspaces', 'ws-1'), { recursive: true });
    await mkdir(path.join(dataDir, 'runtime'), { recursive: true });
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  function makeOptions(
    overrides: Partial<ManagedLocalWebOptions> = {},
  ): ManagedLocalWebOptions {
    return {
      javaUrl: 'http://127.0.0.1:41999',
      signingKey: 'sig_key_0123456789abcdef0123456789abcdef',
      tenantId: 'local',
      actorId: 'owner',
      productScope: 'local:test-install',
      agentId: 'qwen-code',
      dataDirectory: dataDir,
      localOps: {
        startedAt: '2026-12-15T00:00:00.000Z',
        javaPid: 41001,
        harnessPid: 41002,
        redactedSecrets: [SECRET_TOKEN],
        runtimeInfo: {
          cliVersion: '0.30.6',
          javaVersion: '21.0.12',
          javaSource: 'bundled',
          serverSha256Prefix: 'abcdef012345',
          approvalMode: 'auto-edit',
          modelCount: 3,
          defaultModelId: 'qwen3-coder-plus',
          mcpManifestActive: true,
          hookManifestActive: false,
        },
      },
      ...overrides,
    };
  }

  it('collects Actuator component details (redacted), Harness suspension/bootId, storage breakdown/backups, worker RSS/startedAt, and runtime config', async () => {
    await writeFile(
      path.join(dataDir, 'database', 'managed.mv.db'),
      'a'.repeat(1000),
    );
    await writeFile(path.join(dataDir, 'logs', 'server.log'), 'b'.repeat(200));
    await writeFile(
      path.join(dataDir, 'backups', '2026-12-15-v1', 'managed.mv.db'),
      'c'.repeat(400),
    );
    await writeFile(
      path.join(dataDir, 'workspaces', 'ws-1', 'file.txt'),
      'd'.repeat(300),
    );
    await writeFile(
      path.join(dataDir, 'storage-meta.json'),
      JSON.stringify({
        schemaVersion: 1,
        lastSuccessfulCliVersion: '0.30.5',
        lastBackupAt: '2026-12-14T12:00:00.000Z',
        lastBackupReason: 'version-upgrade',
      }),
    );

    const workerRecord = JSON.stringify({
      state: 'READY',
      pid: 51001,
      started: 'instant:2026-12-15T00:00:05.000Z',
      version: 2,
      handle: JSON.stringify({
        resourceId: 'worker-resource-abcdef123456',
        bootId: 'boot-1',
      }),
    });
    await writeFile(path.join(dataDir, 'runtime', 'w1.json'), workerRecord);

    await writeFile(
      path.join(dataDir, 'harness', HOSTED_HARNESS_HEALTH_FILENAME),
      JSON.stringify({
        format: HOSTED_HARNESS_HEALTH_FORMAT,
        pid: 41002,
        instanceId: 'managed-local',
        bootId: 'boot-1',
        startedAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:19.000Z',
        lastPollAt: '2026-12-15T00:00:19.000Z',
        state: 'ACCEPTING',
        pollStatus: 'ok',
        suspension: {
          cleanSuspensions: 7,
          revertedAttempts: 1,
          eligibilityFailures: 0,
          blockedTeardowns: 2,
          openBusyRefusals: 0,
          coldOpens: 4,
          coldOpenTotalMs: 1200,
          approvalColdOpens: 1,
          parkRefusals: { wake_owned: 2, mcp_not_parkable: 1 },
        },
      }),
    );

    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          status: 'DOWN',
          components: {
            readinessState: {
              status: 'UP',
              details: { state: 'ACCEPTING_TRAFFIC' },
            },
            db: {
              status: 'DOWN',
              details: {
                error: `H2 lock failed with ${SECRET_TOKEN}\n\tat com.alibaba.StackTrace(Line:1)`,
                password: 'must-not-appear',
              },
            },
            harnessContract: {
              status: 'DOWN',
              details: {
                reason: 'capability digest mismatch',
                harnessToken: 'also-secret',
              },
            },
          },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      );

    const sampledPids: number[][] = [];
    const status = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => Date.parse('2026-12-15T00:00:20.000Z'),
      fetchImpl,
      processAlive: (pid) => pid === 41001 || pid === 41002 || pid === 51001,
      readLinuxProcStat: async () => null,
      readLinuxBootId: async () => 'boot-1',
      readProcessRssBytes: async (pids) => {
        sampledPids.push([...pids]);
        return new Map([
          [41001, 500 * 1024 * 1024],
          [41002, 120 * 1024 * 1024],
          [51001, 80 * 1024 * 1024],
        ]);
      },
    });

    // Batched once across Java, Harness, and alive workers.
    expect(sampledPids).toHaveLength(1);
    expect(sampledPids[0]).toEqual([41001, 41002, 51001]);

    // Java Actuator component details extracted & redacted; UP component omitted.
    expect(status.java.componentDetails).toEqual({
      db: 'H2 lock failed with <redacted>',
      harnessContract: 'capability digest mismatch',
    });
    expect(JSON.stringify(status.java.componentDetails)).not.toContain(
      SECRET_TOKEN,
    );
    expect(status.java.rssBytes).toBe(500 * 1024 * 1024);

    // Harness bootId, suspension, and RSS.
    expect(status.harness.bootId).toBe('boot-1');
    expect(status.harness.rssBytes).toBe(120 * 1024 * 1024);
    expect(status.harness.suspension).toEqual({
      cleanSuspensions: 7,
      revertedAttempts: 1,
      eligibilityFailures: 0,
      blockedTeardowns: 2,
      openBusyRefusals: 0,
      coldOpens: 4,
      coldOpenTotalMs: 1200,
      approvalColdOpens: 1,
      parkRefusalTotal: 3,
    });

    // Storage breakdown & backup meta.
    expect(status.storage.databaseBytes).toBe(1000);
    expect(status.storage.logsBytes).toBe(200);
    expect(status.storage.backupsBytes).toBe(400);
    expect(status.storage.workspacesBytes).toBe(300);
    expect(status.storage.runtimeBytes).toBe(Buffer.byteLength(workerRecord));
    expect(status.storage.backupMeta).toEqual({
      lastSuccessfulCliVersion: '0.30.5',
      lastBackupAt: '2026-12-14T12:00:00.000Z',
      lastBackupReason: 'version-upgrade',
      backupCount: 1,
    });

    // Workers RSS & startedAt.
    expect(status.workers.totalRssBytes).toBe(80 * 1024 * 1024);
    expect(status.workers.rssSampled).toBe(1);
    expect(status.workers.items[0]).toMatchObject({
      id: 'worker-resou',
      pid: 51001,
      rssBytes: 80 * 1024 * 1024,
      startedAt: '2026-12-15T00:00:05.000Z',
    });

    // Runtime config & total Managed stack RSS (sum across unique sampled PIDs).
    expect(status.runtime).toEqual({
      cliVersion: '0.30.6',
      javaVersion: '21.0.12',
      javaSource: 'bundled',
      serverSha256Prefix: 'abcdef012345',
      approvalMode: 'auto-edit',
      modelCount: 3,
      defaultModelId: 'qwen3-coder-plus',
      mcpManifestActive: true,
      hookManifestActive: false,
      totalManagedRssBytes: 700 * 1024 * 1024,
    });
  });

  it('deduplicates shared PIDs when summing totalManagedRssBytes and ignores malformed suspension or symlinked storage-meta', async () => {
    // Point the symlink at *valid JSON* outside the data dir: a non-JSON target
    // would be rejected as invalid_json even without O_NOFOLLOW, letting a
    // guard-removal mutant survive.
    const externalMeta = path.join(rootDir, 'external-storage-meta.json');
    await writeFile(
      externalMeta,
      JSON.stringify({
        schemaVersion: 1,
        lastSuccessfulCliVersion: '9.9.9',
        lastBackupAt: '2026-12-14T12:00:00.000Z',
        lastBackupReason: 'version-upgrade',
      }),
    );
    await symlink(externalMeta, path.join(dataDir, 'storage-meta.json'));
    await writeFile(
      path.join(dataDir, 'harness', HOSTED_HARNESS_HEALTH_FILENAME),
      JSON.stringify({
        format: HOSTED_HARNESS_HEALTH_FORMAT,
        pid: 41001,
        instanceId: 'managed-local',
        startedAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:19.000Z',
        lastPollAt: '2026-12-15T00:00:19.000Z',
        state: 'ACCEPTING',
        pollStatus: 'ok',
        suspension: { cleanSuspensions: -1 },
      }),
    );

    const status = await collectManagedLocalOpsStatus(
      makeOptions({
        localOps: {
          startedAt: '2026-12-15T00:00:00.000Z',
          javaPid: 41001,
          harnessPid: 41001,
        },
      }),
      {
        now: () => Date.parse('2026-12-15T00:00:20.000Z'),
        fetchImpl: async () =>
          new Response(JSON.stringify({ status: 'UP', components: {} }), {
            status: 200,
          }),
        processAlive: () => true,
        readProcessRssBytes: async () => new Map([[41001, 256 * 1024 * 1024]]),
      },
    );

    expect(status.harness.suspension).toBeUndefined();
    expect(status.storage.backupMeta).toEqual({ backupCount: 1 });
    expect(status.runtime?.totalManagedRssBytes).toBe(256 * 1024 * 1024);
  });

  it('derives startedAt for real Linux ticks:<n> worker records from boot time and fails closed without it', async () => {
    const ticks = 12345;
    const bootTimeSeconds = 1_766_000_000;
    // Real `/proc/<pid>/stat` shape: starttime is field 22, i.e. index 19 after ')'.
    const statText = `51001 (node) ${['S', ...Array(18).fill('0'), String(ticks)].join(' ')}\n`;
    await writeFile(
      path.join(dataDir, 'runtime', 'w-ticks.json'),
      JSON.stringify({
        state: 'READY',
        pid: 51001,
        started: `ticks:${ticks}`,
        version: 2,
        handle: JSON.stringify({
          resourceId: 'worker-ticks-abcdef123456',
          bootId: 'boot-1',
        }),
      }),
    );

    const deps = {
      now: () => Date.parse('2026-12-15T00:00:20.000Z'),
      fetchImpl: async () =>
        new Response(JSON.stringify({ status: 'UP', components: {} }), {
          status: 200,
        }),
      processAlive: () => true,
      readLinuxProcStat: async () => statText,
      readLinuxBootId: async () => 'boot-1',
      readProcessRssBytes: async () => new Map([[51001, 64 * 1024 * 1024]]),
    } as const;

    const withBootTime = await collectManagedLocalOpsStatus(makeOptions(), {
      ...deps,
      readLinuxBootTimeSeconds: async () => bootTimeSeconds,
    });
    expect(withBootTime.workers.items[0]).toMatchObject({
      pid: 51001,
      alive: true,
      startedAt: '2025-12-17T19:35:23.450Z',
    });

    const withoutBootTime = await collectManagedLocalOpsStatus(makeOptions(), {
      ...deps,
      readLinuxBootTimeSeconds: async () => null,
    });
    expect(withoutBootTime.workers.items[0]?.startedAt).toBeUndefined();
  });

  it('parses btime and resolves worker start identities across ticks/instant/ISO forms', () => {
    expect(
      parseLinuxBootTimeSeconds('cpu  1 2 3\nbtime 1766000000\nprocesses 9\n'),
    ).toBe(1_766_000_000);
    expect(parseLinuxBootTimeSeconds('cpu  1 2 3\n')).toBeNull();
    expect(parseLinuxBootTimeSeconds('btime 0\n')).toBeNull();
    expect(parseLinuxBootTimeSeconds('btime not-a-number\n')).toBeNull();

    expect(resolveWorkerStartedAt('ticks:0', 1_766_000_000)).toBe(
      '2025-12-17T19:33:20.000Z',
    );
    expect(resolveWorkerStartedAt('ticks:12345', null)).toBeNull();
    expect(resolveWorkerStartedAt('ticks:12345', 0)).toBeNull();
    expect(resolveWorkerStartedAt('ticks:12345', -1)).toBeNull();
    expect(resolveWorkerStartedAt('ticks:12345', 1.5)).toBeNull();
    expect(resolveWorkerStartedAt('ticks:abc', 1_766_000_000)).toBeNull();
    expect(
      resolveWorkerStartedAt('instant:2026-12-15T00:00:05.000Z', null),
    ).toBe('2026-12-15T00:00:05.000Z');
    expect(resolveWorkerStartedAt('2026-12-15T00:00:05.000Z', null)).toBe(
      '2026-12-15T00:00:05.000Z',
    );
    expect(resolveWorkerStartedAt('', 1_766_000_000)).toBeNull();
  });

  it('reads runtime metadata from manifest.json and jre/release without failing on missing files', async () => {
    const runtimeDir = path.join(rootDir, 'runtime-pkg');
    await mkdir(path.join(runtimeDir, 'jre'), { recursive: true });
    const jarBytes = Buffer.from('jar-payload');
    const sha = createHash('sha256').update(jarBytes).digest('hex');
    await writeFile(path.join(runtimeDir, 'server.jar'), jarBytes);
    await writeFile(
      path.join(runtimeDir, 'jre', 'release'),
      'JAVA_VERSION="21.0.7"\n',
    );
    await writeFile(
      path.join(runtimeDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        cliVersion: '0.30.6',
        javaMajor: 21,
        serverSha256: sha,
      }),
    );

    expect(
      await readManagedLocalRuntimeMetadata({
        serverJar: path.join(runtimeDir, 'server.jar'),
      }),
    ).toEqual({
      cliVersion: '0.30.6',
      javaSource: 'bundled',
      javaVersion: '21.0.7',
      serverSha256Prefix: sha.slice(0, 12),
    });

    expect(
      await readManagedLocalRuntimeMetadata({
        serverJar: path.join(rootDir, 'missing', 'server.jar'),
      }),
    ).toEqual({});
  });

  it('falls back to key=value Actuator details for non-UP components while skipping sensitive keys, capping at 3 entries, and truncating at 200 chars', async () => {
    const longPath = `/var/data/${'segment-'.repeat(35)}managed`;
    const status = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => Date.parse('2026-12-15T00:00:20.000Z'),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            status: 'DOWN',
            components: {
              diskSpace: {
                status: 'DOWN',
                details: {
                  apiKey: 'unknown-api-key-value',
                  accessToken: 'unknown-access-token',
                  dbPassword: 'unknown-db-password',
                  authHeader: 'Bearer unknown-header',
                  free: 1024,
                  threshold: 10485760,
                  path: `${longPath}\nsecond-line-should-drop`,
                  fourthKey: 'must-be-capped-out',
                  fifthKey: 'also-capped-out',
                },
              },
              customCheck: {
                status: 'DOWN',
                details: {
                  credentialBlob: 'must-skip-credential',
                  nestedObj: { ignored: true },
                  code: `E_FAIL_${SECRET_TOKEN}`,
                  retries: 3,
                  healthy: false,
                  extra: 'dropped-by-3-cap',
                },
              },
              onlySecrets: {
                status: 'DOWN',
                details: {
                  secretKey: 'hidden',
                  cookieValue: 'hidden',
                },
              },
            },
          }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        ),
      processAlive: () => true,
      readProcessRssBytes: async () => new Map(),
    });

    const diskDetail = status.java.componentDetails?.['diskSpace'];
    expect(diskDetail).toBeDefined();
    expect(diskDetail).toMatch(
      /^free=1024, threshold=10485760, path=\/var\/data\//,
    );
    expect(diskDetail!.endsWith('…')).toBe(true);
    expect(diskDetail!.length).toBe(201);
    expect(diskDetail).not.toContain('unknown-api-key-value');
    expect(diskDetail).not.toContain('unknown-access-token');
    expect(diskDetail).not.toContain('unknown-db-password');
    expect(diskDetail).not.toContain('unknown-header');
    expect(diskDetail).not.toContain('second-line-should-drop');
    expect(diskDetail).not.toContain('fourthKey');
    expect(diskDetail).not.toContain('fifthKey');

    expect(status.java.componentDetails?.['customCheck']).toBe(
      'code=E_FAIL_<redacted>, retries=3, healthy=false',
    );
    expect(status.java.componentDetails?.['onlySecrets']).toBeUndefined();
  });
});
