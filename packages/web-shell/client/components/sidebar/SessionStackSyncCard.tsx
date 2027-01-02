/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isDaemonTurnError } from '@qwen-code/sdk/daemon';
import { isDefinitelyRejectedPromptAdmission } from '../../utils/promptAdmission';
import {
  getPendingPromptEvents,
  subscribePendingPromptEvents,
} from '../../daemon/pendingPromptVersion';
import { useOptionalDaemonPromptSettled } from '../../daemon/session/DaemonSessionProvider';
import { useHostSessionPrRefreshFactory } from './session-pr-refresh';
import { prRepoKey } from './session-stack';
import type { QueuedPrompt } from '../QueuedPromptDisplay';
import { GitCompareArrowsIcon } from 'lucide-react';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  useSessionCatalogController,
  useSessionCatalogQuery,
} from '../../session-catalog/session-catalog-hooks';
import type { SessionCatalogQuery } from '../../session-catalog/session-catalog-store';
import { SESSION_LIST_PAGE_SIZE } from '../../constants/sessions';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context';
import { extractErrorDetail } from '../../utils/errorDetail';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import {
  buildStackRetargetInstruction,
  buildStackRetargetInstructionHeader,
  buildStackSyncFollowUpPrompt,
  collectStackDownstream,
  pendingRetarget,
  type StackBlockedReason,
  type StackDownstream,
} from './session-stack-lifecycle';
import {
  StackSyncDeliveryUncertainError,
  isStackSyncDeliveryUncertainError,
  type StackSyncFollowUpHandler,
  type StackSyncSubmitOutcome,
} from './session-pr-stack-context';
import styles from './SessionStackSyncCard.module.css';

const STACK_POLL_INTERVAL_MS = 30_000;
const latestDecisionSendTokens = new Map<string, symbol>();
const retiredPromptIdsByDecision = new Map<string, Set<string>>();
const latestPromptIdByDecision = new Map<string, string>();

/** @internal */
export function resetRetargetDeliveryStateForTests(): void {
  latestDecisionSendTokens.clear();
  retiredPromptIdsByDecision.clear();
  latestPromptIdByDecision.clear();
}

const STATE_LABEL_KEY: Record<string, string> = {
  'upstream-merged-retarget': 'sidebar.stackSync.retarget',
  'upstream-updated-stale': 'sidebar.stackSync.stale',
  'upstream-blocked': 'sidebar.stackSync.blocked',
};

const STATE_TONE_CLASS: Record<string, string> = {
  'upstream-merged-retarget': styles.toneWarning,
  'upstream-updated-stale': styles.toneWarning,
  'upstream-blocked': styles.toneDanger,
};

const BLOCKED_REASON_KEY: Record<StackBlockedReason, string> = {
  'checks-failing': 'sidebar.sessionPrCiFailed',
  'changes-requested': 'sidebar.sessionPrChangesRequested',
  conflicting: 'sidebar.sessionPrConflict',
  'turn-error': 'sidebar.subSessionStatusError',
  'awaiting-permission': 'sessionsOverview.status.needsApproval',
  'awaiting-user': 'sessionsOverview.status.askUserQuestion',
};

export interface SessionStackSyncCardProps {
  /** The upstream anchor: the session whose header renders the card. */
  session: DaemonSessionSummary;
  compact?: boolean;
  onSendSyncFollowUp: StackSyncFollowUpHandler;
}

/**
 * Reports a downstream session whose stack base moved, and lets a person send
 * it a sync follow-up. Nothing renders without a deterministic signal, and the
 * send only happens after an explicit confirmation.
 */
export const SessionStackSyncCard = memo(function SessionStackSyncCard(
  props: SessionStackSyncCardProps,
) {
  const workspace = useOptionalWorkspaceRuntime();
  if (!workspace) return null;
  return <StackSyncCard {...props} client={workspace.client} />;
});

/**
 * Wraps the app's `/send` command runner into a rejecting promise when the
 * send is refused (toast-only in `runSendCommand`), so the card never claims
 * success for a follow-up that did not leave.
 */
export function useStackSyncFollowUp(
  runSendCommand: (command: {
    ok: true;
    sessionId: string;
    message: string;
    workspace?: string;
  }) => Promise<boolean | 'uncertain'>,
  t: (key: string) => string,
  getCurrentSession?: () => {
    sessionId?: string;
    workspaceCwd?: string;
  },
  submitCurrentSession?: (
    prompt: string,
  ) => StackSyncSubmitOutcome | Promise<StackSyncSubmitOutcome>,
): StackSyncFollowUpHandler {
  return useCallback(
    async (
      targetSessionId: string,
      prompt: string,
      targetWorkspaceCwd?: string,
    ) => {
      const current = getCurrentSession?.();
      const normalizeCwd = (value: string) =>
        value.length > 1 ? value.replace(/\/+$/, '') : value;
      const sameWorkspace =
        targetWorkspaceCwd === undefined ||
        (current?.workspaceCwd !== undefined &&
          normalizeCwd(targetWorkspaceCwd) ===
            normalizeCwd(current.workspaceCwd));
      if (
        submitCurrentSession &&
        current?.sessionId === targetSessionId &&
        sameWorkspace
      ) {
        const outcome = await submitCurrentSession(prompt);
        if (outcome === 'uncertain') {
          throw new StackSyncDeliveryUncertainError(
            t('sidebar.stackSync.deliveryUncertain'),
          );
        }
        if (outcome !== 'accepted') {
          throw new Error(t('sidebar.stackSync.refused'));
        }
        return;
      }
      const sent = await runSendCommand({
        ok: true,
        sessionId: targetSessionId,
        message: prompt,
        ...(targetWorkspaceCwd ? { workspace: targetWorkspaceCwd } : {}),
      });
      if (sent === 'uncertain') {
        throw new StackSyncDeliveryUncertainError(
          t('sidebar.stackSync.deliveryUncertain'),
        );
      }
      if (!sent) throw new Error(t('sidebar.stackSync.refused'));
    },
    [getCurrentSession, runSendCommand, submitCurrentSession, t],
  );
}

