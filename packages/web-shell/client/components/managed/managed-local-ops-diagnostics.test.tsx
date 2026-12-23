// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ManagedLocalOpsStatusResponse } from '@qwen-code/sdk/daemon';
import {
  combineDaemonStatusWithManagedOps,
  deriveManagedLocalOpsIssues,
  formatManagedLocalOpsExportLines,
  managedOpsHealthLevel,
} from './managed-local-ops-diagnostics';
import {
  MANAGED_LOCAL_OPS_MESSAGES_AR,
  MANAGED_LOCAL_OPS_MESSAGES_EN,
  MANAGED_LOCAL_OPS_MESSAGES_JA,
  MANAGED_LOCAL_OPS_MESSAGES_RU,
  MANAGED_LOCAL_OPS_MESSAGES_ZH,
  MANAGED_LOCAL_OPS_MESSAGES_ZH_TW,
} from './managed-local-ops-messages';
import * as managedLocalOpsStub from './managed-local-ops-messages.transcript-stub';

function makeHealthyOps(
  overrides: Partial<ManagedLocalOpsStatusResponse> = {},
): ManagedLocalOpsStatusResponse {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-15T00:00:20.000Z',
    overallStatus: 'ok',
    dataDirectory: '/home/tester/.qwen/managed-local',
    runtime: {
      cliVersion: '0.30.6',
      javaVersion: '21.0.12',
      javaSource: 'bundled',
      serverSha256Prefix: 'abcdef012345',
      approvalMode: 'default',
      modelCount: 2,
      defaultModelId: 'qwen3-coder-plus',
      mcpManifestActive: true,
      hookManifestActive: true,
      totalManagedRssBytes: 700 * 1024 * 1024,
    },
    java: {
      status: 'up',
      ready: true,
      httpStatus: 200,
      pid: 41001,
      pidAlive: true,
      rssBytes: 500 * 1024 * 1024,
      actuatorStatus: 'UP',
      components: { readinessState: 'UP', db: 'UP', harnessContract: 'UP' },
      checkedAt: '2026-12-15T00:00:20.000Z',
      latencyMs: 12,
    },
    harness: {
      status: 'ok',
      state: 'ACCEPTING',
      pollStatus: 'ok',
      pid: 41002,
      pidAlive: true,
      rssBytes: 120 * 1024 * 1024,
      instanceId: 'managed-local',
      bootId: 'boot-1',
      startedAt: '2026-12-15T00:00:00.000Z',
      lastPollAt: '2026-12-15T00:00:19.000Z',
      updatedAt: '2026-12-15T00:00:19.000Z',
      stale: false,
      suspension: {
        cleanSuspensions: 5,
        revertedAttempts: 0,
        eligibilityFailures: 0,
        blockedTeardowns: 0,
        openBusyRefusals: 0,
        coldOpens: 2,
        coldOpenTotalMs: 500,
        approvalColdOpens: 1,
        parkRefusalTotal: 0,
      },
    },
    storage: {
      status: 'ok',
      dataDirectoryBytes: 20 * 1024 * 1024,
      dataDirectoryBytesTruncated: false,
      databaseBytes: 12 * 1024 * 1024,
      logsBytes: 512 * 1024,
      backupsBytes: 4 * 1024 * 1024,
      workspacesBytes: 3 * 1024 * 1024,
      runtimeBytes: 16 * 1024,
      diskFreeBytes: 40 * 1024 * 1024 * 1024,
      diskTotalBytes: 100 * 1024 * 1024 * 1024,
      diskUsedPercent: 60,
      backupMeta: {
        lastSuccessfulCliVersion: '0.30.5',
        lastBackupAt: '2026-12-14T12:00:00.000Z',
        lastBackupReason: 'version-upgrade',
        backupCount: 2,
      },
    },
    workers: {
      status: 'ok',
      total: 1,
      alive: 1,
      ready: 1,
      retiring: 0,
      retired: 0,
      stale: 0,
      totalRssBytes: 80 * 1024 * 1024,
      rssSampled: 1,
      truncated: false,
      itemsTruncated: false,
      items: [
        {
          id: 'worker-00001',
          state: 'READY',
          pid: 51001,
          alive: true,
          sameBoot: true,
          version: 1,
          rssBytes: 80 * 1024 * 1024,
          startedAt: '2026-12-15T00:00:05.000Z',
        },
      ],
    },
    takeover: {
      startedAt: '2026-12-15T00:00:00.000Z',
      uptimeMs: 90_000,
      writerLeaseDurationMs: 60_000,
      leaseTakeoverRemainingMs: 0,
      leaseTakeoverActive: false,
      phase: 'steady',
      adoptableWorkers: 1,
    },
    logs: { sources: [] },
    ...overrides,
  };
}

