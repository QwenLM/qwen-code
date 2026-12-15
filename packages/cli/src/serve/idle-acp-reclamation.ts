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

export type IdleAcpReclaimer = (
  requesterWorkspaceId: string,
  signal?: AbortSignal,
) => Promise<void>;

export function createIdleAcpReclaimer(options: {
  registry: WorkspaceRegistry;
  processes: ProcessRegistry;
  policy: ChildHeapPolicy;
  ownsBridge: (bridge: WorkspaceRuntime['bridge']) => boolean;
  getActivity: (
    runtime: WorkspaceRuntime,
  ) => WorkspaceRemovalActivity | undefined;
}): IdleAcpReclaimer {
  return async (requesterWorkspaceId, signal) => {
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
    const eligible = (
      runtime: WorkspaceRuntime,
      overflowOnly: boolean,
    ): boolean => {
      const entry = options.registry.getEntryByWorkspaceId(runtime.workspaceId);
      const isRequester = runtime.workspaceId === requesterWorkspaceId;
      if (
        entry?.state !== 'active' ||
        entry.current?.runtime !== runtime ||
        entry.current.guard.closed ||
        !runtime.trusted ||
        (isRequester && !overflowOnly) ||
        (runtime.provenance !== undefined &&
          runtime.provenance !== 'existing') ||
        !options.ownsBridge(runtime.bridge) ||
        !runtime.bridge.reclaimIdleChannel
      ) {
        return false;
      }
      if (overflowOnly) {
        return (runtime.bridge.liveChannelCount ?? 0) > 1;
      }
      const activity = options.getActivity(runtime);
      return (
        activity !== undefined &&
        Object.values(activity).every((count) => count === 0)
      );
    };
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
}
