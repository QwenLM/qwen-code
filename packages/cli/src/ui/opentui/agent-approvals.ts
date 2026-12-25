/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type {
  AgentApprovalRequestEvent,
  AgentTask,
  Config,
  TeammateApprovalRequestEvent,
  TeammateApprovalResolvedEvent,
  TeamManager,
  ToolCallConfirmationDetails,
} from '@qwen-code/qwen-code-core';
import { buildBackgroundEntryLabel } from '@qwen-code/qwen-code-core/agents/background-tasks.js';
import { TeamEventType } from '@qwen-code/qwen-code-core/agents/team/team-events.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { t } from '../../i18n/index.js';
import { sanitizeTerminalText } from '../utils/textUtils.js';
import type { OpenTuiComposerHandle } from './input-submission.js';
import type { WaitingCallInfo } from './live-session.js';

const debugLogger = createDebugLogger('OPENTUI_AGENT_APPROVALS');
const COMPOSER_POLL_MS = 200;
const TEAMMATE = 'teammate:';
const NO_CALLS: readonly WaitingCallInfo[] = [];

interface AgentCall extends WaitingCallInfo {
  requestedBy: string;
  owner: string;
}

/** Call ids are unique only within one conversation. */
const keyOf = (
  owner: string,
  { callId, subagentId = '' }: { callId: string; subagentId?: string },
) => `${owner}:${subagentId}:${callId}`;

function agentCall(
  owner: string,
  requestedBy: string,
  request: {
    callId: string;
    subagentId?: string;
    name: string;
    confirmationDetails: AgentApprovalRequestEvent['confirmationDetails'];
  },
  onConfirm: ToolCallConfirmationDetails['onConfirm'],
): AgentCall {
  return {
    owner,
    requestedBy: sanitizeTerminalText(requestedBy),
    callId: keyOf(owner, request),
    name: request.name,
    confirmationDetails: {
      ...request.confirmationDetails,
      onConfirm: (outcome, payload) =>
        onConfirm(outcome, payload).catch((error) =>
          debugLogger.warn('Answering an agent approval failed:', error),
        ),
    } as ToolCallConfirmationDetails,
  };
}

/**
 * The calls of subagents, background agents and teammates that wait for the
 * user. A confirmation replaces the composer and takes its keys, so the calls
 * wait until the composer is empty.
 */
export function useAgentApprovals({
  config,
  composer,
  notify,
}: {
  config: Config;
  composer: RefObject<OpenTuiComposerHandle | null>;
  notify: (text: string) => void;
}): {
  agentCalls: readonly WaitingCallInfo[];
  settleAgentCall: (callId: string) => void;
} {
  const [calls, setCalls] = useState<readonly AgentCall[]>([]);
  const [shown, setShown] = useState(false);

  const settleAgentCall = useCallback(
    (callId: string) =>
      setCalls((prev) => prev.filter((call) => call.callId !== callId)),
    [],
  );

  useEffect(() => {
    const add = (added: readonly AgentCall[]) =>
      setCalls((prev) => [
        ...prev,
        ...added.filter(({ callId }) =>
          prev.every((call) => call.callId !== callId),
        ),
      ]);
    const registry = config.getBackgroundTaskRegistry();
    const stopInlineApprovals = registry.onInlineApproval((event, entry) => {
      const { agentId } = entry;
      add([
        agentCall(
          agentId,
          buildBackgroundEntryLabel(entry),
          { ...event, subagentId: undefined },
          event.respond,
        ),
      ]);
    });
    registry.setApprovalChangeCallback((entry: AgentTask) => {
      const { agentId, inlineApprovals = [], pendingApprovals = [] } = entry;
      const open = new Set(
        [...inlineApprovals, ...pendingApprovals].map((approval) =>
          keyOf(agentId, approval),
        ),
      );
      setCalls((prev) =>
        prev.filter(
          ({ owner, callId }) => owner !== agentId || open.has(callId),
        ),
      );
      add(
        pendingApprovals.map((approval) =>
          agentCall(
            agentId,
            buildBackgroundEntryLabel(entry),
            {
              ...approval,
              confirmationDetails: {
                ...approval.confirmationDetails,
                hideAlwaysAllow: true,
              } as typeof approval.confirmationDetails,
            },
            async (outcome, payload) => {
              await registry.resolvePendingApproval(
                agentId,
                approval.callId,
                outcome,
                payload,
                approval.subagentId,
              );
            },
          ),
        ),
      );
    });

    let team: TeamManager | null = null;
    const onRequest = (event: TeammateApprovalRequestEvent) => {
      const { teammateName, toolName, confirmationDetails } = event;
      if (!confirmationDetails) {
        void event.respond(ToolConfirmationOutcome.Cancel).catch(() => {});
        return;
      }
      add([
        agentCall(
          TEAMMATE + teammateName,
          teammateName,
          { callId: event.callId, name: toolName, confirmationDetails },
          event.respond,
        ),
      ]);
    };
    const onResolved = ({
      teammateName,
      callId,
    }: TeammateApprovalResolvedEvent) =>
      settleAgentCall(keyOf(TEAMMATE + teammateName, { callId }));
    const onTeamChange = (next: TeamManager | null) => {
      const previous = team?.getEventEmitter();
      previous?.off(TeamEventType.TEAMMATE_APPROVAL_REQUEST, onRequest);
      previous?.off(TeamEventType.TEAMMATE_APPROVAL_RESOLVED, onResolved);
      setCalls((prev) =>
        prev.filter(({ owner }) => !owner.startsWith(TEAMMATE)),
      );
      team = next;
      const emitter = next?.getEventEmitter();
      emitter?.on(TeamEventType.TEAMMATE_APPROVAL_REQUEST, onRequest);
      emitter?.on(TeamEventType.TEAMMATE_APPROVAL_RESOLVED, onResolved);
    };
    config.onTeamManagerChange(onTeamChange);
    onTeamChange(config.getTeamManager());

    return () => {
      stopInlineApprovals();
      registry.setApprovalChangeCallback(undefined);
      config.onTeamManagerChange(null, onTeamChange);
      onTeamChange(null);
    };
  }, [config, settleAgentCall]);

  const requestedBy = calls[0]?.requestedBy;
  const waiting = requestedBy !== undefined;
  const requestedByRef = useRef(requestedBy);
  requestedByRef.current = requestedBy;
  useEffect(() => {
    if (!waiting) {
      setShown(false);
      return undefined;
    }
    let notified = false;
    const show = () => {
      const text = composer.current?.getText();
      if (text === '') {
        clearInterval(timer);
        setShown(true);
      } else if (text && !notified) {
        notified = true;
        notify(
          t(
            '"{{agent}}" needs your approval. Send or clear your input to answer.',
            { agent: requestedByRef.current ?? '' },
          ),
        );
      }
    };
    const timer = setInterval(show, COMPOSER_POLL_MS);
    show();
    return () => clearInterval(timer);
  }, [waiting, composer, notify]);

  return { agentCalls: shown ? calls : NO_CALLS, settleAgentCall };
}