export function guardStackSyncFollowUp(
  send: StackSyncFollowUpHandler | undefined,
  canSend: () => boolean,
  t: (key: string) => string,
): StackSyncFollowUpHandler | undefined {
  if (!send) return undefined;
  return async (...args) => {
    if (!canSend()) throw new Error(t('sidebar.stackSync.refused'));
    return send(...args);
  };
}

function useStackSessions(client: DaemonClient, session: DaemonSessionSummary) {
  // A deliberate flat read of the workspace's active page. It coalesces with the
  // sidebar's page only while the sidebar uses the same flat shape; enabling
  // organization or a source filter changes that key, and the card then owns its
  // own entry and its own request. The daemon clamps `pageSize` to
  // `MAX_SESSION_PAGE_SIZE`, so `+N` counts the downstreams on that page — the
  // same bound the session list shows, not a workspace-wide total.
  const query = useMemo<SessionCatalogQuery>(
    () => ({
      routeKind: 'qualified',
      workspaceCwd: session.workspaceCwd,
      options: {
        pageSize: SESSION_LIST_PAGE_SIZE,
        archiveState: 'active',
      },
    }),
    [session.workspaceCwd],
  );
  const { sessions } = useSessionCatalogQuery(client, query, {
    autoLoad: true,
    pollIntervalMs: STACK_POLL_INTERVAL_MS,
  });
  return sessions;
}

type Admission = { promptId: string; completion: Promise<unknown> };
type DispatchResult = void | 'queued' | 'uncertain' | Admission;

type StackConnection = Pick<
  DaemonConnectionState,
  | 'sessionId'
  | 'workspaceCwd'
  | 'status'
  | 'runtimeStopped'
  | 'loadingTranscript'
>;

export function canDispatchStackSync(
  current: StackConnection,
  owner: Pick<StackConnection, 'sessionId' | 'workspaceCwd'>,
) {
  return (
    !!owner.sessionId &&
    current.sessionId === owner.sessionId &&
    current.workspaceCwd === owner.workspaceCwd &&
    current.status === 'connected' &&
    !current.runtimeStopped &&
    !current.loadingTranscript
  );
}

export async function dispatchRetarget(options: {
  t: (key: string) => string;
  id: string;
  workspaceCwd: string | undefined;
  current: StackConnection;
  blocked: boolean;
  busy: boolean;
  queueBlocked: boolean;
  enqueue: () => boolean | void;
  send: (
    admitted: (admission?: { promptId: string }) => void,
  ) => Promise<unknown>;
}): Promise<DispatchResult> {
  const { current, t } = options;
  const refused = t('sidebar.stackSync.refused');
  if (
    !canDispatchStackSync(current, {
      sessionId: options.id,
      workspaceCwd: options.workspaceCwd,
    }) ||
    options.blocked
  ) {
    throw new Error(refused);
  }
  if (options.busy) {
    if (options.queueBlocked) {
      throw new Error(t('sidebar.stackSync.queueBlocked'));
    }
    if (options.enqueue() === false) throw new Error(refused);
    return 'queued';
  }
  // sendPrompt settles at turn end; acknowledge admission instead.
  return new Promise<DispatchResult>((resolve, reject) => {
    const completion = options.send((admission) => {
      const promptId = admission?.promptId;
      queueMicrotask(() =>
        resolve(promptId ? { promptId, completion } : undefined),
      );
    });
    void completion.then(
      () => reject(new Error(refused)),
      (error: unknown) => {
        if (isDefinitelyRejectedPromptAdmission(error)) reject(error);
        else resolve('uncertain');
      },
    );
  });
}

type Retarget = NonNullable<ReturnType<typeof pendingRetarget>>;
type QueueItem = Pick<
  QueuedPrompt,
  'text' | 'serverPromptId' | 'serverState' | 'id' | 'sessionId'
>;
interface RetargetDispatch {
  queuedPrompts?: readonly QueueItem[];
  clientId?: string;
  connectionCapabilities?: DaemonConnectionState['capabilities'];
  connectionWorkspaceCwd?: string;
  workspaces?: readonly DaemonWorkspaceCapability[];
  lockedWorkspaceCwd?: string;
  sentKeys?: ReadonlySet<string>;
  onSentChange?: (key: string, sent: boolean) => void;
  onSendSyncFollowUp: (
    id: string,
    prompt: string,
    onAdmitted?: () => void,
    onRemoved?: () => void,
  ) => Promise<DispatchResult>;
}