describe('managed-local-ops-diagnostics helpers', () => {
  it('returns no issues and preserves ok status when everything is healthy or hidden', () => {
    const healthy = makeHealthyOps();
    expect(deriveManagedLocalOpsIssues(healthy, null, false)).toEqual([]);
    expect(managedOpsHealthLevel(healthy, null, false)).toBe('ok');
    expect(combineDaemonStatusWithManagedOps('ok', healthy, null, false)).toBe(
      'ok',
    );
    expect(
      combineDaemonStatusWithManagedOps('warning', healthy, null, false),
    ).toBe('warning');
    expect(
      deriveManagedLocalOpsIssues(
        makeHealthyOps({ overallStatus: 'error' }),
        'boom',
        true,
      ),
    ).toEqual([]);
  });

  it('matches server overallStatus when dataDirectory is unconfigured', () => {
    const base = makeHealthyOps();
    const unconfigured: ManagedLocalOpsStatusResponse = {
      ...base,
      overallStatus: 'ok',
      dataDirectory: null,
      harness: {
        status: 'unavailable',
        state: null,
        pollStatus: null,
        pid: 41002,
        pidAlive: null,
        instanceId: null,
        startedAt: null,
        lastPollAt: null,
        updatedAt: null,
        stale: false,
        error: 'data_directory_unconfigured',
      },
      storage: {
        status: 'unavailable',
        dataDirectoryBytes: null,
        dataDirectoryBytesTruncated: false,
        databaseBytes: null,
        logsBytes: null,
        diskFreeBytes: null,
        diskTotalBytes: null,
        diskUsedPercent: null,
        error: 'data_directory_unconfigured',
      },
      workers: {
        status: 'unavailable',
        total: 0,
        alive: 0,
        ready: 0,
        retiring: 0,
        retired: 0,
        stale: 0,
        truncated: false,
        itemsTruncated: false,
        items: [],
        error: 'data_directory_unconfigured',
      },
    };
    expect(deriveManagedLocalOpsIssues(unconfigured, null, false)).toEqual([]);
    expect(managedOpsHealthLevel(unconfigured, null, false)).toBe('ok');

    const deadHarnessPid = {
      ...unconfigured,
      overallStatus: 'error' as const,
      harness: { ...unconfigured.harness, pidAlive: false },
    };
    expect(
      deriveManagedLocalOpsIssues(deadHarnessPid, null, false).map(
        (issue) => issue.code,
      ),
    ).toEqual(['managed_local_harness_unavailable']);
  });

  it('derives structured error and warning issues and elevates effective status', () => {
    const unhealthy = makeHealthyOps({
      overallStatus: 'error',
      java: {
        ...makeHealthyOps().java,
        status: 'down',
        ready: false,
        httpStatus: 503,
        components: { db: 'DOWN', harnessContract: 'UP' },
        componentDetails: { db: 'H2 lock timeout' },
      },
      harness: {
        ...makeHealthyOps().harness,
        status: 'degraded',
        stale: true,
        pollStatus: 'refused',
      },
      workers: {
        ...makeHealthyOps().workers,
        stale: 2,
      },
      takeover: {
        ...makeHealthyOps().takeover,
        phase: 'settling',
        leaseTakeoverActive: true,
        leaseTakeoverRemainingMs: 22_000,
      },
    });

    const issues = deriveManagedLocalOpsIssues(unhealthy, 'HTTP 502', false);
    expect(issues.map((issue) => issue.code)).toEqual([
      'managed_local_java_unhealthy',
      'managed_local_harness_degraded',
      'managed_local_stale_workers',
      'managed_local_takeover_settling',
      'managed_local_ops_fetch_failed',
    ]);
    expect(issues[0]?.message).toContain('db=DOWN (H2 lock timeout)');
    expect(managedOpsHealthLevel(unhealthy, 'HTTP 502', false, issues)).toBe(
      'error',
    );
    expect(
      combineDaemonStatusWithManagedOps('ok', unhealthy, null, false, issues),
    ).toBe('error');
    // Respects a caller-supplied pre-derived issue list without re-deriving.
    const healthy = makeHealthyOps();
    expect(
      combineDaemonStatusWithManagedOps('ok', healthy, null, false, [
        {
          severity: 'warning',
          code: 'managed_local_stale_workers',
          section: 'managed-local',
          message: 'synthetic warning',
        },
      ]),
    ).toBe('warning');
  });

  it('formats redacted Local Managed runtime lines for clipboard diagnostics export', () => {
    const ops = makeHealthyOps({
      java: {
        ...makeHealthyOps().java,
        componentDetails: { db: 'token=secret123 failed' },
      },
    });
    const text = formatManagedLocalOpsExportLines(ops, null, (value) =>
      value.replace('secret123', '[REDACTED]'),
    ).join('\n');

    expect(text).toContain('Local Managed runtime:');
    expect(text).toContain(
      'Runtime config: cli=0.30.6, java=21.0.12 (bundled)',
    );
    expect(text).toContain('totalManagedRss=700 MiB');
    expect(text).toContain(
      'Java component detail (db): token=[REDACTED] failed',
    );
    expect(text).toContain(
      'Harness suspension: clean=5, coldOpens=2 (avg 250ms), approvalColdOpens=1',
    );
    expect(text).toContain('backups=4.0 MiB, workspaces=3.0 MiB');
    expect(text).toContain('H2 backups: count=2');
    expect(text).toContain(
      'worker-00001 · READY · pid=51001 · alive · rss=80.0 MiB',
    );
  });

  it('reports the MySQL backend and hides H2 backup lines in MySQL mode exports', () => {
    const ops = makeHealthyOps({
      storage: {
        ...makeHealthyOps().storage,
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
        databaseBytes: null,
        backupsBytes: 0,
        backupMeta: { backupCount: 0, lastSuccessfulCliVersion: '0.30.6-test' },
      },
    });
    // A non-identity redact callback pins that the export redacts databaseTarget.
    const text = formatManagedLocalOpsExportLines(ops, null, (value) =>
      value.replace('qwen_managed_agent', '[REDACTED-DB]'),
    ).join('\n');

    expect(text).toContain('databaseEngine=mysql');
    expect(text).toContain(
      'databaseTarget=mysql://127.0.0.1:3306/[REDACTED-DB]',
    );
    expect(text).not.toContain(
      'databaseTarget=mysql://127.0.0.1:3306/qwen_managed_agent',
    );
    expect(text).not.toContain('H2 backups:');
  });

  it('derives control-plane issues and exports workload/JVM/DB pool summaries', () => {
    const ops = makeHealthyOps({
      overallStatus: 'degraded',
      controlPlane: {
        capturedAt: '2026-12-19T10:00:00.000Z',
        sessions: { active: 3, harnessPlaced: 1 },
        turns: { active: 2, actionParked: 1, recoveryBlocked: 1 },
        pendingActions: 1,
        recoveryBlockedHeads: 2,
        claimBacklog: { count: 2, oldestAgeMs: 25_000 },
        jvm: {
          uptimeMs: 120_000,
          heapUsedBytes: 128 * 1024 * 1024,
          heapCommittedBytes: 256 * 1024 * 1024,
          heapMaxBytes: 1024 * 1024 * 1024,
          nonHeapUsedBytes: 64 * 1024 * 1024,
          liveThreads: 44,
          gcCount: 6,
          gcTimeMs: 32,
        },
        dataSource: {
          active: 18,
          idle: 2,
          maxActive: 20,
          waitThreads: 3,
          connectErrors: 1,
        },
      },
    });

    const issues = deriveManagedLocalOpsIssues(ops, null);
    expect(issues.map((i) => i.code)).toEqual([
      'managed_local_recovery_blocked',
      'managed_local_claim_backlog',
      'managed_local_datasource_pressure',
    ]);
    expect(issues[0]?.message).toContain('1 turn(s), 2 session head(s)');
    expect(issues[1]?.message).toContain('2 waiting session(s) (oldest 25s)');
    expect(issues[2]?.message).toContain('waitThreads=3, connectErrors=1');

    const unavailableIssues = deriveManagedLocalOpsIssues(
      makeHealthyOps({
        overallStatus: 'degraded',
        controlPlane: {
          workloadUnavailable: true,
          claimBacklog: { count: 1, oldestAgeMs: 5_000 },
        },
      }),
      null,
    );
    expect(unavailableIssues.map((i) => i.code)).toEqual([
      'managed_local_workload_unavailable',
    ]);

    const exported = formatManagedLocalOpsExportLines(ops, null, (v) => v).join(
      '\n',
    );
    expect(exported).toContain(
      'Control plane workload: sessions=3 active (1 on harness), turns=2 active (parked=1, recoveryBlocked=1), pendingActions=1, recoveryBlockedHeads=2, claimBacklog=2 (oldest=25s)',
    );
    expect(exported).toContain(
      'Java JVM: heap=128 MiB/1.0 GiB (committed=256 MiB), nonHeap=64.0 MiB, threads=44, gc=6 (32ms)',
    );
    expect(exported).toContain(
      'DB pool: active=18/20, idle=2, waitThreads=3, connectErrors=1',
    );
  });

  it('maintains complete key parity across all five managed-local-ops locales and transcript stub', () => {
    const enKeys = Object.keys(MANAGED_LOCAL_OPS_MESSAGES_EN).sort();
    for (const catalog of [
      MANAGED_LOCAL_OPS_MESSAGES_ZH,
      MANAGED_LOCAL_OPS_MESSAGES_ZH_TW,
      MANAGED_LOCAL_OPS_MESSAGES_RU,
      MANAGED_LOCAL_OPS_MESSAGES_AR,
      MANAGED_LOCAL_OPS_MESSAGES_JA,
    ]) {
      expect(Object.keys(catalog).sort()).toEqual(enKeys);
    }
    expect(Object.keys(managedLocalOpsStub).sort()).toEqual([
      'MANAGED_LOCAL_OPS_MESSAGES_AR',
      'MANAGED_LOCAL_OPS_MESSAGES_EN',
      'MANAGED_LOCAL_OPS_MESSAGES_JA',
      'MANAGED_LOCAL_OPS_MESSAGES_RU',
      'MANAGED_LOCAL_OPS_MESSAGES_ZH',
      'MANAGED_LOCAL_OPS_MESSAGES_ZH_TW',
    ]);
  });
});
