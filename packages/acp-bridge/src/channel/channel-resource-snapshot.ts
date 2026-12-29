/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildHeapReport, LegacyWorkerSample } from '../bridgeTypes.js';
import type { ShellRootSample } from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import { parseShellRoots } from './process-ownership.js';
import { maxChildHeap } from './child-heap-report.js';
import type { HarnessChannel } from './channel-lifecycle.js';
import { requestChild } from './request-child.js';
import { SERVE_STATUS_EXT_METHODS } from '../status.js';
import { raceLongLived } from '../utils/race-long-lived.js';
import { withTimeout } from '../utils/with-timeout.js';

/**
 * Caps on the one variable-length field a child controls in its heap
 * report. V8 exposes 11 spaces on Node 22 and 13 on Node 24, all named well
 * under 64 characters, so a legitimate report never approaches either.
 */
const MAX_CHILD_HEAP_UNCLASSIFIED_NAMES = 64;
const MAX_CHILD_HEAP_SPACE_NAME_LENGTH = 64;
export const STALE_CHILD_RESOURCE_MS = 30_000;

export interface ChildResourceTotals {
  rssBytes: number;
  cpuPercent: number;
  ageMs: number;
  children: number;
  heapReported: number;
  heap?: ChildHeapReport;
}

export interface ResourceChannelTarget {
  readonly id: string;
  readonly harness: HarnessChannel;
  readonly connection: {
    extMethod(
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
  };
}

export function parseChildHeapReport(
  value: unknown,
): ChildHeapReport | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const counts: Array<keyof ChildHeapReport> = [
    'peakOldGenerationBytes',
    'peakLiveSetBytes',
    'peakTotalHeapBytes',
    'majorGcCount',
    'majorGcMs',
  ];
  const parsed: Record<string, number> = {};
  for (const key of counts) {
    const n = raw[key];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
      return undefined;
    }
    parsed[key] = n;
  }
  const names = raw['unclassifiedSpaceNames'];
  if (
    !Array.isArray(names) ||
    names.length > MAX_CHILD_HEAP_UNCLASSIFIED_NAMES ||
    names.some(
      (name) =>
        typeof name !== 'string' ||
        name.length > MAX_CHILD_HEAP_SPACE_NAME_LENGTH,
    )
  ) {
    return undefined;
  }
  return {
    peakOldGenerationBytes: parsed['peakOldGenerationBytes'],
    peakLiveSetBytes: parsed['peakLiveSetBytes'],
    peakTotalHeapBytes: parsed['peakTotalHeapBytes'],
    majorGcCount: parsed['majorGcCount'],
    majorGcMs: parsed['majorGcMs'],
    unclassifiedSpaceNames: names as string[],
  };
}

export function getFreshChildRssBytes(
  channel: HarnessChannel,
  now = Date.now(),
): number | undefined {
  if (channel.childResourceAt === undefined) return undefined;
  if (now - channel.childResourceAt > STALE_CHILD_RESOURCE_MS) return undefined;
  return typeof channel.childRssBytes === 'number' &&
    Number.isFinite(channel.childRssBytes)
    ? channel.childRssBytes
    : undefined;
}

export function createChannelResourceTracker<
  T extends ResourceChannelTarget,