type Request = {
  attempt: number;
  decision: Retarget;
  phase:
    | 'sending'
    | 'queued'
    | 'running'
    | 'pending'
    | 'failed'
    | 'confirmed'
    | 'uncertain';
  promptId?: string;
  clientId?: string;
  instruction: string;
  queueId?: number;
  accepted?: boolean;
  seenQueue?: boolean;
  ambiguousQueue?: boolean;
  settled?: boolean;
  remoteBaseConfirmed?: boolean;
};

function recordDelivery(
  current: Request | undefined,
  promptId: string,
  text: string | undefined,
  originatorClientId: string | undefined,
): Request | undefined {
  if (
    !current ||
    current.phase === 'confirmed' ||
    current.phase === 'failed' ||
    current.phase === 'running' ||
    (current.phase === 'pending' && current.settled === true)
  ) {
    return current;
  }
  // Promotion preserves the client-generated message ID.
  if (current.promptId !== undefined) {
    if (current.promptId !== promptId) return current;
  } else if (
    current.ambiguousQueue ||
    current.instruction !== text ||
    (originatorClientId !== undefined &&
      originatorClientId !== current.clientId)
  ) {
    return current;
  }
  return { ...current, promptId, accepted: true, phase: 'running' };
}

function settleRequest(
  current: Request | undefined,
  attempt: number | undefined,
  promptId: string,
  outcome: 'completed' | 'cancelled' | 'failed',
): Request | undefined {
  if (
    !current ||
    (attempt !== undefined && current.attempt !== attempt) ||
    current.promptId !== promptId
  ) {
    return current;
  }
  const failed = outcome !== 'completed';
  if (current.phase === 'confirmed') {
    return failed
      ? { ...current, accepted: true, settled: true, phase: 'failed' }
      : { ...current, settled: true };
  }
  if (
    current.phase !== 'running' &&
    current.phase !== 'queued' &&
    current.phase !== 'pending'
  ) {
    return current;
  }
  return {
    ...current,
    accepted: true,
    settled: true,
    phase: failed
      ? 'failed'
      : current.remoteBaseConfirmed
        ? 'confirmed'
        : 'pending',
  };
}

export function SessionRetargetBar(
  props: RetargetDispatch & {
    client: DaemonClient;
    session: DaemonSessionSummary;
  },
) {
  return (
    <RetargetBar
      key={JSON.stringify([
        props.session.workspaceCwd,
        props.session.sessionId,
      ])}
      {...props}
    />
  );
}

