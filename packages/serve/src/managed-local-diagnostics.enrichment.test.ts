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
  parseControlPlaneOpsStatus,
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

  it('prefers dynamic resolveHostCliVersion, falls back to static hostCliVersion, and ignores throwing resolvers', async () => {
    const withDynamic = await collectManagedLocalOpsStatus({
      ...makeOptions(),
      localOps: {
        ...makeOptions().localOps!,
        runtimeInfo: {
          ...makeOptions().localOps!.runtimeInfo!,
          hostCliVersion: '0.30.6',
          resolveHostCliVersion: () => '0.31.2',
        },
      },
    });
    expect(withDynamic.runtime?.hostCliVersion).toBe('0.31.2');

    const staticOnly = await collectManagedLocalOpsStatus({
      ...makeOptions(),
      localOps: {
        ...makeOptions().localOps!,
        runtimeInfo: {
          ...makeOptions().localOps!.runtimeInfo!,
          hostCliVersion: '0.30.9',
        },
      },
    });
    expect(staticOnly.runtime?.hostCliVersion).toBe('0.30.9');

    const throwing = await collectManagedLocalOpsStatus({
      ...makeOptions(),
      localOps: {
        ...makeOptions().localOps!,
        runtimeInfo: {
          ...makeOptions().localOps!.runtimeInfo!,
          hostCliVersion: '0.30.8',
          resolveHostCliVersion: () => {
            throw new Error('boom');
          },
        },
      },
    });
    expect(throwing.runtime?.hostCliVersion).toBe('0.30.8');

    // Resolver returning undefined must fall back to the static value.
    const resolverUndefined = await collectManagedLocalOpsStatus({
      ...makeOptions(),
      localOps: {
        ...makeOptions().localOps!,
        runtimeInfo: {
          ...makeOptions().localOps!.runtimeInfo!,
          hostCliVersion: '0.30.7',
          resolveHostCliVersion: () => undefined,
        },
      },
    });
    expect(resolverUndefined.runtime?.hostCliVersion).toBe('0.30.7');

    const absent = await collectManagedLocalOpsStatus({
      ...makeOptions(),
      localOps: {
        ...makeOptions().localOps!,
        runtimeInfo: makeOptions().localOps!.runtimeInfo!,
      },
    });
    expect(absent.runtime?.hostCliVersion).toBeUndefined();
  });

  it('coerces a zero or negative durable worker record version to 1', async () => {
    const runtimeDir = path.join(dataDir, 'runtime');
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(
      path.join(runtimeDir, 'worker-zero.json'),
      JSON.stringify({
        version: 0,
        handle: JSON.stringify({ resourceId: 'w-zero' }),
        state: 'READY',
        pid: 4242,
        started: '',
      }),
    );
    await writeFile(
      path.join(runtimeDir, 'worker-negative.json'),
      JSON.stringify({
        version: -3,
        handle: JSON.stringify({ resourceId: 'w-negative' }),
        state: 'READY',
        pid: 4243,
        started: '',
      }),
    );
    const status = await collectManagedLocalOpsStatus(makeOptions());
    const versions = status.workers.items.map((item) => item.version);
    expect(versions).toHaveLength(2);
    expect(versions.every((v) => v === 1)).toBe(true);
  });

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
      runtimeVersion: '0.30.6',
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

  it('probes /internal/managed-ops/v1/status with harnessToken and surfaces controlPlane', async () => {
    await writeFile(
      path.join(dataDir, 'harness', HOSTED_HARNESS_HEALTH_FILENAME),
      JSON.stringify({
        format: HOSTED_HARNESS_HEALTH_FORMAT,
        state: 'ACCEPTING',
        pollStatus: 'ok',
        pid: 41002,
        updatedAt: '2026-12-19T10:00:00.000Z',
      }),
    );

    const seenHeaders: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      seenHeaders.push({ url, auth: headers.get('authorization') });
      if (url.endsWith('/actuator/health/readiness')) {
        return new Response(JSON.stringify({ status: 'UP' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/internal/managed-ops/v1/status')) {
        return new Response(
          JSON.stringify({
            capturedAt: '2026-12-19T10:00:01.000Z',
            sessions: { active: 4, harnessPlaced: 2 },
            turns: { active: 2, actionParked: 1, recoveryBlocked: 0 },
            pendingActions: 1,
            recoveryBlockedHeads: 0,
            claimBacklog: { count: 1, oldestAgeMs: 4_000 },
            jvm: {
              uptimeMs: 600_000,
              heapUsedBytes: 120_000_000,
              heapCommittedBytes: 256_000_000,
              heapMaxBytes: 1_073_741_824,
              nonHeapUsedBytes: 64_000_000,
              liveThreads: 45,
              gcCount: 7,
              gcTimeMs: 42,
            },
            dataSource: {
              active: 1,
              idle: 2,
              maxActive: 20,
              waitThreads: 0,
              connectErrors: 0,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const status = await collectManagedLocalOpsStatus(
      makeOptions({
        localOps: {
          startedAt: '2026-12-19T09:50:00.000Z',
          javaPid: 41001,
          harnessPid: 41002,
          harnessToken: 'harness-secret-token-value',
        },
      }),
      {
        now: () => Date.parse('2026-12-19T10:00:02.000Z'),
        fetchImpl,
        processAlive: () => true,
        readProcessRssBytes: async () => new Map(),
      },
    );

    expect(seenHeaders).toContainEqual({
      url: 'http://127.0.0.1:41999/internal/managed-ops/v1/status',
      auth: 'Bearer harness-secret-token-value',
    });
    expect(status.overallStatus).toBe('ok');
    expect(status.controlPlane).toEqual({
      capturedAt: '2026-12-19T10:00:01.000Z',
      sessions: { active: 4, harnessPlaced: 2 },
      turns: { active: 2, actionParked: 1, recoveryBlocked: 0 },
      pendingActions: 1,
      recoveryBlockedHeads: 0,
      claimBacklog: { count: 1, oldestAgeMs: 4_000 },
      jvm: {
        uptimeMs: 600_000,
        heapUsedBytes: 120_000_000,
        heapCommittedBytes: 256_000_000,
        heapMaxBytes: 1_073_741_824,
        nonHeapUsedBytes: 64_000_000,
        liveThreads: 45,
        gcCount: 7,
        gcTimeMs: 42,
      },
      dataSource: {
        active: 1,
        idle: 2,
        maxActive: 20,
        waitThreads: 0,
        connectErrors: 0,
      },
    });
  });

  it('probes /internal/managed-ops/v1/status on localOps.internalUrl when an isolated internal listener is active', async () => {
    await writeFile(
      path.join(dataDir, 'harness', HOSTED_HARNESS_HEALTH_FILENAME),
      JSON.stringify({
        format: HOSTED_HARNESS_HEALTH_FORMAT,
        state: 'ACCEPTING',
        pollStatus: 'ok',
        pid: 41002,
        updatedAt: '2026-12-19T10:00:00.000Z',
      }),
    );

    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === 'http://127.0.0.1:41999/actuator/health/readiness') {
        return new Response(JSON.stringify({ status: 'UP' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'http://127.0.0.1:42999/internal/managed-ops/v1/status') {
        return new Response(
          JSON.stringify({
            capturedAt: '2026-12-19T10:00:01.000Z',
            sessions: { active: 1, harnessPlaced: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const status = await collectManagedLocalOpsStatus(
      makeOptions({
        localOps: {
          startedAt: '2026-12-19T09:50:00.000Z',
          javaPid: 41001,
          harnessPid: 41002,
          internalUrl: 'http://127.0.0.1:42999',
          harnessToken: 'harness-secret-token-value',
        },
      }),
      {
        now: () => Date.parse('2026-12-19T10:00:02.000Z'),
        fetchImpl,
        processAlive: () => true,
        readProcessRssBytes: async () => new Map(),
      },
    );

    expect(requestedUrls).toContain(
      'http://127.0.0.1:41999/actuator/health/readiness',
    );
    expect(requestedUrls).toContain(
      'http://127.0.0.1:42999/internal/managed-ops/v1/status',
    );
    expect(status.controlPlane?.sessions).toEqual({
      active: 1,
      harnessPlaced: 1,
    });
  });

  it('falls back cleanly when /internal/managed-ops/v1/status returns 404 or harnessToken is omitted', async () => {
    await writeFile(
      path.join(dataDir, 'harness', HOSTED_HARNESS_HEALTH_FILENAME),
      JSON.stringify({
        format: HOSTED_HARNESS_HEALTH_FORMAT,
        state: 'ACCEPTING',
        pollStatus: 'ok',
        pid: 41002,
        updatedAt: '2026-12-19T10:00:00.000Z',
      }),
    );

    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('/actuator/health/readiness')) {
        return new Response(JSON.stringify({ status: 'UP' }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const withoutToken = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => Date.parse('2026-12-19T10:00:02.000Z'),
      fetchImpl,
      processAlive: () => true,
      readProcessRssBytes: async () => new Map(),
    });
    expect(withoutToken.controlPlane).toBeUndefined();
    expect(withoutToken.overallStatus).toBe('ok');
    expect(requestedUrls).toEqual([
      'http://127.0.0.1:41999/actuator/health/readiness',
    ]);

    const legacy404 = await collectManagedLocalOpsStatus(
      makeOptions({
        localOps: {
          startedAt: '2026-12-19T09:50:00.000Z',
          javaPid: 41001,
          harnessPid: 41002,
          harnessToken: 'harness-secret-token-value',
        },
      }),
      {
        now: () => Date.parse('2026-12-19T10:00:02.000Z'),
        fetchImpl,
        processAlive: () => true,
        readProcessRssBytes: async () => new Map(),
      },
    );
    expect(legacy404.controlPlane).toBeUndefined();
    expect(legacy404.overallStatus).toBe('ok');
  });

  it('degrades overallStatus when controlPlane reports recovery blocks, stale claim backlog, pool pressure, or workload failure', async () => {
    await writeFile(
      path.join(dataDir, 'harness', HOSTED_HARNESS_HEALTH_FILENAME),
      JSON.stringify({
        format: HOSTED_HARNESS_HEALTH_FORMAT,
        state: 'ACCEPTING',
        pollStatus: 'ok',
        pid: 41002,
        updatedAt: '2026-12-19T10:00:00.000Z',
      }),
    );

    const probe = async (payload: Record<string, unknown>) =>
      collectManagedLocalOpsStatus(
        makeOptions({
          localOps: {
            startedAt: '2026-12-19T09:50:00.000Z',
            javaPid: 41001,
            harnessPid: 41002,
            harnessToken: 'harness-secret-token-value',
          },
        }),
        {
          now: () => Date.parse('2026-12-19T10:00:02.000Z'),
          fetchImpl: async (input) => {
            const url = String(input);
            if (url.endsWith('/actuator/health/readiness')) {
              return new Response(JSON.stringify({ status: 'UP' }), {
                status: 200,
              });
            }
            return new Response(JSON.stringify(payload), { status: 200 });
          },
          processAlive: () => true,
          readProcessRssBytes: async () => new Map(),
        },
      );

    expect(
      (
        await probe({
          turns: { active: 1, actionParked: 0, recoveryBlocked: 1 },
        })
      ).overallStatus,
    ).toBe('degraded');
    expect((await probe({ recoveryBlockedHeads: 2 })).overallStatus).toBe(
      'degraded',
    );
    expect(
      (await probe({ claimBacklog: { count: 1, oldestAgeMs: 15_000 } }))
        .overallStatus,
    ).toBe('degraded');
    expect(
      (await probe({ claimBacklog: { count: 1, oldestAgeMs: 14_999 } }))
        .overallStatus,
    ).toBe('ok');
    expect(
      (
        await probe({
          dataSource: {
            active: 20,
            idle: 0,
            maxActive: 20,
            waitThreads: 2,
            connectErrors: 0,
          },
        })
      ).overallStatus,
    ).toBe('degraded');
    expect(
      (
        await probe({
          dataSource: {
            active: 1,
            idle: 1,
            maxActive: 20,
            waitThreads: 0,
            connectErrors: 1,
          },
        })
      ).overallStatus,
    ).toBe('degraded');
    expect((await probe({ workloadUnavailable: true })).overallStatus).toBe(
      'degraded',
    );
  });

  it('validates parseControlPlaneOpsStatus inputs strictly and accepts null heapMaxBytes', () => {
    expect(parseControlPlaneOpsStatus(null)).toBeUndefined();
    expect(parseControlPlaneOpsStatus({})).toBeUndefined();
    expect(
      parseControlPlaneOpsStatus({
        sessions: { active: -1, harnessPlaced: 0 },
        pendingActions: 1.5,
      }),
    ).toBeUndefined();
    expect(
      parseControlPlaneOpsStatus({
        jvm: {
          uptimeMs: 10,
          heapUsedBytes: 100,
          heapCommittedBytes: 200,
          heapMaxBytes: null,
          nonHeapUsedBytes: 50,
          liveThreads: 12,
          gcCount: 0,
          gcTimeMs: 0,
        },
      }),
    ).toEqual({
      jvm: {
        uptimeMs: 10,
        heapUsedBytes: 100,
        heapCommittedBytes: 200,
        heapMaxBytes: null,
        nonHeapUsedBytes: 50,
        liveThreads: 12,
        gcCount: 0,
        gcTimeMs: 0,
      },
    });
  });
});
