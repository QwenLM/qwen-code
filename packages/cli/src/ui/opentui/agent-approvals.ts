/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
  teamSessionId?: string;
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
 * wait for an empty, idle composer and a release of foreground shell focus.
 */
export function useAgentApprovals({
  config,
  sessionId,
  composer,
  foregroundShellFocused,
  notify,
}: {
  config: Config;
  sessionId: string;
  composer: RefObject<OpenTuiComposerHandle | null>;
  foregroundShellFocused: boolean;
  notify: (text: string) => void;
}): {
  agentCalls: readonly WaitingCallInfo[];
  settleAgentCall: (callId: string) => void;
} {
  const [calls, setCalls] = useState<readonly AgentCall[]>([]);
  const [readySessionId, setReadySessionId] = useState<string>();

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

    let stopTeamApprovals: (() => void) | undefined;
    const onTeamChange = (team: TeamManager | null) => {
      stopTeamApprovals?.();
      stopTeamApprovals = undefined;
      setCalls((prev) =>
        prev.filter(({ owner }) => !owner.startsWith(TEAMMATE)),
      );
      if (!team) return;
      const teamSessionId = team.getTeamFile().leadSessionId;
      const ownerOf = (name: string) => `${TEAMMATE}${teamSessionId}:${name}`;
      const onRequest = (event: TeammateApprovalRequestEvent) => {
        const { teammateName, toolName, confirmationDetails } = event;
        if (!confirmationDetails || !teamSessionId) {
          void event.respond(ToolConfirmationOutcome.Cancel).catch(() => {});
          return;
        }
        add([
          {
            ...agentCall(
              ownerOf(teammateName),
              teammateName,
              { callId: event.callId, name: toolName, confirmationDetails },
              (outcome, payload) =>
                teamSessionId === config.getSessionId()
                  ? event.respond(outcome, payload)
                  : event.respond(ToolConfirmationOutcome.Cancel),
            ),
            teamSessionId,
          },
        ]);
      };
      const onResolved = ({
        teammateName,
        callId,
      }: TeammateApprovalResolvedEvent) =>
        settleAgentCall(keyOf(ownerOf(teammateName), { callId }));
      const emitter = team.getEventEmitter();
      emitter.on(TeamEventType.TEAMMATE_APPROVAL_REQUEST, onRequest);
      emitter.on(TeamEventType.TEAMMATE_APPROVAL_RESOLVED, onResolved);
      stopTeamApprovals = () => {
        emitter.off(TeamEventType.TEAMMATE_APPROVAL_REQUEST, onRequest);
        emitter.off(TeamEventType.TEAMMATE_APPROVAL_RESOLVED, onResolved);
      };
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

  const sessionIsCurrent = config.getSessionId() === sessionId;
  // A failed session switch can still return to the current transcript.
  useEffect(() => {
    if (!sessionIsCurrent || config.getSessionId() !== sessionId) return;
    const stale = calls.filter(
      ({ teamSessionId }) => teamSessionId && teamSessionId !== sessionId,
    );
    if (!stale.length) return;
    setCalls((prev) => prev.filter((call) => !stale.includes(call)));
    for (const call of stale) {
      void call.confirmationDetails.onConfirm(ToolConfirmationOutcome.Cancel);
    }
  }, [calls, config, sessionId, sessionIsCurrent]);

  const currentCalls = calls.filter(
    ({ teamSessionId }) =>
      teamSessionId === undefined ||
      (sessionIsCurrent && teamSessionId === sessionId),
  );
  const requestedBy = currentCalls[0]?.requestedBy;
  const waiting = requestedBy !== undefined && !foregroundShellFocused;
  const requestedByRef = useRef(requestedBy);
  requestedByRef.current = requestedBy;
  useEffect(() => {
    if (!waiting) {
      setReadySessionId(undefined);
      return undefined;
    }
    let notified = false;
    const show = () => {
      const input = composer.current;
      if (!input) return;
      const text = input.getText();
      const ready = text === '' && !input.isInputBusy?.();
      setReadySessionId(ready ? sessionId : undefined);
      if (text && !notified) {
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
  }, [waiting, composer, notify, sessionId]);

  const ready = waiting && readySessionId === sessionId;
  const input = ready ? composer.current : null;
  // A recording or cancellation can start between the poll and this render.
  const inputReady =
    !input || (input.getText() === '' && !input.isInputBusy?.());
  useLayoutEffect(() => {
    if (ready && !inputReady) setReadySessionId(undefined);
  }, [inputReady, ready]);
  return {
    agentCalls: ready && inputReady ? currentCalls : NO_CALLS,
    settleAgentCall,
  };
}
