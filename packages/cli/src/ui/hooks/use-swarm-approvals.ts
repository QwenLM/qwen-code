/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { SwarmManager } from '@qwen-code/qwen-code-core/agents/swarm/swarm-manager.js';
import type { SwarmApprovalRequestEvent } from '@qwen-code/qwen-code-core/agents/swarm/types.js';
import {
  forwardApproval,
  registerLeader,
  unregisterLeader,
  wrapConfirmWithBadge,
  type ForwardedApproval,
} from '@qwen-code/qwen-code-core/agents/team/leaderPermissionBridge.js';
import type {
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
} from '@qwen-code/qwen-code-core/tools/tools.js';

export interface UseSwarmApprovalsResult {
  /** The head approval waiting for user confirmation, with a pop-on-confirm wrapper. */
  currentApproval: ForwardedApproval | null;
  /** Number of pending forwarded approvals (including current). */
  pendingCount: number;
}

/**
 * Registers the CLI TUI as the leader confirmation handler on
 * `leaderPermissionBridge` and subscribes to the active session's
 * `SwarmManager` `swarm_approval_request` events so worker tool approvals
 * surface in the TUI badged with the worker's name and color.
 */
export function useSwarmApprovals(config: Config): UseSwarmApprovalsResult {
  const [queue, setQueue] = useState<ForwardedApproval[]>([]);

  const enqueueApproval = useCallback((approval: ForwardedApproval) => {
    setQueue((prev) => [...prev, approval]);
  }, []);

  useEffect(() => {
    registerLeader({ enqueueApproval });
    return () => {
      unregisterLeader();
    };
  }, [enqueueApproval]);

  useEffect(() => {
    let detachManager: (() => void) | null = null;

    const attachManager = (manager: SwarmManager | null) => {
      detachManager?.();
      detachManager = null;
      if (!manager) return;

      const onApprovalRequest = (event: SwarmApprovalRequestEvent) => {
        const wrapped = wrapConfirmWithBadge(
          event.confirmationDetails,
          event.memberName,
          event.respond,
          event.memberColor,
        );
        forwardApproval(event.memberName, event.memberColor, wrapped);
      };

      const emitter = manager as {
        on?: (
          event: string,
          listener: (e: SwarmApprovalRequestEvent) => void,
        ) => unknown;
        off?: (
          event: string,
          listener: (e: SwarmApprovalRequestEvent) => void,
        ) => unknown;
        events?: {
          on: (
            event: string,
            listener: (e: SwarmApprovalRequestEvent) => void,
          ) => unknown;
          off: (
            event: string,
            listener: (e: SwarmApprovalRequestEvent) => void,
          ) => unknown;
        };
      };

      if (
        typeof emitter.on === 'function' &&
        typeof emitter.off === 'function'
      ) {
        emitter.on('swarm_approval_request', onApprovalRequest);
        detachManager = () =>
          emitter.off?.('swarm_approval_request', onApprovalRequest);
      } else if (emitter.events) {
        emitter.events.on('swarm_approval_request', onApprovalRequest);
        detachManager = () =>
          emitter.events?.off('swarm_approval_request', onApprovalRequest);
      }
    };

    const subscribe = (
      config as {
        onSwarmManagerChange?: (
          cb: ((m: SwarmManager | null) => void) | null,
          prev?: (m: SwarmManager | null) => void,
        ) => void;
      }
    ).onSwarmManagerChange;

    const getManager = (
      config as { getSwarmManager?: () => SwarmManager | null }
    ).getSwarmManager;

    if (typeof subscribe === 'function') {
      subscribe.call(config, attachManager);
    }
    if (typeof getManager === 'function') {
      attachManager(getManager.call(config) ?? null);
    }

    return () => {
      detachManager?.();
      if (typeof subscribe === 'function') {
        subscribe.call(config, null, attachManager);
      }
    };
  }, [config]);

  const currentApproval = useMemo<ForwardedApproval | null>(() => {
    const head = queue[0];
    if (!head) return null;
    const originalOnConfirm = head.details.onConfirm;
    return {
      ...head,
      details: {
        ...head.details,
        onConfirm: async (
          outcome: ToolConfirmationOutcome,
          payload?: ToolConfirmationPayload,
        ) => {
          setQueue((prev) => prev.slice(1));
          await originalOnConfirm(outcome, payload);
        },
      },
    };
  }, [queue]);

  return {
    currentApproval,
    pendingCount: queue.length,
  };
}
