/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useReducer } from 'react';
import {
  formatCapacityBytes,
  type WorkerGatewayNode,
} from './worker-gateway-client';
import { useWorkerWorkspaceMessages } from './worker-workspace-messages';

const GiB = 1024 ** 3;
// Gateway stamps use its wall clock; a lagging browser clock must not hide
// every fresh snapshot as "from the future".
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

function useFresh(sampledAt: number) {
  const [, expire] = useReducer((n: number) => n + 1, 0);
  const expires = sampledAt + 90_000;
  const now = Date.now();
  const fresh = sampledAt <= now + CLOCK_SKEW_TOLERANCE_MS && now < expires;
  useEffect(() => {
    if (!fresh) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Re-arm after firing: a backward wall-clock jump can leave the snapshot
    // fresh again, and a single timer would never schedule its successor.
    const schedule = () => {
      const remaining = expires - Date.now();
      if (remaining <= 0) return;
      timer = setTimeout(() => {
        expire();
        schedule();
      }, remaining);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [expires, fresh]);
  return fresh;
}

export function WorkerResourceSummary({
  node,
  showRoot,
}: {
  node: WorkerGatewayNode;
  showRoot: boolean;
}) {
  const copy = useWorkerWorkspaceMessages();
  const r = node.resources;
  // A draining worker is still connected; only a lost connection invalidates
  // the snapshot, not the picker's separate decision to disable the row.
  const fresh =
    useFresh(Date.parse(r?.sampledAt ?? '')) && node.online === true;
  if (!r) return null;
  const cpu = fresh ? r.cpuPercent : undefined;
  const available = fresh ? r.availableMemoryBytes : undefined;
  const disk =
    fresh && showRoot && node.allowedRoots.length === 1
      ? r.singleRootFreeBytes
      : undefined;
  const low =
    (cpu !== undefined && cpu >= 90) ||
    (available !== undefined && available < GiB) ||
    (disk !== undefined && disk < 5 * GiB);
  const summary = [
    r.arch,
    r.cpuCount && copy.cpuCount(r.cpuCount),
    cpu !== undefined && `CPU ${Number(cpu.toFixed(1))}%`,
    r.totalMemoryBytes && `${formatCapacityBytes(r.totalMemoryBytes)} RAM`,
    available !== undefined && copy.memoryFree(formatCapacityBytes(available)!),
    disk !== undefined && copy.rootFree(formatCapacityBytes(disk)!),
  ]
    .filter(Boolean)
    .join(' · ');
  return summary ? (
    <span className="w-full text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
      {summary}
      {low && (
        <span className="font-medium text-destructive">
          {' '}
          · {copy.lowResources}
        </span>
      )}
    </span>
  ) : null;
}

export function WorkerDirectorySpace({
  node,
  measurement,
}: {
  node: WorkerGatewayNode;
  measurement?: { bytes: number; sampledAt: number };
}) {
  const copy = useWorkerWorkspaceMessages();
  const directoryFresh = useFresh(measurement?.sampledAt ?? NaN);
  const rootFresh = useFresh(Date.parse(node.resources?.sampledAt ?? ''));
  const bytes = directoryFresh
    ? measurement?.bytes
    : rootFresh && node.allowedRoots.length === 1
      ? node.resources?.singleRootFreeBytes
      : undefined;
  const size = formatCapacityBytes(bytes);
  if (node.online !== true || bytes === undefined || !size) return null;
  return (
    <span className="block text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
      {directoryFresh ? copy.directoryFree(size) : copy.rootFree(size)}
      {bytes < 5 * GiB && (
        <span className="font-medium text-destructive">
          {' '}
          · {copy.lowResources}
        </span>
      )}
    </span>
  );
}
