/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeIdleChannelCandidate } from '@qwen-code/acp-bridge/bridgeTypes';
import type { ChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import type { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import type { WorkspaceRemovalActivity } from './workspace-activity.js';

export const DEFAULT_IDLE_ACP_RECLAIM_AFTER_MS = 5 * 60_000;

export function resolveIdleAcpReclaimAfterMs(options: {
  configuredAfterMs?: number;
  channelIdleTimeoutMs?: number;
}): number {
  const configured =
    options.configuredAfterMs ?? DEFAULT_IDLE_ACP_RECLAIM_AFTER_MS;
  if (configured <= 0) return 0;
  const channelIdleMs = options.channelIdleTimeoutMs ?? 0;
  return channelIdleMs > 0 ? Math.max(configured, channelIdleMs) : configured;
}

export type IdleAcpReclaimer = (
  requesterWorkspaceId: string,
  signal?: AbortSignal,
) => Promise<void>;

export interface IdleAcpChannelSweepOptions {
  /** Reclaim only channels whose `lastUsedAt` is at least this old. */
  minIdleMs?: number;
  /** Test seam; defaults to `Date.now()`. */
  now?: number;
  signal?: AbortSignal;
}

export type IdleAcpChannelSweeper = (
  options?: IdleAcpChannelSweepOptions,
) => Promise<number>;

export interface IdleAcpReclamationOptions {
  registry: WorkspaceRegistry;
  processes: ProcessRegistry;
  policy: ChildHeapPolicy;
  ownsBridge: (bridge: WorkspaceRuntime['bridge']) => boolean;
  getActivity: (
    runtime: WorkspaceRuntime,
  ) => WorkspaceRemovalActivity | undefined;
}

export interface IdleAcpReclamation {
  reclaim: IdleAcpReclaimer;
  sweep: IdleAcpChannelSweeper;
}

export function createIdleAcpReclamation(
  options: IdleAcpReclamationOptions,
): IdleAcpReclamation {
  const eligibleRuntime = (runtime: WorkspaceRuntime): boolean => {
    const entry = options.registry.getEntryByWorkspaceId(runtime.workspaceId);
    return (
      entry?.state === 'active' &&
      entry.current?.runtime === runtime &&
      !entry.current.guard.closed &&
      runtime.trusted &&
      (runtime.provenance === undefined || runtime.provenance === 'existing') &&
      options.ownsBridge(runtime.bridge) &&
      Boolean(runtime.bridge.reclaimIdleChannel)
    );
  };
  const eligibleIdle = (
    runtime: WorkspaceRuntime,
    requesterWorkspaceId?: string,
  ): boolean => {
    if (!eligibleRuntime(runtime)) return false;
    if (
      requesterWorkspaceId !== undefined &&
      runtime.workspaceId === requesterWorkspaceId
    ) {
      return false;
    }
    const activity = options.getActivity(runtime);
    return (
      activity !== undefined &&
      Object.values(activity).every((count) => count === 0)
    );
  };
  const eligibleOverflow = (runtime: WorkspaceRuntime): boolean =>
    eligibleRuntime(runtime) && (runtime.bridge.liveChannelCount ?? 0) > 1;

  const reclaim: IdleAcpReclaimer = async (requesterWorkspaceId, signal) => {
    const policy = options.policy.snapshot();
    const requester =
      options.registry.getEntryByWorkspaceId(requesterWorkspaceId);
    if (
      signal?.aborted ||
      (requester?.state === 'active' && !requester.current?.runtime.trusted) ||
      (policy.mode !== 'admit' && policy.mode !== 'enforce') ||
      options.processes.committedProcessCount < policy.maxConcurrentChildren!
    ) {
      return;
    }
    const eligible = (runtime: WorkspaceRuntime, overflowOnly: boolean) =>
      overflowOnly
        ? eligibleOverflow(runtime)
        : eligibleIdle(runtime, requesterWorkspaceId);
    const pickCandidate = (overflowOnly: boolean) => {
      const candidates: Array<{
        runtime: WorkspaceRuntime;
        channel: BridgeIdleChannelCandidate;
      }> = [];
      for (const runtime of options.registry.listManaged()) {
        if (!eligible(runtime, overflowOnly)) continue;
        const channel = runtime.bridge.getIdleChannelCandidate?.();
        if (channel) candidates.push({ runtime, channel });
      }
      candidates.sort(
        (a, b) =>
          a.channel.lastUsedAt - b.channel.lastUsedAt ||
          a.runtime.workspaceId.localeCompare(b.runtime.workspaceId),
      );
      return candidates[0];
    };
    const idleWorkspace = pickCandidate(false);
    const overflowShard = idleWorkspace ? undefined : pickCandidate(true);
    const selected = idleWorkspace ?? overflowShard;
    const isOverflowPass = !idleWorkspace && Boolean(overflowShard);
    if (
      !selected ||
      signal?.aborted ||
      !eligible(selected.runtime, isOverflowPass)
    ) {
      return;
    }
    await selected.runtime.bridge.reclaimIdleChannel!(selected.channel, signal);
  };

  let sweepInFlight: Promise<number> | undefined;
  const runSweep: IdleAcpChannelSweeper = async (sweepOptions = {}) => {
    const minIdleMs = sweepOptions.minIdleMs ?? 0;
    if (
      sweepOptions.signal?.aborted ||
      !Number.isFinite(minIdleMs) ||
      minIdleMs < 0
    ) {
      return 0;
    }
    const now = sweepOptions.now ?? Date.now();
    const candidates: Array<{
      runtime: WorkspaceRuntime;
      channel: BridgeIdleChannelCandidate;
    }> = [];
    for (const runtime of options.registry.listManaged()) {
      if (!eligibleIdle(runtime)) continue;
      const channel = runtime.bridge.getIdleChannelCandidate?.();
      if (!channel) continue;
      const idleForMs = now - channel.lastUsedAt;
      if (!Number.isFinite(idleForMs) || idleForMs < minIdleMs) continue;
      candidates.push({ runtime, channel });
    }
    candidates.sort(
      (a, b) =>
        a.channel.lastUsedAt - b.channel.lastUsedAt ||
        a.runtime.workspaceId.localeCompare(b.runtime.workspaceId),
    );
    let reclaimed = 0;
    for (const selected of candidates) {
      if (sweepOptions.signal?.aborted) break;
      if (!eligibleIdle(selected.runtime)) continue;
      const current = selected.runtime.bridge.getIdleChannelCandidate?.();
      if (
        !current ||
        current.channelId !== selected.channel.channelId ||
        current.runtimeEpoch !== selected.channel.runtimeEpoch ||
        current.lastUsedAt !== selected.channel.lastUsedAt
      ) {
        continue;
      }
      try {
        const ok = await selected.runtime.bridge.reclaimIdleChannel!(
          current,
          sweepOptions.signal,
        );
        if (ok) reclaimed += 1;
      } catch {
        // Isolate per-candidate reclamation failures so later idle channels still run.
      }
    }
    return reclaimed;
  };
  const sweep: IdleAcpChannelSweeper = (sweepOptions) => {
    if (sweepOptions?.signal?.aborted) return Promise.resolve(0);
    const requestedMinIdleMs = sweepOptions?.minIdleMs ?? 0;
    if (!Number.isFinite(requestedMinIdleMs) || requestedMinIdleMs < 0) {
      return Promise.resolve(0);
    }
    if (sweepInFlight) return sweepInFlight;
    const pending = runSweep(sweepOptions).finally(() => {
      if (sweepInFlight === pending) sweepInFlight = undefined;
    });
    sweepInFlight = pending;
    return pending;
  };
  return { reclaim, sweep };
}

export function createIdleAcpReclaimer(
  options: IdleAcpReclamationOptions,
): IdleAcpReclaimer {
  return createIdleAcpReclamation(options).reclaim;
}
