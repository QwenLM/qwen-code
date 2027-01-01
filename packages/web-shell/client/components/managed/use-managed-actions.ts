import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ManagedAgentOperationObserver,
  ManagedAgentPendingAction,
  ManagedAgentActionResponse,
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
} from './managed-agent-provider';
import { isNonRetryableClientError } from './managed-request-error';
import {
  currentResponseSequence,
  filterPendingResponses,
  responseEnded,
  sendManagedResponse,
  subscribeEndedResponses,
} from './managed-response-guard';
import type { ManagedQuestionDraft } from './managed-question-response';
import {
  canonicalQuestionAnswers,
  questionResponseKey,
} from './managed-question-response';

// Re-reads shortly after the earliest expiry so an unanswered approval leaves
// the page once the Harness has ended it.
const EXPIRY_GRACE_MS = 1_000;
// A failed read of the pending approvals is retried a few times, so one
// transient failure does not hide an approval until it expires.
const LOAD_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
// The contract's codes for an Action that already ended: it expired, was
// cancelled, was answered elsewhere, or its answered delivery outlived the
// Action (`action_response_decision_expired`). Retrying the answer cannot
// succeed. `action_response_delivery_failed` is deliberately absent: the
// service re-admits a retried click whose Action is still requested, so a
// retry after a delivery failure can succeed and the card must stay retryable.
const ENDED_ACTION_CODES: ReadonlySet<string> = new Set([
  'action_expired',
  'action_cancelled',
  'action_already_resolved',
  'action_response_decision_expired',
]);
// Terminal response failure codes on a still-requested Action that the service
// re-admits on retry: pruning the Action from `answered` lets the card
// reappear without waiting for a reload. This reaches an answer the hook still
// holds hidden, which is the one whose Action a re-list dropped before its
// response settled; an answer that merely outlives the client's own settle
// window is already retryable before the service can certify this code.
const READMISSIBLE_RESPONSE_FAILURE_CODES: ReadonlySet<string> = new Set([
  'action_response_delivery_failed',
]);
// Terminal response failure codes on a still-requested Action that can never
// succeed even before the Harness projects the Action's end.
const TERMINAL_PENDING_FAILURE_CODES: ReadonlySet<string> = new Set([
  'action_response_decision_expired',
]);

export function managedActionKey(action: ManagedAgentPendingAction): string {
  return JSON.stringify([
    action.sessionId,
    action.actionId,
    action.inputRevision,
    action.policyRevision,
  ]);
}

function actionSelectionKey(action: ManagedAgentPendingAction): string {
  return JSON.stringify([action.sessionId, action.actionId]);
}

const EMPTY_QUESTION_DRAFT: ManagedQuestionDraft = {};

function endedAction(failure: unknown): boolean {
  const code =
    typeof failure === 'object' && failure !== null && 'code' in failure
      ? (failure as { code?: unknown }).code
      : undefined;
  return typeof code === 'string' && ENDED_ACTION_CODES.has(code);
}

function hasReadmissibleFailure(action: ManagedAgentPendingAction): boolean {
  return (
    action.responseFailureCode !== undefined &&
    READMISSIBLE_RESPONSE_FAILURE_CODES.has(action.responseFailureCode)
  );
}

function hasTerminalPendingFailure(action: ManagedAgentPendingAction): boolean {
  return (
    action.responseFailureCode !== undefined &&
    TERMINAL_PENDING_FAILURE_CODES.has(action.responseFailureCode)
  );
}

export type ManagedActionRespondOutcome = 'responded' | 'ended' | 'skipped';

export interface ManagedActionRespondOptions
  extends ManagedAgentOperationObserver {
  readonly signal?: AbortSignal;
}

interface InboxTarget {
  ownerSessionId: string;
  actionSessionId: string;
  actionId: string;
  expiresAt: number;
}

