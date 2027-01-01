/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useExternalLinkOpener } from '../../../hooks/useExternalLinkOpener';
import { useComputeNodesMessages } from './compute-nodes-messages';
import {
  cleanupStatus,
  formatCountdownMmSs,
  formatCapacityBytes,
  isSafeJobText,
  isSafeRunnerRepo,
  type WorkerGatewayNode,
} from './worker-gateway-client';

function storageBytes(value?: number) {
  return value && value < 1024
    ? `${value} B`
    : (formatCapacityBytes(value) ?? '—');
}

export function FleetActivity({
  fleet,
  deadline,
  clock,
}: {
  fleet: NonNullable<WorkerGatewayNode['fleet']>;
  deadline: number;
  clock?: () => number;
}) {
  const copy = useComputeNodesMessages();
  const openExternal = useExternalLinkOpener();
  const [, tick] = useState(0);
  const report = fleet.report!;
  const { budget, busyRunners, slotUsage, slots } = report.resources;
  const now = clock ? clock() : Date.now();
  const received = useRef({ report, at: now });
  if (received.current.report !== report)
    received.current = { report, at: now };
  const age = Math.max(
    30_000 - (fleet.remainingMs ?? 30_000),
    30_000 + now - deadline,
  );
  const elapsedAge =
    Math.max(0, 30_000 - (fleet.remainingMs ?? 30_000)) +
    Math.max(0, now - received.current.at);
  const active = (ms?: number): ms is number =>
    typeof ms === 'number' && Number.isSafeInteger(ms) && ms > age;
  const validRunners =
    Number.isSafeInteger(slots) &&
    slots > 0 &&
    slots <= 64 &&
    Array.isArray(busyRunners) &&
    busyRunners.length === slotUsage?.busy &&
    busyRunners.length <= slots &&
    busyRunners.every(
      (item) =>
        Number.isSafeInteger(item?.slot) &&
        item.slot > 0 &&
        item.slot <= slots &&
        Number.isSafeInteger(item.runnerId) &&
        item.runnerId > 0 &&
        active(item.validMs) &&
        item.validMs <= 12000,
    ) &&
    new Set(busyRunners.map((item) => item.slot)).size === busyRunners.length &&
    new Set(busyRunners.map((item) => item.runnerId)).size ===
      busyRunners.length;
  const runners = validRunners ? busyRunners : [];
  const { remaining, windowMs, cooldownMs } = budget ?? {};
  const left =
    active(windowMs) &&
    remaining !== undefined &&
    Number.isSafeInteger(remaining) &&
    remaining >= 0
      ? remaining
      : undefined;
  const blocked = Math.max(
    active(cooldownMs) ? cooldownMs : 0,
    left === 0 ? windowMs! : 0,
  );
  const retry = left !== undefined && left <= 2 * slots ? windowMs! : 0;
  const { repo } = report.runner;
  const positive = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  const validJob = (job: (typeof runners)[number]['job']) =>
    !!job &&
    active(job.validMs) &&
    job.validMs <= 30000 &&
    positive(job.runId) &&
    positive(job.id) &&
    isSafeJobText(job.name) &&
    isSafeRunnerRepo(repo);
  const next = Math.min(
    ...runners.map(({ validMs, job }) =>
      Math.min(
        validMs - age,
        job && validJob(job) ? Math.min(1000, job.validMs - age) : Infinity,
      ),
    ),
    left !== undefined && budget?.reset === true
      ? Math.min(1000, windowMs! - age)
      : Infinity,
    blocked > 0 ? Math.min(1000, blocked - age) : Infinity,
    retry > blocked ? Math.min(1000, retry - age) : Infinity,
  );
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => tick((n) => n + 1), next);
    return () => window.clearTimeout(timer);
  });
  if (age >= 30000) return null;
  const { pendingCleanup, cleanupIssue } = cleanupStatus(fleet.report!);
  return (
    <div className="space-y-1 tabular-nums">
      {runners.map(({ slot, runnerId, job }) => {
        const valid = validJob(job);
        const jobUrl =
          valid && job
            ? `https://github.com/${repo}/actions/runs/${job.runId}/job/${job.id}`
            : undefined;
        return (
          <div key={slot}>
            <p>{copy.busyRunner(slot, runnerId)}</p>
            {valid && job ? (
              <p>
                <bdi>{job.name}</bdi> · {positive(job.pr) && `PR #${job.pr} · `}
                <bdi>{isSafeJobText(job.branch) ? job.branch : '—'}</bdi> ·{' '}
                {copy.jobElapsed(
                  job.elapsedMs !== undefined &&
                    Number.isSafeInteger(job.elapsedMs) &&
                    job.elapsedMs >= 0
                    ? formatCountdownMmSs(
                        Math.floor((job.elapsedMs + elapsedAge) / 1000) * 1000,
                        0,
                      )
                    : '—',
                )}{' '}
                ·{' '}
                <a
                  className="text-primary underline"
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${copy.busyRunner(slot, runnerId)}: ${job.name} · ${copy.jobLogs}`}
                  href={jobUrl}
                  onClick={(event) => openExternal(event, jobUrl)}
                >
                  {copy.jobLogs}
                </a>
              </p>
            ) : (
              <p>{copy.jobUnknown}</p>
            )}
          </div>
        );
      })}
      {!!slotUsage?.busy && runners.length < slotUsage.busy && (
        <p>{copy.jobUnknown}</p>
      )}
      <p>
        {copy.apiBudget(
          left ?? '—',
          left !== undefined && budget?.reset === true
            ? formatCountdownMmSs(windowMs!, age)
            : '—',
        )}
      </p>
      {blocked > 0 && <p>{copy.cooldown(formatCountdownMmSs(blocked, age))}</p>}
      {retry > blocked && (
        <p>{copy.reserve(formatCountdownMmSs(retry, age))}</p>
      )}
      {(pendingCleanup || cleanupIssue) && (
        <p>
          {copy.pendingCleanup(
            String(pendingCleanup ?? '—'),
            cleanupIssue && copy.cleanupIssue[cleanupIssue],
          )}
        </p>
      )}
      {fleet.report!.runner.state !== 'stopped' &&
        budget?.cleanupFailed === true && <p>{copy.cleanupFailed}</p>}
      {!!slotUsage?.failed && !blocked && !retry && <p>{copy.slotRetry}</p>}
    </div>
  );
}

export function FleetResources({
  hosts,
  summary = false,
}: {
  hosts: WorkerGatewayNode[];
  summary?: boolean;
}) {
  const copy = useComputeNodesMessages();
  const rows = hosts.flatMap(({ fleet }) =>
    fleet?.report ? [fleet.report.resources] : [],
  );
  const sum = (get: (row: (typeof rows)[number]) => number) =>
    rows.reduce((total, row) => total + get(row), 0);
  const bytes = (get: (row: (typeof rows)[number]) => number | undefined) =>
    formatCapacityBytes(sum((row) => get(row) ?? NaN)) ?? '—';
  const storage = !summary && rows.length === 1 ? rows[0]?.storage : undefined;
  const cores = sum((row) => row.cpuCount);
  const cpu = sum((row) => row.cpuCount * (row.cpuUsagePercent ?? NaN)) / cores;
  const complete = rows.every((row) => row.slotUsage);
  const count = (key: 'busy' | 'idle' | 'failed' | 'draining') =>
    complete ? sum((row) => row.slotUsage![key]) : '—';
  return (
    <div className="space-y-1 text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
      {summary && (
        <p className="font-medium text-foreground">
          {copy.fleetSummary(rows.length, hosts.length)}
        </p>
      )}
      {rows.length > 0 && (!summary || rows.length > 1) && (
        <>
          <p>
            {copy.runnerCapacity(
              cores,
              bytes((r) => r.memoryBytes),
              bytes((r) => r.freeDiskBytes),
              sum((r) => r.slots),
            )}
          </p>
          <p>
            {copy.fleetUsage(
              Number.isFinite(cpu) ? `${Number(cpu.toFixed(1))}%` : '—',
              bytes((r) => r.usedMemoryBytes),
              bytes((r) => r.availableMemoryBytes),
              bytes((r) => r.diskBytes),
            )}
          </p>
          <p>
            {copy.slotCounts(
              count('busy'),
              count('idle'),
              count('failed'),
              sum((r) => r.slotUsage?.unknown ?? r.slots),
              count('draining'),
            )}
          </p>
          {storage && (
            <>
              <p className="font-medium text-foreground">
                Docker · {storage.driver ?? '—'} / {storage.filesystem ?? '—'} ·{' '}
                {copy.storageRisk[storage.risk]}
              </p>
              <p>
                {copy.dockerFree(
                  storageBytes(storage.freeBytes),
                  storage.freeInodes ?? '—',
                )}
              </p>
              <p>
                {copy.layerPeak(
                  storageBytes(storage.peakBytes),
                  storage.peakInodes ?? '—',
                )}
              </p>
              <p>
                {copy.storageMode[storage.mode]}
                {storage.bytes !== undefined &&
                  ` ${storageBytes(storage.bytes)}`}
                {storage.inodes !== undefined &&
                  ` · ${copy.softInodes(storage.inodes)}`}{' '}
                · {copy.storageQuota[storage.quota]}
              </p>
            </>
          )}
        </>
      )}
      {summary && rows.length > 0 && <p>{copy.idleHint}</p>}
    </div>
  );
}
