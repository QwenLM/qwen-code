/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonStatusReportIssue,
  DaemonStatusReportLevel,
  ManagedLocalOpsStatusResponse,
} from '@qwen-code/sdk/daemon';

export const MANAGED_LOCAL_ISSUE_CODES = [
  'managed_local_java_unhealthy',
  'managed_local_java_degraded',
  'managed_local_harness_unavailable',
  'managed_local_harness_degraded',
  'managed_local_harness_draining',
  'managed_local_storage_unavailable',
  'managed_local_workers_unavailable',
  'managed_local_stale_workers',
  'managed_local_takeover_settling',
  'managed_local_recovery_blocked',
  'managed_local_claim_backlog',
  'managed_local_datasource_pressure',
  'managed_local_workload_unavailable',
  'managed_local_ops_fetch_failed',
] as const;

export const CONTROL_PLANE_CLAIM_BACKLOG_WARN_MS = 15_000;

export type ManagedLocalIssueCode = (typeof MANAGED_LOCAL_ISSUE_CODES)[number];

export type ManagedOpsRequester = (
  path: string,
  init?: RequestInit,
) => Promise<Response>;

export interface ManagedLocalOpsControllerState {
  status: ManagedLocalOpsStatusResponse | null;
  loadedAt: number;
  loading: boolean;
  error: string | null;
  hidden: boolean;
  refresh: () => void;
}

export interface ManagedLocalOpsSyncUpdate {
  status: ManagedLocalOpsStatusResponse | null;
  error: string | null;
  hidden: boolean;
}

export interface UseManagedLocalOpsOptions {
  enabled: boolean;
  requester: ManagedOpsRequester;
  refreshKey?: number;
  pollKey?: number;
  onSync?: (update: ManagedLocalOpsSyncUpdate) => void;
}