export interface ManagedActionsState {
  actions: readonly ManagedAgentPendingAction[];
  /** The selected pending request; answered ones stay hidden while they settle. */
  action?: ManagedAgentPendingAction;
  select(action: ManagedAgentPendingAction): void;
  focusInboxAction(target: InboxTarget): void;
  cancelInboxFocus(): void;
  inboxStatus?: 'loading' | 'unavailable';
  questionDraft: ManagedQuestionDraft;
  questionRetry?: number;
  setQuestionDraft(
    action: ManagedAgentPendingAction,
    draft: ManagedQuestionDraft,
  ): void;
  submitting: boolean;
  /** Reading the pending approvals failed; retries run in the background. */
  loadError?: unknown;
  /**
   * The pending approvals have been read for this Session, so a failed read is
   * a failed refresh of what the page already shows rather than an empty list.
   */
  loaded: boolean;
  /** Sending an answer failed; the approval is shown again. */
  answerError?: unknown;
  /**
   * The service refused an answer under the owner-or-Workspace-operator
   * rule. That refusal is a fact about the viewer's Workspace role row,
   * which an operator can raise while the page stays open, so the latch
   * covers every later approval the same Session raises and survives
   * leaving that Session and coming back — but `retry()` drops it and
   * re-probes instead of treating one 403 as permanent for the mount.
   */
  respondForbidden: boolean;
  respond(
    action: ManagedAgentPendingAction,
    response: ManagedAgentActionResponse,
    options?: ManagedActionRespondOptions,
  ): Promise<ManagedActionRespondOutcome>;
  /** Reads the pending approvals again now. */
  retry(): void;
}

/**
 * Loads a Session's pending Hosted approvals and answers them. It re-reads
 * when the transcript reports an approval change or a reconciled gap, when an
 * approval expires, and after an answer. `enabled` is undefined while the
 * Session summary is unknown, for example during a reload: the shown approval
 * stays and can be answered, and reads resume once the capability is known.
 */