>(options: {
  boundWorkspace: string;
  initTimeoutMs: number;
  liveChannelInfos: () => T[];
  sessions: (info: T) => Map<string, object>;
  primaryChannel: () => HarnessChannel | undefined;
  getChannelClosedReject: (info: T) => Promise<never>;
  withWorkspaceStatusRead: <R>(info: T, fn: () => Promise<R>) => Promise<R>;
  onDebugLine: (line: string) => void;
}) {
  const refreshing = new WeakSet<HarnessChannel>();
  const samples = new WeakMap<
    HarnessChannel,
    {
      sampledAt: number;
      owners: Map<string, WeakRef<object>>;
      rssBytes?: number;
      shellRoots?: ShellRootSample[];
    }
  >();

  function legacyWorkers(): LegacyWorkerSample[] {
    const now = Date.now();
    const workers: LegacyWorkerSample[] = [];
    for (const info of options.liveChannelInfos()) {
      const sample = samples.get(info.harness);
      const pid = info.harness.channel.pid;
      if (
        !pid ||
        !sample ||
        now < sample.sampledAt ||
        now - sample.sampledAt > STALE_CHILD_RESOURCE_MS
      )
        continue;
      const current = options.sessions(info);
      const sessionIds = [...current]
        .filter(([id, entry]) => sample.owners.get(id)?.deref() === entry)
        .map(([id]) => id);
      workers.push({
        pid,
        sampledAt: sample.sampledAt,
        rssBytes: sample.rssBytes,
        sessionIds,
        shellRoots: sample.shellRoots?.filter((root) =>
          sessionIds.includes(root.sessionId),
        ),
      });
    }
    return workers;
  }

  const refreshChannelResource = async (info: T): Promise<void> => {
    if (refreshing.has(info.harness)) return;
    refreshing.add(info.harness);
    try {
      const sampledAt = Date.now();
      const owners = new Map(
        [...options.sessions(info)].map(([id, entry]) => [
          id,
          new WeakRef(entry),
        ]),
      );
      const request = () =>
        withTimeout(
          raceLongLived(
            requestChild(
              info.connection,
              SERVE_STATUS_EXT_METHODS.workspaceResource,
              { cwd: options.boundWorkspace },
            ),
            options.getChannelClosedReject(info),
          ),
          options.initTimeoutMs,
          SERVE_STATUS_EXT_METHODS.workspaceResource,
        );
      // Only the primary workspace-control channel uses workspace status read;
      // managed channels and overflow shards are observed without re-arming
      // their idle timers or retiring them on a slow sample.
      const isPrimaryLegacy =
        info.harness.executionEngine !== 'managed' &&
        info.harness === options.primaryChannel();
      const res = isPrimaryLegacy
        ? await options.withWorkspaceStatusRead(info, request)
        : await request();
      if (!options.liveChannelInfos().includes(info)) return;
      if (typeof res.rssBytes === 'number' && Number.isFinite(res.rssBytes)) {
        info.harness.childRssBytes = res.rssBytes;
      }
      if (
        typeof res.cpuPercent === 'number' &&
        Number.isFinite(res.cpuPercent)
      ) {
        info.harness.childCpuPercent = Math.min(
          100,
          Math.max(0, res.cpuPercent),
        );
      }
      if (
        info.harness.executionEngine !== 'managed' &&
        info.harness.channel.pid
      ) {
        samples.set(info.harness, {
          sampledAt,
          owners,
          rssBytes:
            Number.isSafeInteger(res.rssBytes) && res.rssBytes > 0
              ? res.rssBytes
              : undefined,
          shellRoots: parseShellRoots(res.shellRoots),
        });
      }
      const heap = parseChildHeapReport(res.heap);
      if (heap) info.harness.childHeap = heap;
      info.harness.childResourceAt = Date.now();
    } catch (err) {
      options.onDebugLine(
        `child-resource refresh failed for channel ${info.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      refreshing.delete(info.harness);
    }
  };

  const refreshChildResource = async (): Promise<void> => {
    await Promise.all(options.liveChannelInfos().map(refreshChannelResource));
  };

  const getChildResourceSnapshot = (): ChildResourceTotals | undefined => {
    const totals: ChildResourceTotals = {
      rssBytes: 0,
      cpuPercent: 0,
      ageMs: 0,
      children: 0,
      heapReported: 0,
    };
    const now = Date.now();
    for (const info of options.liveChannelInfos()) {
      if (info.harness.childResourceAt === undefined) continue;
      const ageMs = now - info.harness.childResourceAt;
      if (ageMs > STALE_CHILD_RESOURCE_MS) continue;
      totals.rssBytes += info.harness.childRssBytes ?? 0;
      totals.cpuPercent = Math.min(
        100,
        totals.cpuPercent + (info.harness.childCpuPercent ?? 0),
      );
      totals.ageMs = Math.max(totals.ageMs, ageMs);
      totals.children += 1;
      const heap = info.harness.childHeap;
      if (heap) {
        totals.heapReported += 1;
        totals.heap = totals.heap ? maxChildHeap(totals.heap, heap) : heap;
      }
    }
    return totals.children > 0 ? totals : undefined;
  };

  return { refreshChildResource, getChildResourceSnapshot, legacyWorkers };
}
