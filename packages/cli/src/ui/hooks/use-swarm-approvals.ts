/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { SwarmManager } from '@qwen-code/qwen-code-core/agents/swarm/swarm-manager.js';
import type { SwarmApprovalRequestEvent } from '@qwen-code/qwen-code-core/agents/swarm/types.js';
import { SwarmActivation } from '@qwen-code/qwen-code-core/tools/swarm-activation.js';
import {
  wrapConfirmWithBadge,
  type ForwardedApproval,
} from '@qwen-code/qwen-code-core/agents/team/leaderPermissionBridge.js';
import type {
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type { Key } from './useKeypress.js';

export interface SwarmForwardedApproval extends ForwardedApproval {
  approvalId?: string;
}

export interface UseSwarmApprovalsResult {
  /** The head approval waiting for user confirmation, with a pop-on-confirm wrapper. */
  currentApproval: SwarmForwardedApproval | null;
  /** Number of pending forwarded approvals (including current). */
  pendingCount: number;
}

/**
 * Subscribes directly to the active session's `SwarmManager`
 * `swarm_approval_request` events so worker tool approvals surface in the TUI
 * badged with the worker's name and color without colliding with the
 * process-global Agent Team `leaderPermissionBridge` singleton.
 */
export function useSwarmApprovals(config: Config): UseSwarmApprovalsResult {
  const [queue, setQueue] = useState<SwarmForwardedApproval[]>([]);
  const seqRef = useRef(0);

  const enqueueApproval = useCallback((approval: SwarmForwardedApproval) => {
    setQueue((prev) => {
      if (approval.approvalId) {
        const existingIdx = prev.findIndex(
          (item) => item.approvalId === approval.approvalId,
        );
        if (existingIdx !== -1) {
          const next = [...prev];
          next[existingIdx] = approval;
          return next;
        }
      }
      return [...prev, approval];
    });
  }, []);

  useEffect(() => {
    let detachManager: (() => void) | null = null;

    const attachManager = (manager: SwarmManager | null) => {
      detachManager?.();
      detachManager = null;
      setQueue([]);
      if (!manager) return;

      const onApprovalRequest = (event: SwarmApprovalRequestEvent) => {
        const approvalId = event.callId || `swarm-approval-${++seqRef.current}`;
        const wrapped = wrapConfirmWithBadge(
          event.confirmationDetails,
          event.memberName,
          event.respond,
          event.memberColor,
        );
        enqueueApproval({
          approvalId,
          teammateName: event.memberName,
          teammateColor: event.memberColor,
          details: wrapped,
        });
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
  }, [config, enqueueApproval]);

  const currentApproval = useMemo<SwarmForwardedApproval | null>(() => {
    const head = queue[0];
    if (!head) return null;
    const originalOnConfirm = head.details.onConfirm;
    const headId = head.approvalId;
    return {
      ...head,
      details: {
        ...head.details,
        onConfirm: async (
          outcome: ToolConfirmationOutcome,
          payload?: ToolConfirmationPayload,
        ) => {
          setQueue((prev) =>
            headId
              ? prev.filter((item) => item.approvalId !== headId)
              : prev.slice(1),
          );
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

export interface SwarmUiStateSlice {
  isSwarmBoardOpen: boolean;
  forwardedSwarmApproval: SwarmForwardedApproval | null;
}

export interface SwarmUiActionsSlice {
  openSwarmBoard: () => void;
  closeSwarmBoard: () => void;
}

export interface UseSwarmUiResult {
  isSwarmBoardOpen: boolean;
  forwardedSwarmApproval: SwarmForwardedApproval | null;
  openSwarmBoard: () => void;
  closeSwarmBoard: () => void;
  hasOverlayOpen: boolean;
  handleSwarmToggleKey: (key: Key) => boolean;
  uiState: SwarmUiStateSlice;
  uiActions: SwarmUiActionsSlice;
}

/**
 * Consolidates CLI Swarm UI dialog state, Alt+S toggle handling, and
 * leaderPermissionBridge worker approval forwarding for AppContainer.
 */
export function useSwarmUi(config: Config): UseSwarmUiResult {
  const [isSwarmBoardOpen, setIsSwarmBoardOpen] = useState(false);
  const openSwarmBoard = useCallback(() => setIsSwarmBoardOpen(true), []);
  const closeSwarmBoard = useCallback(() => setIsSwarmBoardOpen(false), []);
  const { currentApproval: forwardedSwarmApproval } = useSwarmApprovals(config);

  useEffect(() => {
    const enabled = (
      config as { isSwarmEnabled?: () => boolean }
    ).isSwarmEnabled?.();
    const existing = (
      config as { getSwarmManager?: () => unknown }
    ).getSwarmManager?.();
    const sessionId = (
      config as { getSessionId?: () => string }
    ).getSessionId?.();
    if (!enabled || existing || !sessionId) return;
    void SwarmActivation.maybeReactivateOnResume(config, sessionId).catch(
      () => {},
    );
  }, [config]);

  const handleSwarmToggleKey = useCallback(
    (key: Key): boolean => {
      if (!key.meta || key.ctrl || key.paste || key.name !== 's') {
        return false;
      }
      const swarmAvailable =
        (config as { isSwarmEnabled?: () => boolean }).isSwarmEnabled?.() ||
        Boolean(
          (config as { getSwarmManager?: () => unknown }).getSwarmManager?.(),
        );
      if (!swarmAvailable) return false;
      setIsSwarmBoardOpen((prev) => !prev);
      return true;
    },
    [config],
  );

  const uiState = useMemo<SwarmUiStateSlice>(
    () => ({ isSwarmBoardOpen, forwardedSwarmApproval }),
    [isSwarmBoardOpen, forwardedSwarmApproval],
  );
  const uiActions = useMemo<SwarmUiActionsSlice>(
    () => ({ openSwarmBoard, closeSwarmBoard }),
    [openSwarmBoard, closeSwarmBoard],
  );

  return useMemo(
    () => ({
      isSwarmBoardOpen,
      forwardedSwarmApproval,
      openSwarmBoard,
      closeSwarmBoard,
      hasOverlayOpen: isSwarmBoardOpen || !!forwardedSwarmApproval,
      handleSwarmToggleKey,
      uiState,
      uiActions,
    }),
    [
      isSwarmBoardOpen,
      forwardedSwarmApproval,
      openSwarmBoard,
      closeSwarmBoard,
      handleSwarmToggleKey,
      uiState,
      uiActions,
    ],
  );
}