export function useManagedActions(
  provider: ManagedAgentProvider,
  sessionId: string | undefined,
  clientId: string,
  enabled: boolean | undefined,
  events: readonly ManagedAgentSessionEvent[],
  includeChildren = false,
  summaryFailed = false,
  activeTurnId?: string,
): ManagedActionsState {
  const reader = enabled === false ? undefined : provider.actions;
  const credentials = useMemo(
    () => ({ provider, clientId }),
    [provider, clientId],
  );
  const owner = useMemo(
    () => ({ credentials, sessionId }),
    [credentials, sessionId],
  );
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  const [pending, setPending] = useState<{
    owner?: typeof owner;
    actions: ManagedAgentPendingAction[];
  }>({ actions: [] });
  useEffect(
    () =>
      subscribeEndedResponses(provider, () => {
        setPending((current) => {
          if (current.owner !== owner) return current;
          const actions = current.actions.filter(
            (action) => !responseEnded(provider, action),
          );
          return actions.length === current.actions.length
            ? current
            : { owner, actions };
        });
      }),
    [owner, provider],
  );
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const [loadError, setLoadError] = useState<unknown>();
  const [answerErrors, setAnswerErrors] = useState<
    ReadonlyMap<string, unknown>
  >(new Map());
  const [drafts, setDrafts] = useState<
    ReadonlyMap<string, ManagedQuestionDraft>
  >(new Map());
  const [selection, setSelection] = useState<{
    owner: typeof owner;
    key: string;
  }>();
  const [submitting, setSubmitting] = useState<ReadonlySet<string>>(new Set());
  // The Sessions that refused this viewer under the owner-or-operator
  // rule, keyed by Session so that leaving a refused one and coming back
  // does not re-admit the 403 without an explicit retry.
  const [forbiddenSessions, setForbiddenSessions] = useState<
    ReadonlySet<string>
  >(new Set());
  const [revision, setRevision] = useState(0);
  const [questionRetry, setQuestionRetry] = useState({ key: '', count: 0 });
  const inbox = useRef<
    { credentials: typeof credentials; target: InboxTarget } | undefined
  >(undefined);
  const [inboxState, setInboxState] = useState<{
    owner: typeof owner;
    status: 'loading' | 'unavailable';
    turnId?: string;
  }>();
  const cancelInboxFocus = useCallback(() => {
    inbox.current = undefined;
    setInboxState(undefined);
  }, []);
  const loadFailures = useRef(0);
  function focusInboxAction({
    ownerSessionId,
    actionSessionId,
    actionId,
    expiresAt,
  }: InboxTarget) {
    if (ownerRef.current !== owner) return;
    loadFailures.current = 0;
    inbox.current = {
      credentials,
      target: { ownerSessionId, actionSessionId, actionId, expiresAt },
    };
    if (ownerSessionId === sessionId) {
      setInboxState((current) => ({
        owner,
        status: 'loading',
        turnId:
          activeTurnId ??
          (current?.owner === owner ? current.turnId : undefined),
      }));
      setRevision((value) => value + 1);
    }
  }
  const inFlight = useRef(new Map<string, typeof owner>());
  const answerSeq = useRef(0);
  const answeredAt = useRef(new Map<string, number>());
  const trigger = useMemo(() => {
    let last = 0;
    for (const event of events) {
      if (event.type === 'action_updated' || event.type === 'stream_gap') {
        last = event.id;
      }
    }
    return last;
  }, [events]);

  useEffect(() => {
    setAnswered(new Set());
    setLoadError(undefined);
    setAnswerErrors(new Map());
    setDrafts(new Map());
    setSelection(undefined);
    if (
      inbox.current?.credentials === owner.credentials &&
      inbox.current.target.ownerSessionId === owner.sessionId
    )
      setInboxState({ owner, status: 'loading' });
    else cancelInboxFocus();
    setSubmitting(new Set());
    loadFailures.current = 0;
    answeredAt.current.clear();
  }, [owner, cancelInboxFocus]);

  useEffect(() => {
    setForbiddenSessions(new Set());
  }, [credentials]);

  const unknownTurnBaseline =
    inboxState?.owner === owner &&
    inboxState.turnId === undefined &&
    activeTurnId !== undefined;
  useEffect(() => {
    if (!unknownTurnBaseline) return;
    setInboxState((current) =>
      current?.owner === owner &&
      current.turnId === undefined &&
      activeTurnId !== undefined
        ? { ...current, turnId: activeTurnId }
        : current,
    );
  }, [unknownTurnBaseline, owner, activeTurnId]);

  const turnChanged =
    inboxState?.owner === owner &&
    inboxState.turnId !== undefined &&
    activeTurnId !== undefined &&
    inboxState.turnId !== activeTurnId;
  useEffect(() => {
    if (!turnChanged) return;
    loadFailures.current = 0;
    setPending({ actions: [] });
    setSelection(undefined);
    setInboxState((current) =>
      current?.owner === owner &&
      current.turnId !== undefined &&
      activeTurnId !== undefined &&
      current.turnId !== activeTurnId
        ? { owner, status: 'loading', turnId: activeTurnId }
        : current,
    );
  }, [turnChanged, owner, activeTurnId]);

  useEffect(() => {
    const intent =
      inbox.current?.target.ownerSessionId === sessionId
        ? inbox.current
        : undefined;
    function finishInboxRead(
      actions: ManagedAgentPendingAction[],
      failed = false,
    ) {
      if (!intent || inbox.current !== intent) {
        if (!intent && !inbox.current) {
          setInboxState((current) =>
            current?.owner === owner && current.status === 'loading'
              ? failed
                ? {
                    owner,
                    status: 'unavailable',
                    turnId: activeTurnId ?? current.turnId,
                  }
                : undefined
              : current,
          );
        }
        return;
      }
      inbox.current = undefined;
      const { actionSessionId, actionId, expiresAt } = intent.target;
      const now = Date.now();
      const match = failed
        ? undefined
        : actions.find(
            (entry) =>
              entry.sessionId === actionSessionId &&
              entry.actionId === actionId &&
              expiresAt > now &&
              entry.expiresAt > now &&
              !current.current.answered.has(managedActionKey(entry)) &&
              !hasTerminalPendingFailure(entry) &&
              inFlight.current.get(managedActionKey(entry)) !== owner,
          );
      setInboxState((current) =>
        match
          ? undefined
          : {
              owner,
              status: 'unavailable',
              turnId: activeTurnId ?? current?.turnId,
            },
      );
      setSelection(
        match ? { owner, key: actionSelectionKey(match) } : undefined,
      );
    }
    if (!reader || !sessionId) {
      finishInboxRead([], true);
      setPending({ actions: [] });
      // A withdrawn reader is not a failed read: a restored reader gets the
      // whole retry budget back instead of a single attempt with no ladder.
      loadFailures.current = 0;
      return undefined;
    }
    if (includeChildren && !visible) return undefined;
    if (enabled === undefined) {
      if (summaryFailed) finishInboxRead([], true);
      // So is a reload, which is how a user retries from the page: the
      // reader comes back with the same Session and a fresh retry budget.
      loadFailures.current = 0;
      return undefined;
    }
    const abort = new AbortController();
    const seqAtStart = answerSeq.current;
    const responseAtStart = currentResponseSequence();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    reader
      .listPending(sessionId, {
        clientId,
        signal: abort.signal,
        ...(includeChildren ? { includeChildren: true } : {}),
      })
      .then((listedActions) => {
        if (abort.signal.aborted || ownerRef.current !== owner) return;
        loadFailures.current = 0;
        const actions = filterPendingResponses(
          owner.credentials.provider,
          listedActions,
          responseAtStart,
          (entry) =>
            current.current.actions.find(
              (previous) =>
                managedActionKey(previous) === managedActionKey(entry) &&
                previous.expiresAt === entry.expiresAt &&
                previous.kind === entry.kind &&
                previous.functionCallId === entry.functionCallId,
            ),
        );
        finishInboxRead(actions);
        setPending({ owner, actions });
        setLoadError(undefined);
        const retryable = actions.filter((entry) => {
          if (!hasReadmissibleFailure(entry)) return false;
          const key = managedActionKey(entry);
          return (
            inFlight.current.get(key) !== owner &&
            (answeredAt.current.get(key) ?? 0) <= seqAtStart
          );
        });
        const reappeared = retryable.filter((entry) =>
          current.current.answered.has(managedActionKey(entry)),
        );
        const toRestore = retryable.map(managedActionKey);
        if (toRestore.length > 0) {
          for (const id of toRestore) answeredAt.current.delete(id);
          setAnswered((current) => {
            const next = new Set(current);
            for (const id of toRestore) next.delete(id);
            return next;
          });
        }
        const listed = new Set(
          actions
            .filter((entry) => !hasTerminalPendingFailure(entry))
            .map(managedActionKey),
        );
        setAnswerErrors((current) => {
          const next = new Map([...current].filter(([key]) => listed.has(key)));
          for (const entry of reappeared) {
            const key = managedActionKey(entry);
            if (!next.has(key) && entry.responseFailureCode) {
              next.set(
                key,
                Object.assign(
                  new Error(
                    `Managed Agent approval answer failed (${entry.responseFailureCode})`,
                  ),
                  { code: entry.responseFailureCode },
                ),
              );
            }
          }
          return next;
        });
        setDrafts(
          (current) => new Map([...current].filter(([key]) => listed.has(key))),
        );
        if (includeChildren) {
          retryTimer = setTimeout(
            () => setRevision((value) => value + 1),
            3_000,
          );
        }
      })
      .catch((failure: unknown) => {
        if (abort.signal.aborted || ownerRef.current !== owner) return;
        if (isNonRetryableClientError(failure)) {
          finishInboxRead([], true);
          setLoadError(failure);
          return;
        }
        const ladderDelay = LOAD_RETRY_DELAYS_MS[loadFailures.current];
        if (ladderDelay === undefined) finishInboxRead([], true);
        setLoadError(failure);
        loadFailures.current += 1;
        const delay = ladderDelay ?? (includeChildren ? 10_000 : undefined);
        if (delay !== undefined)
          retryTimer = setTimeout(
            () => setRevision((value) => value + 1),
            delay,
          );
      });
    return () => {
      abort.abort();
      clearTimeout(retryTimer);
    };
  }, [
    reader,
    enabled,
    summaryFailed,
    activeTurnId,
    sessionId,
    clientId,
    trigger,
    revision,
    owner,
    includeChildren,
    visible,
  ]);

  const activeExpiries = pending.actions
    .filter((entry) => !hasTerminalPendingFailure(entry))
    .map((action) => action.expiresAt);
  const earliestExpiry = activeExpiries.length
    ? Math.min(...activeExpiries)
    : undefined;
  useEffect(() => {
    if (earliestExpiry === undefined) return undefined;
    const timer = setTimeout(
      () => setRevision((value) => value + 1),
      Math.max(0, earliestExpiry - Date.now()) + EXPIRY_GRACE_MS,
    );
    return () => clearTimeout(timer);
  }, [earliestExpiry]);

  const actions = useMemo(
    () => (pending.owner === owner && !turnChanged ? pending.actions : []),
    [pending.owner, pending.actions, owner, turnChanged],
  );
  // `pending.owner` is set by the success branch of a read only.
  const loaded = pending.owner === owner && !turnChanged;
  const available = useMemo(
    () =>
      actions
        .filter(
          (entry) =>
            !answered.has(managedActionKey(entry)) &&
            !hasTerminalPendingFailure(entry),
        )
        .sort(
          (left, right) =>
            (left.createdAt ?? Number.MAX_SAFE_INTEGER) -
              (right.createdAt ?? Number.MAX_SAFE_INTEGER) ||
            left.sessionId.localeCompare(right.sessionId) ||
            left.actionId.localeCompare(right.actionId),
        ),
    [actions, answered],
  );
  const inboxStatus =
    inboxState?.owner === owner
      ? turnChanged
        ? 'loading'
        : inboxState.status
      : undefined;
  const action = inboxStatus
    ? undefined
    : (available.find(
        (entry) =>
          selection?.owner === owner &&
          actionSelectionKey(entry) === selection.key,
      ) ?? available[0]);
  const selectedKey = action && managedActionKey(action);
  const selectedIdentity = action && actionSelectionKey(action);
  useEffect(() => {
    if (
      selectedIdentity &&
      (selection?.owner !== owner || selection.key !== selectedIdentity)
    )
      setSelection({ owner, key: selectedIdentity });
  }, [owner, selectedIdentity, selection]);
  const current = useRef({
    owner,
    actions,
    answered,
    reader,
    forbiddenSessions,
  });
  current.current = { owner, actions, answered, reader, forbiddenSessions };

  const select = useCallback(
    (target: ManagedAgentPendingAction) => {
      const key = managedActionKey(target);
      if (
        current.current.owner === owner &&
        !current.current.answered.has(key) &&
        current.current.actions.some(
          (entry) =>
            managedActionKey(entry) === key &&
            !hasTerminalPendingFailure(entry),
        )
      ) {
        cancelInboxFocus();
        setSelection({ owner, key: actionSelectionKey(target) });
      }
    },
    [owner, cancelInboxFocus],
  );

  const setQuestionDraft = useCallback(
    (target: ManagedAgentPendingAction, draft: ManagedQuestionDraft) => {
      const key = managedActionKey(target);
      if (
        current.current.owner === owner &&
        !current.current.answered.has(key) &&
        current.current.actions.some(
          (entry) =>
            entry.kind === 'question' &&
            managedActionKey(entry) === key &&
            !hasTerminalPendingFailure(entry),
        )
      ) {
        if (inbox.current) cancelInboxFocus();
        setDrafts((current) => new Map(current).set(key, draft));
      }
    },
    [owner, cancelInboxFocus],
  );

  const respond = useCallback(
    async (
      requested: ManagedAgentPendingAction,
      response: ManagedAgentActionResponse,
      options?: ManagedActionRespondOptions,
    ): Promise<ManagedActionRespondOutcome> => {
      if (current.current.owner !== owner) return 'skipped';
      const key = managedActionKey(requested);
      const target = current.current.actions.find(
        (entry) =>
          managedActionKey(entry) === key &&
          !current.current.answered.has(key) &&
          !hasTerminalPendingFailure(entry),
      );
      const actionReader = current.current.reader;
      if (
        !target ||
        !actionReader ||
        (requested.kind ?? 'permission') !== (target.kind ?? 'permission') ||
        requested.expiresAt !== target.expiresAt ||
        requested.functionCallId !== target.functionCallId ||
        current.current.forbiddenSessions.has(target.sessionId)
      )
        return 'skipped';
      if (inFlight.current.get(key) === owner) return 'skipped';
      if (inbox.current) cancelInboxFocus();
      inFlight.current.set(key, owner);
      setSubmitting((current) => new Set(current).add(key));
      const isPending = () =>
        current.current.owner === owner &&
        current.current.actions.some(
          (entry) => managedActionKey(entry) === key,
        );
      if (target.kind !== 'question') {
        answeredAt.current.set(key, ++answerSeq.current);
        setAnswered((current) => new Set(current).add(key));
      }
      let admitted = false;
      try {
        if ((target.kind === 'question') !== (typeof response !== 'string')) {
          throw new Error('Action response kind does not match the request');
        }
        const submitted =
          target.kind === 'question' && typeof response !== 'string'
            ? {
                kind: 'question' as const,
                answers: canonicalQuestionAnswers(target, response.answers),
              }
            : response;
        const idempotencyKey =
          target.kind === 'question' && typeof submitted !== 'string'
            ? questionResponseKey(target, submitted.answers)
            : `${target.actionId}:${submitted}`;
        if (!isPending()) return 'skipped';
        const sent = await sendManagedResponse(
          credentials.provider,
          target,
          submitted,
          {
            ...options,
            onAccepted(admission) {
              admitted = true;
              options?.onAccepted?.(admission);
            },
            onSettlement(settlement) {
              if (
                settlement.status === 'failed' &&
                ownerRef.current === owner &&
                !responseEnded(credentials.provider, target)
              ) {
                answeredAt.current.delete(key);
                setAnswered((current) => {
                  if (!current.has(key)) return current;
                  const next = new Set(current);
                  next.delete(key);
                  return next;
                });
              }
              options?.onSettlement?.(settlement);
            },
            clientId,
            idempotencyKey,
          },
        );
        if (!sent) {
          if (isPending() && !responseEnded(credentials.provider, target)) {
            setAnswerErrors((current) =>
              new Map(current).set(key, new Error('Managed response blocked')),
            );
            setAnswered((current) => {
              const next = new Set(current);
              next.delete(key);
              return next;
            });
          }
          return 'skipped';
        }
        // The send already completed; even if a concurrent re-list dropped the
        // action before the response settled, report `'responded'` rather than
        // `'skipped'` so callers do not treat a delivered answer as refused.
        if (!isPending()) return 'responded';
        answeredAt.current.set(key, ++answerSeq.current);
        setAnswered((current) => new Set(current).add(key));
        setAnswerErrors((current) => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
        setDrafts((current) => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
        setRevision((value) => value + 1);
        return 'responded';
      } catch (failure) {
        if (
          typeof failure === 'object' &&
          failure !== null &&
          'code' in failure &&
          (failure as { code?: unknown }).code === 'action_forbidden' &&
          ownerRef.current.credentials === credentials
        ) {
          // Responding requires the Session's owner or a Workspace operator,
          // which the service decides from the viewer's Workspace role row
          // rather than the Action, and it checks that row before it checks
          // that the Action still exists. So the refusal is recorded even
          // when a re-read has already dropped the refused Action, and it
          // covers every later approval of the Session the answer was aimed
          // at — not the one now selected.
          setForbiddenSessions((current) =>
            new Set(current).add(target.sessionId),
          );
        }
        if (!isPending()) throw failure;
        if (
          endedAction(failure) ||
          responseEnded(credentials.provider, target)
        ) {
          // No retry can succeed, so keep the card hidden and read the list
          // again instead of offering an answer the service will refuse.
          setAnswered((current) => new Set(current).add(key));
          setAnswerErrors((current) => {
            const next = new Map(current);
            next.delete(key);
            return next;
          });
          setDrafts((current) => {
            const next = new Map(current);
            next.delete(key);
            return next;
          });
          setRevision((value) => value + 1);
          return 'ended';
        }
        answeredAt.current.delete(key);
        setAnswered((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
        // AskUserQuestion latches on admission. Rehydrate its draft if delivery fails later.
        if (admitted && target.kind === 'question')
          setQuestionRetry((previous) => ({ key, count: previous.count + 1 }));
        setAnswerErrors((current) => new Map(current).set(key, failure));
        throw failure;
      } finally {
        if (inFlight.current.get(key) === owner) inFlight.current.delete(key);
        if (ownerRef.current === owner)
          setSubmitting((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
      }
    },
    [clientId, owner, credentials, cancelInboxFocus],
  );

  const retry = useCallback(() => {
    loadFailures.current = 0;
    // One explicit retry re-probes every refusal latched this mount: the
    // role row each of them was decided from can be raised while the page
    // stays open, and the refused Session is not necessarily the selected
    // one.
    setForbiddenSessions((current) =>
      current.size === 0 ? current : new Set(),
    );
    setRevision((value) => value + 1);
  }, []);

  return {
    actions: available,
    action,
    select,
    focusInboxAction,
    cancelInboxFocus,
    inboxStatus,
    questionRetry: selectedKey === questionRetry.key ? questionRetry.count : 0,
    questionDraft: selectedKey
      ? (drafts.get(selectedKey) ?? EMPTY_QUESTION_DRAFT)
      : EMPTY_QUESTION_DRAFT,
    setQuestionDraft,
    submitting: selectedKey !== undefined && submitting.has(selectedKey),
    loadError,
    loaded,
    answerError: selectedKey ? answerErrors.get(selectedKey) : undefined,
    respondForbidden: includeChildren
      ? action !== undefined && forbiddenSessions.has(action.sessionId)
      : sessionId !== undefined && forbiddenSessions.has(sessionId),
    respond,
    retry,
  };
}
