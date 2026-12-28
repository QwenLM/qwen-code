/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useComputeNodesMessages } from './compute-nodes-messages';
import {
  formatCapacityBytes,
  type WorkerGatewayNode,
} from './worker-gateway-client';

function storageBytes(value?: number) {
  return value && value < 1024
    ? `${value} B`
    : (formatCapacityBytes(value) ?? '—');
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
      {rows.length > 0 && (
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
          {summary && <p>{copy.idleHint}</p>}
        </>
      )}
    </div>
  );
}