export function formatManagedBytes(bytes: number | null | undefined): string {
  if (
    bytes === null ||
    bytes === undefined ||
    !Number.isFinite(bytes) ||
    bytes < 0
  ) {
    return '—';
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(kib >= 100 ? 0 : 1)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(mib >= 100 ? 0 : 1)} MiB`;
  const gib = mib / 1024;
  return `${gib.toFixed(gib >= 100 ? 0 : 1)} GiB`;
}

export type ManagedLocalOpsFetchResult =
  | { kind: 'ok'; data: ManagedLocalOpsStatusResponse }
  | { kind: 'not_found' }
  | { kind: 'error'; message: string };

export async function fetchManagedLocalOpsStatus(
  requester: ManagedOpsRequester,
  signal?: AbortSignal,
): Promise<ManagedLocalOpsFetchResult> {
  const response = await requester('/managed/local/ops/status', { signal });
  if (response.status === 404) {
    return { kind: 'not_found' };
  }
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body?.error === 'string' && body.error.trim().length > 0) {
        detail = body.error.trim();
      }
    } catch {
      // Keep HTTP status detail.
    }
    return { kind: 'error', message: detail };
  }
  const parsed: unknown = await response.json();
  if (!parsed || typeof parsed !== 'object') {
    return { kind: 'error', message: 'Invalid diagnostics payload' };
  }
  return { kind: 'ok', data: parsed as ManagedLocalOpsStatusResponse };
}

export function useManagedLocalOps({
  enabled,
  requester,
  refreshKey = 0,
  pollKey = 0,
  onSync,
}: UseManagedLocalOpsOptions): ManagedLocalOpsControllerState {
  const [status, setStatus] = useState<ManagedLocalOpsStatusResponse | null>(
    null,
  );
  const [loadedAt, setLoadedAt] = useState<number>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);

  const statusRef = useRef<ManagedLocalOpsStatusResponse | null>(null);
  statusRef.current = status;
  const hiddenRef = useRef(false);
  hiddenRef.current = hidden;
  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  const runFetch = useCallback(
    async (silent: boolean) => {
      if (!enabled) return;
      if (silent && (inFlightRef.current || hiddenRef.current)) return;

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const mySeq = (seqRef.current += 1);
      inFlightRef.current = true;
      if (!silent || statusRef.current === null) {
        setLoading(true);
      }
      if (!silent) {
        setError(null);
      }

      try {
        const result = await fetchManagedLocalOpsStatus(
          requester,
          controller.signal,
        );
        if (controller.signal.aborted || mySeq !== seqRef.current) return;
        if (result.kind === 'not_found') {
          hiddenRef.current = true;
          setHidden(true);
          setStatus(null);
          setError(null);
          return;
        }
        hiddenRef.current = false;
        setHidden(false);
        if (result.kind === 'ok') {
          setStatus(result.data);
          setLoadedAt(Date.now());
          setError(null);
        } else {
          setError(result.message);
        }
      } catch (err) {
        if (controller.signal.aborted || mySeq !== seqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mySeq === seqRef.current) {
          inFlightRef.current = false;
          setLoading(false);
        }
      }
    },
    [enabled, requester],
  );

  const prevRequesterRef = useRef(requester);
  // Initial load & manual refresh / requester changes.
  useEffect(() => {
    if (!enabled) {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
      hiddenRef.current = false;
      setLoading(false);
      setStatus(null);
      setLoadedAt(0);
      setError(null);
      setHidden(false);
      return;
    }
    if (prevRequesterRef.current !== requester) {
      prevRequesterRef.current = requester;
      hiddenRef.current = false;
      setHidden(false);
      setStatus(null);
      setLoadedAt(0);
      setError(null);
    }
    void runFetch(false);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, [enabled, refreshKey, requester, runFetch]);

  // Background poll synchronization (coalesced & non-flashing).
  const prevPollKeyRef = useRef(pollKey);
  useEffect(() => {
    if (pollKey === prevPollKeyRef.current) return;
    prevPollKeyRef.current = pollKey;
    if (!enabled || pollKey <= 0) return;
    void runFetch(true);
  }, [enabled, pollKey, runFetch]);

  const onSyncRef = useRef(onSync);
  onSyncRef.current = onSync;
  useEffect(() => {
    if (!enabled) return;
    if (status === null && error === null && !hidden) return;
    onSyncRef.current?.({ status, error, hidden });
  }, [enabled, status, error, hidden]);

  const refresh = useCallback(() => {
    void runFetch(false);
  }, [runFetch]);

  return { status, loadedAt, loading, error, hidden, refresh };
}

function summarizeFailingComponents(
  components: Record<string, string>,
  details: Record<string, string> | undefined,
): string {
  const entries = Object.entries(components).filter(
    ([, state]) => state !== 'UP',
  );
  if (entries.length === 0) return '';
  return entries
    .map(([name, state]) => {
      const detail = details?.[name];
      return detail ? `${name}=${state} (${detail})` : `${name}=${state}`;
    })
    .join(', ');
}

export function deriveManagedLocalOpsIssues(
  status: ManagedLocalOpsStatusResponse | null | undefined,
  error: string | null | undefined,
  hidden = false,
  options: { takeoverRemainingMs?: number } = {},
): DaemonStatusReportIssue[] {
  if (hidden) return [];
  const issues: DaemonStatusReportIssue[] = [];

  if (status) {
    const { java, harness, storage, workers, takeover } = status;
    const hasConfiguredDataDir = Boolean(status.dataDirectory);
    if (
      java.status === 'down' ||
      java.status === 'unreachable' ||
      java.pidAlive === false
    ) {
      const failing = summarizeFailingComponents(
        java.components,
        java.componentDetails,
      );
      const detail =
        failing ||
        java.error ||
        (java.httpStatus ? `HTTP ${java.httpStatus}` : '');
      issues.push({
        severity: 'error',
        code: 'managed_local_java_unhealthy',
        section: 'managed-local',
        message: `Local Managed Java control plane is ${java.pidAlive === false ? 'not running' : java.status}${detail ? `: ${detail}` : ''}`,
      });
    } else if (java.status === 'degraded') {
      const failing = summarizeFailingComponents(
        java.components,
        java.componentDetails,
      );
      issues.push({
        severity: 'warning',
        code: 'managed_local_java_degraded',
        section: 'managed-local',
        message: `Local Managed Java control plane is degraded${failing ? `: ${failing}` : ''}`,
      });
    }

    if (
      (hasConfiguredDataDir && harness.status === 'unavailable') ||
      harness.pidAlive === false ||
      harness.state === 'DRAINED'
    ) {
      const reason =
        harness.pidAlive === false
          ? 'process exited'
          : harness.state === 'DRAINED'
            ? 'state=DRAINED'
            : (harness.error ?? 'unavailable');
      issues.push({
        severity: 'error',
        code: 'managed_local_harness_unavailable',
        section: 'managed-local',
        message: `Local Managed Hosted Harness is unavailable (${reason})`,
      });
    } else if (harness.status === 'degraded' || harness.stale) {
      const parts = [
        harness.state ? `state=${harness.state}` : null,
        harness.pollStatus && harness.pollStatus !== 'ok'
          ? `poll=${harness.pollStatus}`
          : null,
        harness.stale ? 'health file stale' : null,
      ].filter(Boolean);
      issues.push({
        severity: 'warning',
        code: 'managed_local_harness_degraded',
        section: 'managed-local',
        message: `Local Managed Hosted Harness is degraded${parts.length > 0 ? ` (${parts.join(', ')})` : ''}`,
      });
    } else if (harness.status === 'draining') {
      issues.push({
        severity: 'warning',
        code: 'managed_local_harness_draining',
        section: 'managed-local',
        message: `Local Managed Hosted Harness is draining (${harness.state ?? 'QUIESCING'})`,
      });
    }

    if (hasConfiguredDataDir && storage.status === 'unavailable') {
      issues.push({
        severity: 'warning',
        code: 'managed_local_storage_unavailable',
        section: 'managed-local',
        message: `Local Managed storage diagnostics unavailable${storage.error ? `: ${storage.error}` : ''}`,
      });
    }

    if (hasConfiguredDataDir && workers.status === 'unavailable') {
      issues.push({
        severity: 'warning',
        code: 'managed_local_workers_unavailable',
        section: 'managed-local',
        message: `Local Managed durable worker diagnostics unavailable${workers.error ? `: ${workers.error}` : ''}`,
      });
    } else if (workers.stale > 0) {
      issues.push({
        severity: 'warning',
        code: 'managed_local_stale_workers',
        section: 'managed-local',
        message: `Local Managed runtime has ${workers.stale} stale durable worker record(s)`,
      });
    }

    const takeoverRemainingMs =
      options.takeoverRemainingMs ?? takeover.leaseTakeoverRemainingMs;
    if (
      takeover.phase === 'settling' &&
      takeover.leaseTakeoverActive &&
      takeoverRemainingMs > 0
    ) {
      const remainingSec = Math.max(1, Math.ceil(takeoverRemainingMs / 1000));
      issues.push({
        severity: 'warning',
        code: 'managed_local_takeover_settling',
        section: 'managed-local',
        message: `Local Managed SQL writer lease takeover settling (~${remainingSec}s remaining, ${takeover.adoptableWorkers} adoptable worker(s))`,
      });
    }

    const cp = status.controlPlane;
    if (cp) {
      if (cp.workloadUnavailable) {
        issues.push({
          severity: 'warning',
          code: 'managed_local_workload_unavailable',
          section: 'managed-local',
          message:
            'Local Managed control-plane workload query failed (JVM and DB pool metrics still reported)',
        });
      }
      const blockedTurns = cp.turns?.recoveryBlocked ?? 0;
      const blockedHeads = cp.recoveryBlockedHeads ?? 0;
      if (blockedTurns > 0 || blockedHeads > 0) {
        const parts = [
          blockedTurns > 0 ? `${blockedTurns} turn(s)` : null,
          blockedHeads > 0 ? `${blockedHeads} session head(s)` : null,
        ].filter(Boolean);
        issues.push({
          severity: 'warning',
          code: 'managed_local_recovery_blocked',
          section: 'managed-local',
          message: `Local Managed control plane has recovery-blocked work: ${parts.join(', ')}`,
        });
      }
      if (
        cp.claimBacklog &&
        cp.claimBacklog.count > 0 &&
        cp.claimBacklog.oldestAgeMs >= CONTROL_PLANE_CLAIM_BACKLOG_WARN_MS
      ) {
        const oldestSec = Math.max(
          1,
          Math.round(cp.claimBacklog.oldestAgeMs / 1000),
        );
        issues.push({
          severity: 'warning',
          code: 'managed_local_claim_backlog',
          section: 'managed-local',
          message: `Local Managed Harness claim queue has ${cp.claimBacklog.count} waiting session(s) (oldest ${oldestSec}s)`,
        });
      }
      if (
        cp.dataSource &&
        (cp.dataSource.waitThreads > 0 || cp.dataSource.connectErrors > 0)
      ) {
        const parts = [
          cp.dataSource.waitThreads > 0
            ? `waitThreads=${cp.dataSource.waitThreads}`
            : null,
          cp.dataSource.connectErrors > 0
            ? `connectErrors=${cp.dataSource.connectErrors}`
            : null,
          `active=${cp.dataSource.active}/${cp.dataSource.maxActive}`,
        ].filter(Boolean);
        issues.push({
          severity: 'warning',
          code: 'managed_local_datasource_pressure',
          section: 'managed-local',
          message: `Local Managed DB connection pool pressure (${parts.join(', ')})`,
        });
      }
    }
  }

  if (error) {
    issues.push({
      severity: 'warning',
      code: 'managed_local_ops_fetch_failed',
      section: 'managed-local',
      message: `Failed to refresh local Managed runtime diagnostics: ${error}`,
    });
  }

  return issues;
}

const LEVEL_RANK: Record<DaemonStatusReportLevel, number> = {
  ok: 0,
  warning: 1,
  error: 2,
};

export function managedOpsHealthLevel(
  status: ManagedLocalOpsStatusResponse | null | undefined,
  error: string | null | undefined,
  hidden = false,
  derivedIssues?: readonly DaemonStatusReportIssue[],
): DaemonStatusReportLevel | undefined {
  if (hidden || (!status && !error)) return undefined;
  let rank = 0;
  if (status) {
    if (status.overallStatus === 'error') rank = Math.max(rank, 2);
    else if (status.overallStatus === 'degraded') rank = Math.max(rank, 1);
  }
  const issues =
    derivedIssues ?? deriveManagedLocalOpsIssues(status, error, hidden);
  for (const issue of issues) {
    if (issue.severity === 'error') rank = Math.max(rank, 2);
    else if (issue.severity === 'warning') rank = Math.max(rank, 1);
  }
  return rank === 2 ? 'error' : rank === 1 ? 'warning' : 'ok';
}

export function combineDaemonStatusWithManagedOps(
  baseStatus: DaemonStatusReportLevel,
  opsStatus: ManagedLocalOpsStatusResponse | null | undefined,
  opsError: string | null | undefined,
  opsHidden = false,
  derivedIssues?: readonly DaemonStatusReportIssue[],
): DaemonStatusReportLevel {
  const opsLevel = managedOpsHealthLevel(
    opsStatus,
    opsError,
    opsHidden,
    derivedIssues,
  );
  if (!opsLevel) return baseStatus;
  return LEVEL_RANK[opsLevel] > LEVEL_RANK[baseStatus] ? opsLevel : baseStatus;
}

export function formatManagedLocalOpsExportLines(
  opsStatus: ManagedLocalOpsStatusResponse | null | undefined,
  opsError: string | null | undefined,
  redact: (text: string) => string,
): string[] {
  if (!opsStatus && !opsError) return [];
  const lines: string[] = ['', 'Local Managed runtime:'];
  if (opsError) {
    lines.push(`  Refresh error: ${redact(opsError)}`);
  }
  if (!opsStatus) return lines;

  lines.push(
    `  Overall: ${opsStatus.overallStatus} | generatedAt=${opsStatus.generatedAt}${opsStatus.dataDirectory ? ` | dataDir=${redact(opsStatus.dataDirectory)}` : ''}`,
  );

  if (opsStatus.runtime) {
    const rt = opsStatus.runtime;
    const rtParts = [
      rt.cliVersion ? `cli=${redact(rt.cliVersion)}` : null,
      rt.javaVersion
        ? `java=${redact(rt.javaVersion)}${rt.javaSource ? ` (${rt.javaSource})` : ''}`
        : null,
      rt.serverSha256Prefix ? `serverSha=${rt.serverSha256Prefix}` : null,
      rt.approvalMode ? `approvalMode=${redact(rt.approvalMode)}` : null,
      rt.modelCount !== undefined
        ? `models=${rt.modelCount}${rt.defaultModelId ? ` (default=${redact(rt.defaultModelId)})` : ''}`
        : null,
      rt.mcpManifestActive !== undefined
        ? `mcpBridge=${rt.mcpManifestActive ? 'yes' : 'no'}`
        : null,
      rt.hookManifestActive !== undefined
        ? `hookBridge=${rt.hookManifestActive ? 'yes' : 'no'}`
        : null,
      rt.totalManagedRssBytes !== undefined
        ? `totalManagedRss=${formatManagedBytes(rt.totalManagedRssBytes)}`
        : null,
    ].filter(Boolean);
    if (rtParts.length > 0) {
      lines.push(`  Runtime config: ${rtParts.join(', ')}`);
    }
  }

  const { java, harness, storage, workers, takeover } = opsStatus;
  const javaParts = [
    `status=${java.status}`,
    `ready=${java.ready ? 'yes' : 'no'}`,
    java.httpStatus !== null ? `http=${java.httpStatus}` : null,
    java.pid !== null
      ? `pid=${java.pid} (${java.pidAlive === true ? 'alive' : java.pidAlive === false ? 'exited' : 'unknown'})`
      : null,
    java.rssBytes !== undefined
      ? `rss=${formatManagedBytes(java.rssBytes)}`
      : null,
    `latency=${java.latencyMs}ms`,
  ].filter(Boolean);
  lines.push(`  Java control plane: ${javaParts.join(', ')}`);
  const compEntries = Object.entries(java.components);
  if (compEntries.length > 0) {
    lines.push(
      `  Java components: ${compEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`,
    );
  }
  if (java.componentDetails) {
    for (const [name, detail] of Object.entries(java.componentDetails)) {
      lines.push(`  Java component detail (${name}): ${redact(detail)}`);
    }
  }
  if (java.error) {
    lines.push(`  Java error: ${redact(java.error)}`);
  }

  if (opsStatus.controlPlane) {
    const cp = opsStatus.controlPlane;
    if (cp.workloadUnavailable) {
      lines.push('  Control plane workload: unavailable');
    } else {
      const wlParts = [
        cp.sessions
          ? `sessions=${cp.sessions.active} active (${cp.sessions.harnessPlaced} on harness)`
          : null,
        cp.turns
          ? `turns=${cp.turns.active} active (parked=${cp.turns.actionParked}, recoveryBlocked=${cp.turns.recoveryBlocked})`
          : null,
        cp.pendingActions !== undefined
          ? `pendingActions=${cp.pendingActions}`
          : null,
        cp.recoveryBlockedHeads !== undefined
          ? `recoveryBlockedHeads=${cp.recoveryBlockedHeads}`
          : null,
        cp.claimBacklog
          ? `claimBacklog=${cp.claimBacklog.count} (oldest=${Math.round(cp.claimBacklog.oldestAgeMs / 1000)}s)`
          : null,
      ].filter(Boolean);
      if (wlParts.length > 0) {
        lines.push(`  Control plane workload: ${wlParts.join(', ')}`);
      }
    }
    if (cp.jvm) {
      const jvm = cp.jvm;
      lines.push(
        `  Java JVM: heap=${formatManagedBytes(jvm.heapUsedBytes)}/${jvm.heapMaxBytes !== null ? formatManagedBytes(jvm.heapMaxBytes) : 'unbounded'} (committed=${formatManagedBytes(jvm.heapCommittedBytes)}), nonHeap=${formatManagedBytes(jvm.nonHeapUsedBytes)}, threads=${jvm.liveThreads}, gc=${jvm.gcCount} (${jvm.gcTimeMs}ms)`,
      );
    }
    if (cp.dataSource) {
      const ds = cp.dataSource;
      lines.push(
        `  DB pool: active=${ds.active}/${ds.maxActive}, idle=${ds.idle}, waitThreads=${ds.waitThreads}, connectErrors=${ds.connectErrors}`,
      );
    }
  }

  const harnessParts = [
    `status=${harness.status}`,
    harness.state ? `state=${harness.state}` : null,
    harness.pollStatus ? `poll=${harness.pollStatus}` : null,
    harness.pid !== null
      ? `pid=${harness.pid} (${harness.pidAlive === true ? 'alive' : harness.pidAlive === false ? 'exited' : 'unknown'})`
      : null,
    harness.rssBytes !== undefined
      ? `rss=${formatManagedBytes(harness.rssBytes)}`
      : null,
    harness.stale ? 'stale=yes' : null,
    harness.bootId ? `bootId=${redact(harness.bootId)}` : null,
    harness.lastPollAt ? `lastPoll=${harness.lastPollAt}` : null,
  ].filter(Boolean);
  lines.push(`  Hosted Harness: ${harnessParts.join(', ')}`);
  if (harness.suspension) {
    const s = harness.suspension;
    const avgColdMs =
      s.coldOpens > 0 ? Math.round(s.coldOpenTotalMs / s.coldOpens) : 0;
    lines.push(
      `  Harness suspension: clean=${s.cleanSuspensions}, coldOpens=${s.coldOpens}${s.coldOpens > 0 ? ` (avg ${avgColdMs}ms)` : ''}, approvalColdOpens=${s.approvalColdOpens}, reverted=${s.revertedAttempts}, eligibilityFailures=${s.eligibilityFailures}, blockedTeardowns=${s.blockedTeardowns}, openBusyRefusals=${s.openBusyRefusals}, parkRefusalTotal=${s.parkRefusalTotal}`,
    );
  }
  if (harness.error) {
    lines.push(`  Harness error: ${redact(harness.error)}`);
  }

  const storageParts = [
    `status=${storage.status}`,
    storage.databaseEngine ? `databaseEngine=${storage.databaseEngine}` : null,
    storage.databaseEngine === 'mysql' && storage.databaseTarget
      ? `databaseTarget=${redact(storage.databaseTarget)}`
      : null,
    storage.dataDirectoryBytes !== null
      ? `total=${formatManagedBytes(storage.dataDirectoryBytes)}${storage.dataDirectoryBytesTruncated ? ' (partial)' : ''}`
      : null,
    storage.databaseBytes !== null
      ? `database=${formatManagedBytes(storage.databaseBytes)}`
      : null,
    storage.logsBytes !== null
      ? `logs=${formatManagedBytes(storage.logsBytes)}`
      : null,
    storage.backupsBytes !== null && storage.backupsBytes !== undefined
      ? `backups=${formatManagedBytes(storage.backupsBytes)}`
      : null,
    storage.workspacesBytes !== null && storage.workspacesBytes !== undefined
      ? `workspaces=${formatManagedBytes(storage.workspacesBytes)}`
      : null,
    storage.runtimeBytes !== null && storage.runtimeBytes !== undefined
      ? `runtime=${formatManagedBytes(storage.runtimeBytes)}`
      : null,
    storage.diskFreeBytes !== null && storage.diskTotalBytes !== null
      ? `diskFree=${formatManagedBytes(storage.diskFreeBytes)}/${formatManagedBytes(storage.diskTotalBytes)} (${storage.diskUsedPercent ?? 0}% used)`
      : null,
  ].filter(Boolean);
  lines.push(`  Storage: ${storageParts.join(', ')}`);
  if (storage.backupMeta && storage.databaseEngine !== 'mysql') {
    const bm = storage.backupMeta;
    const bmParts = [
      `count=${bm.backupCount}`,
      bm.lastBackupAt ? `lastAt=${bm.lastBackupAt}` : null,
      bm.lastBackupReason ? `reason=${redact(bm.lastBackupReason)}` : null,
      bm.lastSuccessfulCliVersion
        ? `lastCli=${redact(bm.lastSuccessfulCliVersion)}`
        : null,
    ].filter(Boolean);
    lines.push(`  H2 backups: ${bmParts.join(', ')}`);
  }
  if (storage.error) {
    lines.push(`  Storage error: ${redact(storage.error)}`);
  }

  const workerParts = [
    `status=${workers.status}`,
    `alive=${workers.alive}/${workers.total}`,
    `ready=${workers.ready}`,
    `retiring=${workers.retiring}`,
    `retired=${workers.retired}`,
    `stale=${workers.stale}`,
    workers.totalRssBytes !== undefined
      ? `rss=${formatManagedBytes(workers.totalRssBytes)} (sampled=${workers.rssSampled ?? 0})`
      : null,
  ].filter(Boolean);
  lines.push(`  Durable workers: ${workerParts.join(', ')}`);
  lines.push(
    `  Lease takeover: phase=${takeover.phase}, remainingMs=${takeover.leaseTakeoverRemainingMs}, windowMs=${takeover.writerLeaseDurationMs}, adoptableWorkers=${takeover.adoptableWorkers}`,
  );
  for (const item of workers.items.slice(0, 10)) {
    const itemParts = [
      item.id,
      item.state,
      `pid=${item.pid}`,
      item.alive ? 'alive' : 'exited',
      item.rssBytes !== undefined
        ? `rss=${formatManagedBytes(item.rssBytes)}`
        : null,
      item.startedAt ? `started=${item.startedAt}` : null,
    ].filter(Boolean);
    lines.push(`    - ${itemParts.join(' · ')}`);
  }
  if (workers.items.length > 10) {
    lines.push(`    ... and ${workers.items.length - 10} more worker(s)`);
  }
  if (workers.error) {
    lines.push(`  Workers error: ${redact(workers.error)}`);
  }

  return lines;
}