function RetargetBar({
  client,
  clientId,
  session,
  queuedPrompts,
  connectionCapabilities,
  connectionWorkspaceCwd,
  workspaces,
  lockedWorkspaceCwd,
  sentKeys,
  onSentChange,
  onSendSyncFollowUp,
}: RetargetDispatch & {
  client: DaemonClient;
  session: DaemonSessionSummary;
  sentKeys?: ReadonlySet<string>;
  onSentChange?: (key: string, sent: boolean) => void;
}) {
  const sessions = useStackSessions(client, session);
  const { t } = useI18n();
  const [localSentKeys, setLocalSentKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const pending = useMemo(
    () => pendingRetarget(sessions, session),
    [sessions, session],
  );
  const [request, setRequest] = useState<Request>();
  const [verification, setVerification] = useState<
    'checking' | 'unconfirmed'
  >();
  const attemptRef = useRef(0);
  const requestRef = useRef<Request | undefined>(undefined);
  const retiredPromptIdsRef = useRef<Set<string>>(new Set());
  const lastPromptIdRef = useRef<string | undefined>(undefined);
  const matchedPromptIdRef = useRef<string | undefined>(undefined);
  const checkRef = useRef(0);
  const checkInFlightRef = useRef(false);
  const barRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef(false);
  const captureFocus = useCallback(() => {
    const active = document.activeElement;
    restoreFocusRef.current =
      barRef.current?.contains(active) === true ||
      (active instanceof Element &&
        active.closest('[data-testid="session-stack-sync-panel"]') !== null);
  }, []);
  const checking = verification === 'checking';
  requestRef.current = request;
  const phase = request?.phase;
  const decision = request?.decision ?? pending;
  const decisionKey = decision
    ? JSON.stringify([
        session.workspaceCwd,
        session.sessionId,
        decision.repo,
        decision.upstreamPr.number,
        decision.targetPr.number,
        decision.from,
        decision.to,
      ])
    : undefined;
  if (decisionKey) {
    let retired = retiredPromptIdsByDecision.get(decisionKey);
    if (!retired) {
      retired = new Set();
      retiredPromptIdsByDecision.set(decisionKey, retired);
    }
    retiredPromptIdsRef.current = retired;
    const storedPromptId = latestPromptIdByDecision.get(decisionKey);
    if (storedPromptId) lastPromptIdRef.current = storedPromptId;
    if (request?.promptId) {
      lastPromptIdRef.current = request.promptId;
      latestPromptIdByDecision.set(decisionKey, request.promptId);
    }
  }
  const decisionSent =
    decisionKey !== undefined &&
    (sentKeys !== undefined
      ? sentKeys.has(decisionKey)
      : localSentKeys.has(decisionKey));
  const sentKeysRef = useRef(sentKeys);
  sentKeysRef.current = sentKeys;
  const onSentChangeRef = useRef(onSentChange);
  onSentChangeRef.current = onSentChange;
  const decisionKeyRef = useRef<string | undefined>(decisionKey);
  decisionKeyRef.current = decisionKey;
  const updateDecisionSent = useCallback(
    (sent: boolean, key = decisionKeyRef.current) => {
      if (!key) return;
      if (sentKeysRef.current !== undefined) {
        onSentChangeRef.current?.(key, sent);
        return;
      }
      setLocalSentKeys((previous) => {
        if (previous.has(key) === sent) return previous;
        const next = new Set(previous);
        if (sent) next.add(key);
        else next.delete(key);
        return next;
      });
    },
    [],
  );
  const workspace = useOptionalWorkspaceRuntime();
  const { refreshWorkspace } = useSessionCatalogController(client);
  const capabilities = workspace?.capabilities;
  const getRefresh = useHostSessionPrRefreshFactory({
    client,
    refreshWorkspace,
    workspaceCapabilities: capabilities,
    connectionCapabilities,
    connectionWorkspaceCwd,
    workspaces: workspaces ?? capabilities?.workspaces,
    lockedWorkspaceCwd,
    features: connectionCapabilities?.features ?? capabilities?.features,
  });
  const refresh = getRefresh(session);
  const matches = request?.instruction
    ? queuedPrompts?.filter(
        (item) =>
          item.text === request.instruction &&
          (!item.sessionId || item.sessionId === session.sessionId) &&
          (request.queueId === undefined || item.id === request.queueId),
      )
    : undefined;
  const matchedQueue = matches?.length === 1 ? matches[0] : undefined;
  const promptId =
    request?.promptId ??
    (request?.phase === 'queued' && !request.ambiguousQueue
      ? matchedQueue?.serverPromptId
      : undefined);
  matchedPromptIdRef.current = promptId;
  const requestAttempt = request?.attempt;
  useOptionalDaemonPromptSettled((event) => {
    if (
      !promptId ||
      !requestAttempt ||
      retiredPromptIdsRef.current.has(event.promptId) ||
      event.sessionId !== session.sessionId ||
      event.promptId !== promptId
    )
      return;
    setRequest((current) => {
      if (!current || current.attempt !== requestAttempt) return current;
      const active =
        current.promptId === undefined &&
        matchedPromptIdRef.current === promptId
          ? { ...current, promptId, accepted: true }
          : current;
      return settleRequest(active, requestAttempt, promptId, event.outcome);
    });
  });
  useEffect(() => {
    if (request?.phase !== 'queued') return;
    const attempt = request.attempt;
    if (matchedQueue) {
      const nextPromptId = matchedQueue.serverPromptId;
      if (nextPromptId) retiredPromptIdsRef.current.delete(nextPromptId);
      const running = !!nextPromptId && matchedQueue.serverState === 'running';
      setRequest((current) => {
        if (current?.attempt !== attempt || current.phase !== 'queued') {
          return current;
        }
        if (
          !current.ambiguousQueue &&
          current.queueId === matchedQueue.id &&
          current.promptId === nextPromptId &&
          !running
        ) {
          return current;
        }
        return {
          ...current,
          seenQueue: true,
          ambiguousQueue: false,
          queueId: matchedQueue.id,
          promptId: nextPromptId,
          phase: running ? 'running' : 'queued',
        };
      });
    } else if ((matches?.length ?? 0) > 1) {
      setRequest((current) =>
        current?.attempt === attempt && current.phase === 'queued'
          ? {
              ...current,
              seenQueue: true,
              ambiguousQueue: true,
            }
          : current,
      );
    } else {
      setRequest((current) => {
        if (current?.attempt !== attempt || current.phase !== 'queued') {
          return current;
        }
        if (current.accepted) return { ...current, phase: 'pending' };
        if (current.queueId !== undefined || current.seenQueue) {
          return { ...current, phase: 'uncertain' };
        }
        return current;
      });
    }
  }, [
    request?.phase,
    request?.attempt,
    request?.accepted,
    matchedQueue,
    matches?.length,
  ]);

  useEffect(() => {
    const seen = new WeakSet<object>();
    for (const event of getPendingPromptEvents()) seen.add(event);
    const handle = () => {
      for (const event of getPendingPromptEvents()) {
        if (seen.has(event)) continue;
        seen.add(event);
        if (event.data.sessionId !== session.sessionId) continue;
        const eventPromptId = event.data.promptId;
        if (!eventPromptId) continue;
        if (event.type === 'pending_prompt_started') {
          if (
            retiredPromptIdsRef.current.has(eventPromptId) &&
            requestRef.current?.promptId !== eventPromptId
          )
            continue;
          setRequest((current) =>
            recordDelivery(
              current,
              eventPromptId,
              event.data.text,
              event.originatorClientId,
            ),
          );
        } else if (retiredPromptIdsRef.current.has(eventPromptId)) {
          continue;
        } else if (
          event.type === 'pending_prompt_completed' &&
          event.data.state === 'removed'
        ) {
          setRequest((current) => {
            if (!current) return current;
            const active =
              current.promptId === undefined &&
              current.phase === 'queued' &&
              !current.ambiguousQueue &&
              matchedPromptIdRef.current === eventPromptId
                ? { ...current, promptId: eventPromptId, accepted: true }
                : current;
            if (
              active.promptId !== eventPromptId ||
              active.phase === 'confirmed'
            ) {
              return active;
            }
            if (
              active.phase === 'sending' ||
              active.phase === 'queued' ||
              active.phase === 'running' ||
              active.phase === 'pending' ||
              active.phase === 'uncertain'
            ) {
              return { ...active, settled: true, phase: 'failed' };
            }
            return active;
          });
        } else if (
          event.type === 'turn_complete' ||
          event.type === 'turn_error'
        ) {
          const stopReason =
            event.type === 'turn_complete' ? event.data.stopReason : undefined;
          const outcome =
            event.type === 'turn_error' ||
            stopReason === 'cancelled' ||
            stopReason === 'error'
              ? 'failed'
              : 'completed';
          setRequest((current) => {
            if (!current) return current;
            const active =
              current.promptId === undefined &&
              current.phase === 'queued' &&
              !current.ambiguousQueue &&
              matchedPromptIdRef.current === eventPromptId
                ? { ...current, promptId: eventPromptId, accepted: true }
                : current;
            return settleRequest(
              active,
              active.attempt,
              eventPromptId,
              outcome,
            );
          });
        }
      }
    };
    const unsubscribe = subscribePendingPromptEvents(handle);
    handle();
    return unsubscribe;
  }, [session.sessionId]);
  useEffect(() => {
    if (
      !restoreFocusRef.current ||
      phase === 'sending' ||
      (checking && phase !== undefined)
    )
      return;
    restoreFocusRef.current = false;
    if (document.activeElement !== document.body) return;
    const root = barRef.current;
    if (!root) return;
    let target: HTMLElement | null | undefined;
    if (phase) {
      target =
        root.querySelector<HTMLElement>('[data-retarget-primary]') ??
        root.querySelector<HTMLElement>('[role="status"]');
    } else {
      const panel = document.querySelector<HTMLElement>(
        '[data-testid="session-stack-sync-panel"]',
      );
      target =
        panel?.querySelector<HTMLElement>(
          '[data-testid="session-stack-sync-confirm"]:not([disabled])',
        ) ??
        panel?.querySelector<HTMLElement>('button:not([disabled])') ??
        root.querySelector<HTMLElement>(
          '[data-testid="session-retarget-trigger"]',
        );
    }
    target?.focus();
  }, [phase, checking]);
  useEffect(() => {
    if (phase !== 'confirmed') return;
    const root = barRef.current;
    if (!root) return;
    const active = document.activeElement;
    if (!(active instanceof Element) || !root.contains(active)) return;
    const primary = root.querySelector<HTMLElement>('[data-retarget-primary]');
    if (primary && active !== primary) primary.focus();
  }, [phase]);
  useEffect(() => {
    if (phase === 'failed' || phase === 'uncertain') updateDecisionSent(false);
    else if (phase && phase !== 'sending') updateDecisionSent(true);
  }, [phase, decisionKey, updateDecisionSent]);

  if (!decision) return null;
  const { upstreamPr, targetPr, from, to, lifecycle, repo } = decision;
  const sameAction =
    pending?.repo === repo &&
    pending.targetPr.number === targetPr.number &&
    pending.upstreamPr.number === upstreamPr.number &&
    pending.from === from &&
    pending.to === to;
  const send = async (id: string, instruction: string) => {
    captureFocus();
    checkRef.current += 1;
    checkInFlightRef.current = false;
    const attempt = ++attemptRef.current;
    const sendToken = Symbol('retarget-send');
    if (decisionKey) latestDecisionSendTokens.set(decisionKey, sendToken);
    const ownsReceipt = () =>
      !decisionKey || latestDecisionSendTokens.get(decisionKey) === sendToken;
    if (lastPromptIdRef.current) {
      retiredPromptIdsRef.current.add(lastPromptIdRef.current);
    }
    const admitted = () =>
      setRequest((current) =>
        current?.attempt === attempt &&
        (current.phase === 'sending' || current.phase === 'queued')
          ? { ...current, accepted: true }
          : current,
      );
    const onRemoved = () => {
      if (attemptRef.current !== attempt) return;
      const active = requestRef.current;
      if (active?.attempt === attempt && active.phase === 'confirmed') {
        return;
      }
      if (ownsReceipt()) updateDecisionSent(false, decisionKey);
      setRequest((current) =>
        current?.attempt === attempt && current.phase !== 'confirmed'
          ? { ...current, phase: 'failed' }
          : current,
      );
    };
    setVerification(undefined);
    setRequest({
      attempt,
      decision,
      clientId,
      instruction,
      phase: 'sending',
    });
    updateDecisionSent(true, decisionKey);
    try {
      const result = await onSendSyncFollowUp(
        id,
        instruction,
        admitted,
        onRemoved,
      );
      if (result === 'queued') {
        setRequest((current) =>
          current?.attempt === attempt && current.phase === 'sending'
            ? { ...current, phase: 'queued', instruction }
            : current,
        );
      } else if (result && result !== 'uncertain') {
        setRequest((current) => {
          if (!current || current.attempt !== attempt) return current;
          if (current.phase === 'running') {
            return current.promptId
              ? current
              : { ...current, promptId: result.promptId };
          }
          return current.phase === 'sending' || current.phase === 'queued'
            ? {
                ...current,
                phase: 'running',
                promptId: current.promptId ?? result.promptId,
              }
            : current;
        });
        const settle = (failed: boolean) => {
          if (
            failed &&
            ownsReceipt() &&
            requestRef.current?.attempt === attempt
          ) {
            updateDecisionSent(false, decisionKey);
          }
          setRequest((current) =>
            settleRequest(
              current,
              attempt,
              result.promptId,
              failed ? 'failed' : 'completed',
            ),
          );
        };
        void result.completion.then(
          (value) =>
            settle(
              !!value &&
                typeof value === 'object' &&
                'stopReason' in value &&
                (value.stopReason === 'cancelled' ||
                  value.stopReason === 'error'),
            ),
          (error) => settle(isDaemonTurnError(error)),
        );
      } else {
        if (result === 'uncertain') {
          const active = requestRef.current;
          if (
            ownsReceipt() &&
            (!active ||
              (active.attempt === attempt && active.phase === 'sending'))
          ) {
            updateDecisionSent(false, decisionKey);
          }
        }
        setRequest((current) =>
          current?.attempt === attempt && current.phase === 'sending'
            ? {
                ...current,
                phase: result === 'uncertain' ? 'uncertain' : 'pending',
              }
            : current,
        );
      }
      return result;
    } catch (error) {
      const active = requestRef.current;
      if (
        ownsReceipt() &&
        (!active || (active.attempt === attempt && active.phase === 'sending'))
      ) {
        updateDecisionSent(false, decisionKey);
      }
      setRequest((current) =>
        current?.attempt === attempt && current.phase === 'sending'
          ? undefined
          : current,
      );
      throw error;
    }
  };
  const check = async () => {
    if (!refresh || checkInFlightRef.current || !request) return;
    captureFocus();
    checkInFlightRef.current = true;
    const checkId = ++checkRef.current;
    const attempt = request.attempt;
    const checkDecision = request.decision;
    setVerification('checking');
    // A turn can settle before the new refresh returns.
    setRequest((current) =>
      current?.attempt === attempt && current.remoteBaseConfirmed
        ? {
            ...current,
            remoteBaseConfirmed: false,
            phase: current.phase === 'confirmed' ? 'pending' : current.phase,
          }
        : current,
    );
    try {
      const pr = await refresh(checkDecision.targetPr).catch(() => undefined);
      if (checkRef.current !== checkId) return;
      if (
        pr?.number === checkDecision.targetPr.number &&
        prRepoKey(pr) === checkDecision.repo &&
        pr.baseRefName === checkDecision.to
      ) {
        setRequest((current) => {
          if (!current || current.attempt !== attempt) return current;
          const next = { ...current, remoteBaseConfirmed: true };
          return current.phase === 'pending'
            ? { ...next, phase: 'confirmed' }
            : next;
        });
        setVerification(undefined);
      } else {
        setVerification('unconfirmed');
      }
    } finally {
      if (checkRef.current === checkId) checkInFlightRef.current = false;
    }
  };
  const labels = {
    queued: 'queue.midTurnQueued',
    running:
      session.isWaitingForPermission || session.isWaitingForUserQuestion
        ? 'sidebar.stackSync.waiting'
        : 'sidebar.stackSync.running',
    pending: 'sidebar.stackSync.sent',
    failed: 'sidebar.stackSync.stopped',
    uncertain: 'sidebar.stackSync.uncertain',
    confirmed: 'sidebar.stackSync.confirmed',
  };
  const closeRequest = () => {
    captureFocus();
    checkRef.current += 1;
    checkInFlightRef.current = false;
    setVerification(undefined);
    updateDecisionSent(false);
    setRequest(undefined);
  };
  return (
    <div
      ref={barRef}
      data-testid="session-retarget-bar"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-muted/50 px-3 py-1 text-xs text-foreground"
    >
      <span>
        {t('sidebar.stackSync.retarget')} <bdi>#{upstreamPr.number}</bdi>
      </span>
      <bdi
        dir="ltr"
        className="min-w-0 truncate font-mono text-muted-foreground"
        title={phase ? `${from} → ${to}` : from}
      >
        #{targetPr.number} {phase ? `→ ${to}` : `· ${from}`}
      </bdi>
      {phase && phase !== 'sending' ? (
        <>
          <span role="status" tabIndex={-1}>
            {phase === 'uncertain' && request?.remoteBaseConfirmed
              ? `${t('sidebar.stackSync.confirmed')} · ${t('sidebar.stackSync.deliveryUnconfirmed')}`
              : t(labels[phase])}
            {checking
              ? ` · ${t('common.loading')}`
              : (phase === 'pending' ||
                  (verification === 'unconfirmed' && phase !== 'uncertain')) &&
                ` · ${t('sidebar.stackSync.pending')}`}
          </span>
          {refresh && phase !== 'queued' && (
            <Button
              key="check"
              data-retarget-primary={phase === 'confirmed' ? undefined : true}
              size="sm"
              variant="outline"
              disabled={checking}
              onClick={() => void check()}
            >
              {t('sidebar.stackSync.check')}
            </Button>
          )}
          {phase === 'failed' && sameAction && (
            <Button
              key="retry"
              data-retarget-primary
              size="sm"
              disabled={checking}
              onClick={closeRequest}
            >
              {t('sidebar.stackSync.retry')}
            </Button>
          )}
          <Button
            key="close"
            data-retarget-primary
            size="sm"
            variant="outline"
            onClick={closeRequest}
          >
            {t('sidebar.stackSync.close')}
          </Button>
        </>
      ) : (
        <StackSyncPanel
          key={JSON.stringify([
            session.workspaceCwd,
            session.sessionId,
            repo,
            upstreamPr.number,
            targetPr.number,
            from,
            to,
          ])}
          downstream={{ target: session, lifecycle }}
          retarget={decision}
          queuedPrompts={queuedPrompts}
          retargetSent={phase === 'sending' ? false : decisionSent}
          onRetargetSentChange={updateDecisionSent}
          extraCount={0}
          onSendSyncFollowUp={send}
        />
      )}
    </div>
  );
}

function StackSyncCard({
  session,
  compact,
  onSendSyncFollowUp,
  client,
}: SessionStackSyncCardProps & { client: DaemonClient }) {
  const sessions = useStackSessions(client, session);
  const items = useMemo(
    () =>
      collectStackDownstream(sessions, session).flatMap((item) => {
        const retarget =
          item.lifecycle.state === 'upstream-merged-retarget'
            ? pendingRetarget(sessions, item.target)
            : undefined;
        if (
          item.lifecycle.state === 'upstream-merged-retarget' &&
          item.lifecycle.targetPr &&
          !retarget
        )
          return [];
        const key = JSON.stringify([
          item.target.sessionId,
          item.lifecycle.state,
          retarget
            ? [
                retarget.repo,
                retarget.upstreamPr.number,
                retarget.targetPr.number,
                retarget.from,
                retarget.to,
              ]
            : item.lifecycle.upstreamHeadSha,
        ]);
        return [{ ...item, retarget, key }];
      }),
    [sessions, session],
  );
  // A confirmed sync rebases the checkout but does not rewrite the recorded
  // creation base, so the same downstream keeps its verdict and stays first in
  // the queue. Advancing past the decisions already sent is what makes the
  // other members reachable; the stale verdict itself is left untouched.
  const [sentKeys, setSentKeys] = useState<readonly string[]>([]);
  const pending = items.filter((item) => !sentKeys.includes(item.key));
  // Once every member is sent, stay on the last one sent: its panel key is
  // unchanged, so the result survives and the confirm button stays gone.
  // Falling back to the first item would remount a fresh panel for a target
  // already synced and offer to dispatch the same instruction again.
  const lastSentKey = sentKeys[sentKeys.length - 1];
  const primary = pending[0] ?? items.find((item) => item.key === lastSentKey);
  if (!primary) return null;
  // A new target, verdict, or upstream head is a new decision. Remounting
  // drops the previous confirmation and result instead of letting a stale
  // "sent" hide the confirm button, or an in-flight send report onto a
  // different session.
  return (
    <StackSyncPanel
      key={primary.key}
      downstream={primary}
      retarget={primary.retarget}
      extraCount={pending.filter((item) => item !== primary).length}
      compact={compact}
      onSendSyncFollowUp={(id, prompt) =>
        onSendSyncFollowUp(id, prompt, primary.target.workspaceCwd)
      }
      onSent={() =>
        setSentKeys((prev) =>
          prev.includes(primary.key) ? prev : [...prev, primary.key],
        )
      }
    />
  );
}

function StackSyncPanel({
  downstream,
  extraCount,
  compact,
  onSendSyncFollowUp,
  onSent,
  retarget,
  queuedPrompts,
  retargetSent,
  onRetargetSentChange,
}: RetargetDispatch & {
  retarget?: ReturnType<typeof pendingRetarget>;
  downstream: StackDownstream;
  extraCount: number;
  compact?: boolean;
  onSent?: () => void;
  retargetSent?: boolean;
  onRetargetSentChange?: (sent: boolean) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [localSent, setLocalSent] = useState(false);
  const sent =
    retarget && retargetSent !== undefined ? retargetSent : localSent;
  const setSent = (value: boolean) => {
    setLocalSent(value);
    if (retarget) onRetargetSentChange?.(value);
  };
  const [deliveryUnknown, setDeliveryUnknown] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const sendingRef = useRef(false);
  const { lifecycle, target } = downstream;
  const prompt = useMemo(
    () => buildStackSyncFollowUpPrompt(lifecycle, target),
    [lifecycle, target],
  );
  const stateLabel = t(STATE_LABEL_KEY[lifecycle.state]);
  const dependencyOnly = lifecycle.dependencyOnly === true;
  const targetName = target.displayName?.trim() || target.sessionId.slice(0, 8);
  // The count belongs in the accessible name and the tooltip, not only in the
  // ellipsized text: a narrow header truncates the visible label first, and
  // `compact` renders no text at all.
  const countSuffix = extraCount > 0 ? ` +${extraCount}` : '';
  const panelHeading = retarget
    ? t('sidebar.stackSync.retargetTo', { branch: retarget.to })
    : dependencyOnly
      ? stateLabel
      : t('sidebar.stackSync.action');
  const retargetHeader = retarget
    ? buildStackRetargetInstructionHeader(retarget)
    : undefined;
  const instruction =
    retarget && prompt
      ? buildStackRetargetInstruction(retarget, prompt)
      : prompt;
  const [queuedInstruction, setQueuedInstruction] = useState<string>();
  const queued = queuedPrompts?.some(
    (item) =>
      item.text === instruction ||
      item.text === queuedInstruction ||
      (retargetHeader !== undefined &&
        item.text.startsWith(`${retargetHeader}\n\n`)),
  );
  const receipt = queued
    ? t('queue.midTurnQueued')
    : sent
      ? t('sidebar.stackSync.sent')
      : undefined;
  const retargetLabel =
    retarget &&
    (receipt ?? t('sidebar.stackSync.retargetTo', { branch: retarget.to }));
  const triggerLabel =
    retargetLabel ??
    (dependencyOnly
      ? `${stateLabel}${countSuffix}`
      : `${t('sidebar.stackSync.action')} · ${stateLabel}${countSuffix}`);

  const confirm = async () => {
    if (sendingRef.current || !instruction || receipt || deliveryUnknown)
      return;
    sendingRef.current = true;
    setSending(true);
    setError(undefined);
    try {
      const result = retarget
        ? await onSendSyncFollowUp(
            target.sessionId,
            instruction,
            () => setSent(true),
            () => setSent(false),
          )
        : await onSendSyncFollowUp(target.sessionId, instruction);
      if (result === 'queued') {
        setQueuedInstruction(instruction);
        return;
      }
      if (result === 'uncertain') {
        setDeliveryUnknown(true);
        return;
      }
      if (retarget && retargetSent !== undefined) return;
      setSent(true);
      onSent?.();
    } catch (sendError) {
      if (isStackSyncDeliveryUncertainError(sendError)) {
        setDeliveryUnknown(true);
      } else {
        setError(extractErrorDetail(sendError));
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={[
            compact ? styles.compactTrigger : styles.trigger,
            STATE_TONE_CLASS[lifecycle.state],
          ]
            .filter(Boolean)
            .join(' ')}
          data-testid={
            retarget && !onSent
              ? 'session-retarget-trigger'
              : 'session-stack-sync-trigger'
          }
          data-stack-state={lifecycle.state}
          aria-label={triggerLabel}
          title={triggerLabel}
        >
          <GitCompareArrowsIcon aria-hidden="true" />
          {compact ? null : (
            <>
              <span className={styles.triggerLabel}>
                {retargetLabel ?? stateLabel}
              </span>
              {extraCount > 0 ? (
                <span className={styles.triggerCount}>+{extraCount}</span>
              ) : null}
            </>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={12}
        className={styles.panel}
        aria-label={panelHeading}
        data-testid="session-stack-sync-panel"
      >
        <div className={styles.heading}>{panelHeading}</div>
        {retarget && onSent && (
          <p className={styles.line}>
            {t('sidebar.stackSync.target', { name: targetName })}
          </p>
        )}
        <p
          className={
            retarget ? styles.line : [styles.line, styles.target].join(' ')
          }
          title={retarget ? undefined : targetName}
        >
          {retarget ? (
            <bdi dir="ltr">
              #{retarget.targetPr.number} · {retarget.from} → {retarget.to}
            </bdi>
          ) : (
            t('sidebar.stackSync.target', { name: targetName })
          )}
        </p>
        <p className={styles.line} data-testid="session-stack-sync-summary">
          {lifecycle.state === 'upstream-merged-retarget'
            ? t('sidebar.stackSync.summaryMerged', {
                number: lifecycle.upstreamPr?.number ?? 0,
              })
            : lifecycle.state === 'upstream-updated-stale'
              ? t('sidebar.stackSync.summaryStale', {
                  sha: lifecycle.upstreamHeadSha?.slice(0, 8) ?? '',
                })
              : dependencyOnly
                ? t('sidebar.stackSync.summaryDependencyBlocked')
                : t('sidebar.stackSync.summaryBlocked')}
        </p>
        {lifecycle.blockedReasons.length > 0 ? (
          <ul className={styles.reasons}>
            {lifecycle.blockedReasons.map((reason) => (
              <li key={reason}>{t(BLOCKED_REASON_KEY[reason])}</li>
            ))}
          </ul>
        ) : null}
        {receipt ? (
          <p className={styles.sent} role="status">
            {receipt}
          </p>
        ) : null}
        {deliveryUnknown ? (
          <p className={styles.error} role="alert">
            {t('sidebar.stackSync.deliveryUncertain')}
          </p>
        ) : error ? (
          <p className={styles.error} role="alert">
            {t('sidebar.stackSync.failed', { error })}
          </p>
        ) : null}
        <div className={styles.actions}>
          {prompt && !receipt && !deliveryUnknown ? (
            <Button
              size="sm"
              disabled={sending}
              data-testid="session-stack-sync-confirm"
              onClick={() => void confirm()}
            >
              {sending
                ? t('sidebar.stackSync.sending')
                : t('sidebar.stackSync.confirm')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            data-testid="session-stack-sync-cancel"
            onClick={() => {
              if (retarget && receipt) onRetargetSentChange?.(false);
              if (deliveryUnknown) setDeliveryUnknown(false);
              setOpen(false);
            }}
          >
            {receipt || deliveryUnknown || !prompt
              ? t('sidebar.stackSync.close')
              : t('sidebar.stackSync.cancel')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
