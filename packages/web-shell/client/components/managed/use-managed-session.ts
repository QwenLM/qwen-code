import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { composeSignals } from '../../utils/compose-signals';
import {
  isManagedLifecycleRegression,
  type ManagedAgentProvider,
  type ManagedAgentSessionEvent,
  type ManagedAgentSessionSummary,
  type ManagedAgentRequestOptions,
  type ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import {
  isAuthFailure,
  isNonRetryableClientError,
} from './managed-request-error';
import { mergeManagedEvents } from './managed-session-messages';

function isSummaryClosed(summary: ManagedAgentSessionSummary): boolean {
  return (
    summary.lifecycleStatus === 'closed' ||
    summary.recovery?.reasonCode === 'session_not_active'
  );
}

function invalidatesEnvironment(event: ManagedAgentSessionEvent) {
  // Rename and approval events also surface as `context_changed`; only a
  // workspace context change carries the revision and moves the Worker.
  return (
    event.type === 'runtime_released' ||
    (event.type === 'context_changed' &&
      typeof (event.data as Record<string, unknown> | undefined)
        ?.contextRevision === 'number')
  );
}

interface EnvironmentBoundary {
  sequence: number;
  event?: ManagedAgentSessionEvent;
}

function coversEnvironmentChange(
  summary: ManagedAgentSessionSummary,
  { sequence, event }: EnvironmentBoundary,
) {
  if (summary.lastSequence !== undefined)
    return summary.lastSequence >= sequence;
  if (!event) return true;
  const data = event.data;
  return (
    event.type === 'context_changed' &&
    !!data &&
    typeof data === 'object' &&
    'contextRevision' in data &&
    typeof data.contextRevision === 'number' &&
    (summary.workspace?.contextRevision ?? -1) >= data.contextRevision
  );
}

function compareSummaryFreshness(
  incoming: ManagedAgentSessionSummary,
  previous: ManagedAgentSessionSummary,
): -1 | 0 | 1 {
  if (incoming.updatedAt !== previous.updatedAt) {
    return incoming.updatedAt > previous.updatedAt ? 1 : -1;
  }
  if (
    incoming.lastSequence !== undefined &&
    previous.lastSequence !== undefined &&
    incoming.lastSequence !== previous.lastSequence
  ) {
    return incoming.lastSequence > previous.lastSequence ? 1 : -1;
  }
  return 0;
}

function summaryTurnIdentity(
  summary: ManagedAgentSessionSummary,
): string | undefined {
  return summary.activeTurnId ?? summary.recovery?.turnId;
}

function liveSummaryFields(
  summary: ManagedAgentSessionSummary,
): Partial<ManagedAgentSessionSummary> {
  return {
    lifecycleStatus: summary.lifecycleStatus,
    lastSequence: summary.lastSequence,
    lifecycleOperation: summary.lifecycleOperation,
    activeTurnId: summary.activeTurnId,
    admittedAt: summary.admittedAt,
    lastTurnStartedAt: summary.lastTurnStartedAt,
    retryStatus: summary.retryStatus,
    queuedMessageCount: summary.queuedMessageCount,
    hasRunningBackgroundTasks: summary.hasRunningBackgroundTasks,
    childSessionCount: summary.childSessionCount,
    updatedAt: summary.updatedAt,
    phase: summary.phase,
    runtimeReady: summary.runtimeReady,
    runtimeState: summary.runtimeState,
    capabilities: summary.capabilities,
    failure: summary.failure,
    recovery: summary.recovery,
  };
}

function disableSummaryActions(
  summary: ManagedAgentSessionSummary,
): ManagedAgentSessionSummary {
  return {
    ...summary,
    capabilities: {
      ...summary.capabilities,
      canSend: false,
      canCancel: false,
    },
    recovery: summary.recovery
      ? {
          ...summary.recovery,
          actions: {
            ...summary.recovery.actions,
            confirmReattach: false,
          },
        }
      : undefined,
  };
}

function restrictCapabilitiesForWorktree(
  summary: ManagedAgentSessionSummary,
): ManagedAgentSessionSummary {
  if (!summary.worktree || summary.worktree.state === 'ready') return summary;
  return {
    ...summary,
    planModeSupported: false,
    capabilities: {
      ...summary.capabilities,
      canSend: false,
      canRename: false,
      workspaceTurns: false,
      childAgents: false,
      modelChange: false,
      contextCompression: false,
      approvalModeChange: false,
      inputAttachments: false,
    },
  };
}

function itemId(event: ManagedAgentSessionEvent): string | undefined {
  if (!event.data || typeof event.data !== 'object') return undefined;
  const id = (event.data as Record<string, unknown>)['itemId'];
  return typeof id === 'string' ? id : undefined;
}

function itemContent(event: ManagedAgentSessionEvent): boolean {
  return [
    'accepted',
    'assistant_delta',
    'assistant_thought',
    'tool_requested',
    'tool_started',
    'tool_completed',
    'tool_result_updated',
    'workspace_wait',
    'workspace_wait_ended',
  ].includes(event.type);
}

function rememberItemCoverage(
  coverage: Map<string, number>,
  page: ManagedAgentSessionTranscript,
): void {
  for (const event of page.events) {
    const id = event.assembledFromItem ? itemId(event) : undefined;
    if (id !== undefined)
      coverage.set(id, Math.max(coverage.get(id) ?? 0, page.lastEventId));
  }
}

function withoutReplacedItemEvents(
  events: ManagedAgentSessionEvent[],
  page: ManagedAgentSessionTranscript,
): ManagedAgentSessionEvent[] {
  const replaced = new Set(
    page.events.filter((event) => event.assembledFromItem).map(itemId),
  );
  replaced.delete(undefined);
  return events.filter(
    (event) =>
      event.id > page.lastEventId ||
      !itemContent(event) ||
      !replaced.has(itemId(event)),
  );
}

type SignalLeg = 'session' | 'transcript' | 'stream';

interface SignalEntry {
  readonly message: string;
  readonly final: boolean;
  readonly authFailure?: boolean;
  readonly seq: number;
  readonly leg: SignalLeg;
  readonly stall?: boolean;
}

class SnapshotLegError extends Error {
  readonly status: number | undefined;

  constructor(
    readonly leg: 'session' | 'transcript',
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    const forwarded = cause as { status?: unknown };
    this.status =
      typeof forwarded.status === 'number' ? forwarded.status : undefined;
  }
}

// A terminal answer is a definite, non-auth 4xx: auth failures re-derive
// credentials on the very next attempt, so they are never terminal.
function isTerminalAnswer(error: unknown): boolean {
  return !isAuthFailure(error) && isNonRetryableClientError(error);
}

// The "stream is not advancing" warning: the one stream record an
// error-free answer may not expire. A connection that stays open but never
// delivers is exactly the condition it describes, so only an advancing
// stream (retire) clears it.
class StreamStallError extends Error {}

const BASE_RETRY_DELAY_MS = 3_000;
const CONNECTED_SUMMARY_POLL_DELAY_MS = 15_000;
const MAX_RETRY_DELAY_MS = 30_000;
const DELTA_FLUSH_FALLBACK_MS = 16;

function isDeltaEvent(event: ManagedAgentSessionEvent): boolean {
  return event.type === 'assistant_delta' || event.type === 'assistant_thought';
}

function isDocumentHidden(): boolean {
  return (
    typeof document !== 'undefined' &&
    (document.hidden || document.visibilityState === 'hidden')
  );
}
// Bounded re-arms of a terminally-ended bootstrap: without a bound an
// alternating definite-4xx/success backend remounts the effect every
// rung-zero cadence forever, re-spending the transcript read and zeroing
// the backoff ladders each time. Past the bound a re-arm waits for the
// slowest rung instead of never coming: a backend that heals must still
// be picked up without a manual reload.
const MAX_SESSION_REARMS = 3;

// Rung zero must stay exactly BASE_RETRY_DELAY_MS: ManagedSessionsPage pins
// the gap-recovery cadence with a 2999/3000ms boundary in another file, and
// any first-failure jitter would break it.
export function failureRetryDelayMs(failures: number): number {
  const cap = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** failures);
  return (
    BASE_RETRY_DELAY_MS +
    Math.floor(Math.random() * (cap - BASE_RETRY_DELAY_MS))
  );
}

function pause(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

export interface ManagedRequestClock {
  next: () => number;
  latest: () => number;
}

interface ManagedSessionState {
  sessionId?: string;
  summary?: ManagedAgentSessionSummary;
  summaryRequestSeq?: number;
  summaryTurnConflict?: boolean;
  events: ManagedAgentSessionEvent[];
  olderCursor?: string;
  loading: boolean;
  // One signal per answer authority. A failure writes into its own leg's
  // slot; a later success clears it — as a rule only that leg's own: a
  // summary read cannot certify the event log. The one cross-leg
  // exception is a genuinely new stream frame, whose live delivery
  // refutes the transcript leg's record too.
  signals?: Partial<Record<SignalLeg, SignalEntry>>;
}

/**
 * A read that lost the ordering race still knows the session identity, but its
 * counters and retry state can predate what the list already applied.
 */
export function carrySummaryMetricsOnStaleRead<
  T extends Pick<
    ManagedAgentSessionSummary,
    | 'retryStatus'
    | 'queuedMessageCount'
    | 'hasRunningBackgroundTasks'
    | 'childSessionCount'
    | 'lastTurnStartedAt'
  >,
>(retained: T, previous: T): T {
  return {
    ...retained,
    retryStatus: previous.retryStatus,
    queuedMessageCount: previous.queuedMessageCount,
    hasRunningBackgroundTasks: previous.hasRunningBackgroundTasks,
    childSessionCount: previous.childSessionCount,
    lastTurnStartedAt:
      previous.lastTurnStartedAt !== undefined &&
      (retained.lastTurnStartedAt === undefined ||
        previous.lastTurnStartedAt > retained.lastTurnStartedAt)
        ? previous.lastTurnStartedAt
        : retained.lastTurnStartedAt,
  };
}

export function useManagedSession(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  requestClock?: ManagedRequestClock,
) {
  const fallbackClockRef = useRef<ManagedRequestClock | null>(null);
  if (!fallbackClockRef.current) {
    let seq = 0;
    fallbackClockRef.current = {
      next: () => ++seq,
      latest: () => seq,
    };
  }
  const clock = requestClock ?? fallbackClockRef.current;
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<ManagedSessionState>({
    events: [],
    loading: false,
  });
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [deliverablesVersion, setDeliverablesVersion] = useState(0);
  const itemPagesRef = useRef(false);
  const itemCoverageRef = useRef(new Map<string, number>());
  const lifetime = useRef<AbortController | undefined>(undefined);
  const summaryRef = useRef<ManagedAgentSessionSummary | undefined>(undefined);
  const appliedSummaryRequestSeqRef = useRef(0);
  const environmentGeneration = useRef(0);
  const environmentChange = useRef<EnvironmentBoundary>({ sequence: 0 });
  const acceptedSummaryRequestSeqRef = useRef(0);
  const summaryTurnConflictRef = useRef(false);
  const summaryConflictSignatureRef = useRef<string | undefined>(undefined);
  const refreshSummaryRef = useRef<
    (() => Promise<ManagedAgentSessionSummary | undefined>) | undefined
  >(undefined);
  const selectedSession = useRef(sessionId);
  selectedSession.current = sessionId;
  const sessionOwner = useMemo(
    () => ({ provider, clientId }),
    [provider, clientId],
  );
  const activeOwner = useRef<typeof sessionOwner | null>(null);
  const prsGenerationRef = useRef(0);
  const confirmedPrs = useRef<
    | {
        owner: typeof sessionOwner;
        sessionId: string;
        prs: NonNullable<ManagedAgentSessionSummary['prs']>;
        generation: number;
      }
    | undefined
  >(undefined);
  useLayoutEffect(() => {
    activeOwner.current = sessionOwner;
    confirmedPrs.current = undefined;
    return () => {
      activeOwner.current = null;
      confirmedPrs.current = undefined;
    };
  }, [sessionOwner, sessionId]);
  const confirmedTitle = useRef<
    | {
        sessionId: string;
        title: string;
        generation: number;
      }
    | undefined
  >(undefined);
  const readSummary = useCallback(
    async (id: string, options: ManagedAgentRequestOptions) => {
      const requestSeq = clock.next();
      const generation = confirmedTitle.current?.generation ?? 0;
      const prsGeneration = prsGenerationRef.current;
      const binding = environmentGeneration.current;
      const summary = await provider.getSession(id, options);
      options.signal?.throwIfAborted();
      return {
        summary,
        generation,
        prsGeneration,
        owner: sessionOwner,
        requestSeq,
        binding,
      };
    },
    [provider, clock, sessionOwner],
  );
  const applyTitle = useCallback((id: string, title: string) => {
    if (selectedSession.current !== id) return;
    // Retain the confirmation even while a manual reload has no summary.
    confirmedTitle.current = {
      sessionId: id,
      title,
      generation: (confirmedTitle.current?.generation ?? 0) + 1,
    };
    const current = summaryRef.current;
    if (current?.sessionId !== id) return;
    const summary = { ...current, title };
    summaryRef.current = summary;
    setState((state) => ({ ...state, summary }));
  }, []);
  const applyPrs = useCallback(
    (id: string, prs: NonNullable<ManagedAgentSessionSummary['prs']>) => {
      if (
        activeOwner.current !== sessionOwner ||
        selectedSession.current !== id
      )
        return;
      const nextPrs = [...prs];
      const generation = ++prsGenerationRef.current;
      confirmedPrs.current = {
        owner: sessionOwner,
        sessionId: id,
        prs: nextPrs,
        generation,
      };
      const current = summaryRef.current;
      if (current?.sessionId !== id) return;
      const summary = { ...current, prs: nextPrs };
      summaryRef.current = summary;
      setState((state) => ({ ...state, summary }));
    },
    [sessionOwner],
  );
  const retainSummary = useCallback(
    (
      read: {
        summary: ManagedAgentSessionSummary;
        generation: number;
        prsGeneration: number;
        owner: typeof sessionOwner;
      },
      stale: boolean,
    ) => {
      const incoming = read.summary;
      const previous = summaryRef.current;
      const confirmation = confirmedTitle.current;
      const prsConfirmation = confirmedPrs.current;
      const workspace = previous?.workspace;
      let next =
        previous?.sessionId === incoming.sessionId &&
        workspace &&
        incoming.workspace?.workspaceId === workspace.workspaceId &&
        (workspace.contextRevision ?? 0) >
          (incoming.workspace.contextRevision ?? 0)
          ? { ...incoming, workspace }
          : incoming;
      if (
        read.generation !== (confirmation?.generation ?? 0) &&
        confirmation?.sessionId === incoming.sessionId
      ) {
        next = {
          ...next,
          title:
            previous?.sessionId === incoming.sessionId
              ? previous.title
              : confirmation.title,
        };
      }
      if (stale && previous?.sessionId === incoming.sessionId) {
        next = { ...next, prs: previous.prs };
      } else if (
        prsConfirmation &&
        prsConfirmation.owner === read.owner &&
        prsConfirmation.sessionId === incoming.sessionId &&
        read.prsGeneration < prsConfirmation.generation
      ) {
        next = {
          ...next,
          prs:
            previous?.sessionId === incoming.sessionId
              ? previous.prs
              : prsConfirmation.prs,
        };
      }
      if (
        previous?.sessionId === incoming.sessionId &&
        (previous.modelSelection?.revision ?? 0) >
          (incoming.modelSelection?.revision ?? 0)
      ) {
        next = {
          ...next,
          modelSelection: previous.modelSelection,
          modelContext: previous.modelContext,
        };
      }
      if (
        previous?.sessionId === incoming.sessionId &&
        (previous.approvalRevision ?? 0) > (incoming.approvalRevision ?? 0)
      ) {
        next = {
          ...next,
          approvalMode: previous.approvalMode,
          approvalRevision: previous.approvalRevision,
          initialApprovalMode: previous.initialApprovalMode,
          planMode: previous.planMode,
        };
      }
      if (
        previous?.sessionId === incoming.sessionId &&
        (previous.worktree?.revision ?? 0) > (incoming.worktree?.revision ?? 0)
      ) {
        next = restrictCapabilitiesForWorktree({
          ...next,
          worktree: previous.worktree,
          workspace: next.workspace
            ? { ...next.workspace, state: previous.workspace?.state }
            : previous.workspace,
        });
      }
      summaryRef.current = next;
      return next;
    },
    [],
  );
  const acceptSummaryRead = useCallback(
    (read: {
      summary: ManagedAgentSessionSummary;
      generation: number;
      prsGeneration: number;
      owner: typeof sessionOwner;
      requestSeq: number;
      binding: number;
    }) => {
      const previous = summaryRef.current;
      const stale = read.requestSeq < appliedSummaryRequestSeqRef.current;
      appliedSummaryRequestSeqRef.current = Math.max(
        appliedSummaryRequestSeqRef.current,
        read.requestSeq,
      );
      const retained = retainSummary(read, stale);
      let summary = retained;
      let extraSeq = 0;
      let keptPreviousOrder = false;
      let turnConflict = summaryTurnConflictRef.current;
      if (previous?.sessionId === retained.sessionId) {
        const previousClosed = isSummaryClosed(previous);
        const incomingClosed = isSummaryClosed(read.summary);
        if (previousClosed && !incomingClosed) {
          summary = {
            ...retained,
            ...liveSummaryFields(previous),
          };
          keptPreviousOrder = true;
        } else if (!previousClosed && incomingClosed) {
          summary = {
            ...retained,
            ...liveSummaryFields(read.summary),
          };
          turnConflict = false;
        } else if (previousClosed && incomingClosed) {
          const freshness = compareSummaryFreshness(read.summary, previous);
          const regressed = isManagedLifecycleRegression(
            previous.lifecycleStatus,
            read.summary.lifecycleStatus,
          );
          const takeIncoming =
            !regressed && (freshness > 0 || (freshness === 0 && !stale));
          summary = {
            ...retained,
            ...liveSummaryFields(takeIncoming ? read.summary : previous),
          };
          keptPreviousOrder = !takeIncoming;
          if (takeIncoming) turnConflict = false;
        } else {
          const freshness = compareSummaryFreshness(read.summary, previous);
          if (freshness > 0) {
            summary = {
              ...retained,
              ...liveSummaryFields(read.summary),
            };
            turnConflict = false;
          } else if (freshness < 0) {
            summary = {
              ...retained,
              ...liveSummaryFields(previous),
            };
            keptPreviousOrder = true;
          } else if (
            summaryTurnIdentity(previous) !== summaryTurnIdentity(read.summary)
          ) {
            if (!stale) {
              summary = {
                ...retained,
                ...liveSummaryFields(read.summary),
              };
              turnConflict = false;
            } else {
              extraSeq = clock.next();
              summary = {
                ...retained,
                ...liveSummaryFields(disableSummaryActions(previous)),
              };
              turnConflict = true;
              const signature = `${summaryTurnIdentity(previous) ?? ''}->${summaryTurnIdentity(read.summary) ?? ''}@${previous.updatedAt}:${read.summary.updatedAt}:${previous.lastSequence ?? ''}:${read.summary.lastSequence ?? ''}`;
              if (summaryConflictSignatureRef.current !== signature) {
                summaryConflictSignatureRef.current = signature;
                queueMicrotask(() => {
                  void refreshSummaryRef.current?.().catch(() => undefined);
                });
              }
            }
          } else if (stale) {
            const preserveRecovery =
              previous.recovery !== undefined ||
              retained.recovery !== undefined;
            const preserveTurn =
              previous.activeTurnId !== retained.activeTurnId ||
              previous.phase !== retained.phase;
            if (preserveRecovery || preserveTurn) {
              summary = {
                ...retained,
                activeTurnId: previous.activeTurnId,
                phase: previous.phase,
                recovery: previous.recovery,
                capabilities: previous.capabilities,
                admittedAt: previous.admittedAt,
                lastTurnStartedAt: previous.lastTurnStartedAt,
                retryStatus: previous.retryStatus,
                queuedMessageCount: previous.queuedMessageCount,
                hasRunningBackgroundTasks: previous.hasRunningBackgroundTasks,
                childSessionCount: previous.childSessionCount,
                runtimeReady: previous.runtimeReady,
                runtimeState: previous.runtimeState,
                failure: previous.failure,
              };
              keptPreviousOrder = true;
            } else {
              summary = carrySummaryMetricsOnStaleRead(retained, previous);
            }
          } else {
            turnConflict = false;
          }
        }
      } else {
        turnConflict = false;
      }
      if (
        (summary.workerEnvironment || previous?.workerEnvironment) &&
        (!coversEnvironmentChange(read.summary, environmentChange.current) ||
          stale ||
          read.binding !== environmentGeneration.current ||
          summary.workspace?.contextRevision !==
            read.summary.workspace?.contextRevision ||
          summary.workspace?.workspaceId !==
            read.summary.workspace?.workspaceId ||
          (previous && compareSummaryFreshness(read.summary, previous) < 0))
      ) {
        const sameBinding =
          previous?.sessionId === summary.sessionId &&
          previous.workspace?.workspaceId === summary.workspace?.workspaceId &&
          previous.workspace?.contextRevision ===
            summary.workspace?.contextRevision;
        summary = {
          ...summary,
          workerEnvironment:
            sameBinding &&
            coversEnvironmentChange(previous, environmentChange.current)
              ? previous.workerEnvironment
              : undefined,
        };
      }
      if (summary.workerEnvironment && isSummaryClosed(summary)) {
        summary = { ...summary, workerEnvironment: undefined };
      }
      summary = restrictCapabilitiesForWorktree(summary);
      summaryRef.current = summary;
      const requestSeq = keptPreviousOrder
        ? acceptedSummaryRequestSeqRef.current
        : extraSeq || read.requestSeq;
      appliedSummaryRequestSeqRef.current = Math.max(
        appliedSummaryRequestSeqRef.current,
        extraSeq,
      );
      if (!keptPreviousOrder) {
        acceptedSummaryRequestSeqRef.current = requestSeq;
      }
      summaryTurnConflictRef.current = turnConflict;
      if (!turnConflict) summaryConflictSignatureRef.current = undefined;
      return { summary, requestSeq, turnConflict };
    },
    [clock, retainSummary],
  );
  const getLatestSummaryRequestSeq = useCallback(() => clock.latest(), [clock]);
  const refreshSummary = useCallback(
    async (signal?: AbortSignal) => {
      const abort = lifetime.current;
      if (
        !sessionId ||
        !abort ||
        abort.signal.aborted ||
        activeOwner.current !== sessionOwner ||
        selectedSession.current !== sessionId
      )
        return undefined;
      const read = await readSummary(sessionId, {
        clientId,
        signal: signal ? composeSignals([signal, abort.signal]) : abort.signal,
      });
      if (
        abort.signal.aborted ||
        signal?.aborted ||
        activeOwner.current !== sessionOwner ||
        selectedSession.current !== sessionId
      )
        return undefined;
      const retained = acceptSummaryRead(read);
      setState((current) => ({
        ...current,
        summary: retained.summary,
        summaryRequestSeq: retained.requestSeq,
        summaryTurnConflict: retained.turnConflict,
      }));
      return retained.summary;
    },
    [readSummary, acceptSummaryRead, clientId, sessionId, sessionOwner],
  );
  refreshSummaryRef.current = refreshSummary;
  const cursorRef = useRef<string | undefined>(undefined);
  // Whether any loop ended terminally on a session-leg answer; a later
  // session-leg success re-arms the whole effect instead of leaving a
  // silent dead loop next to a live summary.
  const endedRef = useRef(false);
  // Re-arm budget, per session and reset once a bootstrap actually
  // completes (see MAX_SESSION_REARMS).
  const rearmRef = useRef(0);
  const rearmAtRef = useRef(0);
  const rearmSessionRef = useRef<string | undefined>(undefined);
  const seqRef = useRef(0);
  // Synchronous mirror of the stream leg's standing terminal verdict: the
  // proof-of-life timer reads it at fire time, which a state updater (run
  // at React's flush) could miss when the attempt fails right after the
  // expiry.
  const streamVerdictMessageRef = useRef<string | undefined>(undefined);
  // Paging state: whether any older page was ever loaded, the highest id any
  // page returned (the paged region's top edge), and whether the user paged
  // all the way to the beginning.
  const pagedRef = useRef(false);
  const pagedHeadRef = useRef<number | undefined>(undefined);
  const exhaustedRef = useRef(false);
  const flushPendingDeltasRef = useRef<(() => void) | undefined>(undefined);
  // Conservative upper-bound set of legs that may currently have a signal in
  // state.signals, so hot-path retire()/expire*() calls skip setState when no
  // signal is active (avoiding React alternate-fiber re-renders on every delta).
  const activeSignalsRef = useRef(new Set<SignalLeg>());

  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    summaryRef.current = undefined;
    appliedSummaryRequestSeqRef.current = 0;
    acceptedSummaryRequestSeqRef.current = 0;
    summaryTurnConflictRef.current = false;
    summaryConflictSignatureRef.current = undefined;
    cursorRef.current = undefined;
    itemPagesRef.current = false;
    itemCoverageRef.current.clear();
    pagedRef.current = false;
    pagedHeadRef.current = undefined;
    exhaustedRef.current = false;
    endedRef.current = false;
    if (rearmSessionRef.current !== sessionId) {
      environmentChange.current = { sequence: 0 };
      rearmSessionRef.current = sessionId;
      rearmRef.current = 0;
    }
    seqRef.current = 0;
    streamVerdictMessageRef.current = undefined;
    flushPendingDeltasRef.current = undefined;
    activeSignalsRef.current.clear();
    setLoadingOlder(false);
    setState({ sessionId, events: [], loading: Boolean(sessionId) });
    if (!sessionId) return () => abort.abort();
    const opts = { clientId, signal: abort.signal };

    function observeEnvironmentChange(
      events: ManagedAgentSessionEvent[],
      coveredSequence = 0,
    ) {
      const boundary = environmentChange.current;
      boundary.sequence = Math.max(boundary.sequence, coveredSequence);
      for (const event of events) {
        if (
          invalidatesEnvironment(event) &&
          event.id > (boundary.event?.id ?? -1)
        ) {
          boundary.event = event;
          boundary.sequence = Math.max(boundary.sequence, event.id);
        }
      }
      const current = summaryRef.current;
      if (
        current?.workerEnvironment &&
        !coversEnvironmentChange(current, boundary)
      ) {
        const summary = { ...current, workerEnvironment: undefined };
        summaryRef.current = summary;
        setState((state) => ({ ...state, summary }));
      }
    }

    let pendingDeltas: ManagedAgentSessionEvent[] = [];
    let cancelDeltaFlush: (() => void) | undefined;

    const clearScheduledDeltaFlush = () => {
      if (cancelDeltaFlush) {
        const cancel = cancelDeltaFlush;
        cancelDeltaFlush = undefined;
        cancel();
      }
    };

    const dropPendingDeltas = () => {
      clearScheduledDeltaFlush();
      pendingDeltas = [];
    };

    const takePendingDeltas = (): ManagedAgentSessionEvent[] => {
      clearScheduledDeltaFlush();
      if (pendingDeltas.length === 0) return [];
      const batch = pendingDeltas;
      pendingDeltas = [];
      if (!itemPagesRef.current) return batch;
      return batch.filter((event) => {
        if (!itemContent(event)) return true;
        const projectedThrough =
          itemCoverageRef.current.get(itemId(event) ?? '') ?? -1;
        return event.id > projectedThrough;
      });
    };

    const flushPendingDeltas = () => {
      if (abort.signal.aborted) {
        dropPendingDeltas();
        return;
      }
      const batch = takePendingDeltas();
      if (batch.length === 0) return;
      setState((current) => ({
        ...current,
        events: mergeManagedEvents(current.events, batch, itemPagesRef.current),
      }));
    };

    const scheduleDeltaFlush = () => {
      if (cancelDeltaFlush || abort.signal.aborted) return;
      if (typeof requestAnimationFrame === 'function' && !isDocumentHidden()) {
        const frameId = requestAnimationFrame(() => {
          cancelDeltaFlush = undefined;
          flushPendingDeltas();
        });
        cancelDeltaFlush = () => {
          if (typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(frameId);
          }
        };
      } else {
        const timerId = setTimeout(() => {
          cancelDeltaFlush = undefined;
          flushPendingDeltas();
        }, DELTA_FLUSH_FALLBACK_MS);
        cancelDeltaFlush = () => clearTimeout(timerId);
      }
    };

    const onDeltaVisibilityChange = () => {
      if (abort.signal.aborted) return;
      if (pendingDeltas.length > 0) {
        flushPendingDeltas();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onDeltaVisibilityChange);
    }
    flushPendingDeltasRef.current = flushPendingDeltas;

    let streamConnected = false;
    let streamStalled = false;
    let streamNeedsReconnectRefresh = false;
    let pollRefreshPending = false;
    let reschedulePoll: (() => void) | undefined;
    let wakePollNow: (() => void) | undefined;

    const triggerSummaryPollNow = () => {
      if (abort.signal.aborted) return;
      if (wakePollNow) {
        wakePollNow();
      } else {
        pollRefreshPending = true;
      }
    };

    const markStreamConnected = () => {
      if (abort.signal.aborted) return;
      const wasConnected = streamConnected;
      streamConnected = true;
      if (streamNeedsReconnectRefresh) {
        streamNeedsReconnectRefresh = false;
        triggerSummaryPollNow();
      } else if (!wasConnected) {
        reschedulePoll?.();
      }
    };

    const waitForNextSummaryPoll = (failures: number): Promise<void> => {
      if (abort.signal.aborted) return Promise.resolve();
      const failureDelay =
        failures > 0 ? failureRetryDelayMs(failures) : undefined;
      return new Promise((resolve) => {
        const startedAt = Date.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let sawHidden = isDocumentHidden();
        let settled = false;

        const targetDelay = () =>
          failureDelay !== undefined
            ? failureDelay
            : streamConnected && !streamStalled
              ? CONNECTED_SUMMARY_POLL_DELAY_MS
              : BASE_RETRY_DELAY_MS;

        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          timer = undefined;
          reschedulePoll = undefined;
          wakePollNow = undefined;
          if (typeof document !== 'undefined') {
            document.removeEventListener(
              'visibilitychange',
              onPollVisibilityChange,
            );
          }
          abort.signal.removeEventListener('abort', finish);
          resolve();
        };

        const armTimer = () => {
          clearTimeout(timer);
          timer = undefined;
          if (settled || abort.signal.aborted || isDocumentHidden()) return;
          const remaining = Math.max(0, startedAt + targetDelay() - Date.now());
          timer = setTimeout(finish, remaining);
        };

        const onPollVisibilityChange = () => {
          if (settled || abort.signal.aborted) return;
          if (isDocumentHidden()) {
            sawHidden = true;
            clearTimeout(timer);
            timer = undefined;
          } else if (sawHidden) {
            finish();
          } else {
            armTimer();
          }
        };

        reschedulePoll = armTimer;
        wakePollNow = () => {
          if (settled || abort.signal.aborted) return;
          if (isDocumentHidden()) {
            sawHidden = true;
          } else {
            finish();
          }
        };

        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onPollVisibilityChange);
        }
        abort.signal.addEventListener('abort', finish, { once: true });
        if (pollRefreshPending) {
          pollRefreshPending = false;
          wakePollNow();
          return;
        }
        armTimer();
      });
    };
    const update = (change: Partial<ManagedSessionState>) => {
      if (abort.signal.aborted) return;
      setState((current) => ({ ...current, ...change }));
    };
    const record = (leg: SignalLeg, error: unknown, final: boolean) => {
      if (abort.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      if (leg === 'stream' && final) streamVerdictMessageRef.current = message;
      activeSignalsRef.current.add(leg);
      setState((current) => {
        const previous = current.signals?.[leg];
        // A standing terminal verdict leaves only through retire(): a
        // weaker later failure on the same leg must not downgrade it.
        if (previous?.final && !final) return current;
        // A repeat of the same terminal answer is not fresh evidence:
        // re-stamping it with a fresh seq would let this leg suppress a
        // newer record another leg just booked.
        if (previous?.final && final && previous.message === message)
          return current;
        // A stall warning leaves only through a terminal verdict or an
        // advancing stream (retire): a weaker transient would strip the
        // stall flag, and the next clean pass would expire it without the
        // stream ever advancing. The stall's own re-assertion is such a
        // weaker write — the standing record already carries the flag.
        if (previous?.stall && !final) return current;
        return {
          ...current,
          // Every recorded failure is also the end of any in-flight read;
          // the success paths clear the flag on theirs.
          loading: false,
          signals: {
            ...(current.signals ?? {}),
            [leg]: {
              leg,
              message,
              final,
              authFailure:
                isAuthFailure(error) || Boolean(previous?.authFailure),
              seq: ++seqRef.current,
              stall: error instanceof StreamStallError,
            },
          },
        };
      });
    };
    const fail = (leg: SignalLeg, error: unknown) => record(leg, error, false);
    const stop = (leg: SignalLeg, error: unknown) => record(leg, error, true);
    // A terminal (definite 4xx) answer: record it transiently, and as a
    // final verdict when it is one — never terminal because a different
    // endpoint also failed.
    const failed = (error: unknown, leg: SignalLeg): boolean => {
      fail(leg, error);
      if (!isTerminalAnswer(error)) return false;
      stop(leg, error);
      return true;
    };
    // A successful read retires its own leg's records; a session-leg
    // success also restarts loops that ended terminally.
    const retire = (leg: SignalLeg) => {
      if (abort.signal.aborted) return;
      if (leg === 'stream') streamVerdictMessageRef.current = undefined;
      // Past the re-arm bound the ended loops run again only on the
      // slowest rung — the poll keeps the summary live and reload() is the
      // immediate way back — so in between the standing verdict must
      // survive the poll's successes: deleting it would paint a
      // healthy-looking empty session with no alert.
      const budgetSpent =
        leg === 'session' &&
        endedRef.current &&
        rearmRef.current >= MAX_SESSION_REARMS &&
        Date.now() - rearmAtRef.current < MAX_RETRY_DELAY_MS;
      if (!budgetSpent && activeSignalsRef.current.has(leg)) {
        activeSignalsRef.current.delete(leg);
        setState((current) => {
          if (!current.signals?.[leg]) return current;
          const signals = { ...current.signals };
          delete signals[leg];
          return { ...current, signals };
        });
      }
      if (leg === 'session' && endedRef.current && !budgetSpent) {
        endedRef.current = false;
        rearmRef.current += 1;
        rearmAtRef.current = Date.now();
        setRevision((value) => value + 1);
      }
    };
    // A terminal record expires only on its own leg's success evidence;
    // transient records on that leg are left alone.
    const expireFinal = (leg: SignalLeg) => {
      if (abort.signal.aborted) return;
      if (leg === 'stream') streamVerdictMessageRef.current = undefined;
      if (!activeSignalsRef.current.has(leg)) return;
      setState((current) => {
        if (!current.signals?.[leg]?.final) return current;
        const signals = { ...current.signals };
        delete signals[leg];
        return { ...current, signals };
      });
    };
    // An error-free answer is the leg's own success evidence and expires
    // whatever the leg had standing, terminal or transient — except the
    // stall warning, which describes exactly that condition and so leaves
    // only through an advancing stream (retire).
    const expireAnswered = (leg: SignalLeg) => {
      if (abort.signal.aborted) return;
      if (leg === 'stream') streamVerdictMessageRef.current = undefined;
      if (!activeSignalsRef.current.has(leg)) return;
      setState((current) => {
        const entry = current.signals?.[leg];
        if (!entry || entry.stall) return current;
        const signals = { ...current.signals };
        delete signals[leg];
        return { ...current, signals };
      });
    };
    const expireTransient = (leg: SignalLeg) => {
      if (abort.signal.aborted) return;
      if (!activeSignalsRef.current.has(leg)) return;
      setState((current) => {
        const entry = current.signals?.[leg];
        if (!entry || entry.final || entry.stall) return current;
        const signals = { ...current.signals };
        delete signals[leg];
        return { ...current, signals };
      });
    };
    const snapshot = async (preserveLoadedPages: boolean) => {
      // Settle both legs first, then classify the session leg's own answer
      // before the transcript leg's: whether the bootstrap terminates for a
      // gone session is decided by the answer, not by response ordering.
      const [sessionRead, transcriptRead] = await Promise.allSettled([
        readSummary(sessionId, opts),
        provider
          .getTranscript(sessionId, { ...opts, limit: 100 })
          .then((page) => {
            // Item snapshots advance the stream cursor past session-level
            // context changes that aren't included in the turn events.
            if (!abort.signal.aborted)
              observeEnvironmentChange(
                page.events,
                page.history === 'items' ? page.lastEventId : 0,
              );
            return page;
          }),
      ]);
      if (sessionRead.status === 'rejected') {
        // A fulfilled transcript read is that leg's own success evidence:
        // retire its stale verdict before the throw discards the read.
        // When both reads reject and the session leg is transient the
        // bootstrap retries, so the transcript leg's own answer is
        // recorded before the throw discards it — a definite transcript
        // answer would otherwise wait for a resync in which the session
        // read happens to succeed. A terminal session answer owns the
        // display, so that case books nothing here.
        if (transcriptRead.status === 'fulfilled') retire('transcript');
        else if (!isTerminalAnswer(sessionRead.reason))
          failed(transcriptRead.reason, 'transcript');
        throw new SnapshotLegError('session', sessionRead.reason);
      }
      if (transcriptRead.status === 'rejected') {
        // Symmetric with the branch above: a fulfilled session read is that
        // leg's own success evidence, so retire its stale verdict before
        // the throw discards the read.
        retire('session');
        throw new SnapshotLegError('transcript', transcriptRead.reason);
      }
      const transcript = transcriptRead.value;
      if (abort.signal.aborted) return transcript.lastEventId;
      const retained = acceptSummaryRead(sessionRead.value);
      const summary = retained.summary;
      const incoming = sessionRead.value.summary;
      if (
        transcript.history === 'items' &&
        incoming.workerEnvironment &&
        incoming.lastSequence !== undefined &&
        incoming.lastSequence < transcript.lastEventId &&
        !summary.workerEnvironment
      )
        triggerSummaryPollNow();
      const summaryRequestSeq = retained.requestSeq;
      const summaryTurnConflict = retained.turnConflict;
      itemPagesRef.current = transcript.history === 'items';
      itemCoverageRef.current.clear();
      if (itemPagesRef.current)
        rememberItemCoverage(itemCoverageRef.current, transcript);
      if (preserveLoadedPages && transcript.history === 'items') {
        cursorRef.current = transcript.olderCursor;
        pagedRef.current = false;
        exhaustedRef.current = false;
        pagedHeadRef.current = undefined;
        setState((current) => ({
          ...current,
          summary,
          summaryRequestSeq,
          summaryTurnConflict,
          events: mergeManagedEvents(
            current.events.filter(
              (event) =>
                event.id > transcript.lastEventId &&
                event.assembledFromItem !== true,
            ),
            transcript.events,
            true,
          ),
          olderCursor: transcript.olderCursor,
          loading: false,
        }));
        retire('session');
        retire('transcript');
        return transcript.lastEventId;
      }
      if (preserveLoadedPages) {
        // The stream never replays events at or below the snapshot head,
        // so the snapshot is the sole authority for that range (assumed
        // contiguous from its first event): a live event missing from it
        // was superseded server-side (e.g. deltas assembled into an item)
        // and must not survive the merge as a duplicate. An empty snapshot
        // asserts nothing about content, so keep everything, cursor
        // included.
        const firstId = transcript.events.reduce<number | undefined>(
          (min, event) =>
            min === undefined || event.id < min ? event.id : min,
          undefined,
        );
        const empty = firstId === undefined;
        // A non-empty snapshot without an older cursor already carries the
        // full history: nothing is left to page, and a stale paging cursor
        // would re-fetch raw events the snapshot has since assembled into
        // items, duplicating them.
        const fullHistory = !empty && transcript.olderCursor === undefined;
        // The paged region abuts the window exactly when its top edge is
        // adjacent to it; only then may it stay — a retained region across
        // a hole would render two unrelated delta runs as one bubble.
        const contiguous =
          firstId !== undefined &&
          pagedHeadRef.current !== undefined &&
          pagedHeadRef.current >= firstId - 1;
        // The cursor must fetch below the oldest retained event; one
        // decision feeds both the fetch gate (cursorRef) and the affordance
        // (state.olderCursor). On a hole the window's own cursor is adopted
        // so the user can page the hole back.
        let nextCursor: string | undefined;
        if (fullHistory) {
          nextCursor = undefined;
          // The full history is already shown; a later raw-page gap can
          // re-open paging, so exhaustion does not survive.
          exhaustedRef.current = false;
        } else if (empty) nextCursor = cursorRef.current;
        else if (!pagedRef.current) nextCursor = transcript.olderCursor;
        else if (!contiguous) {
          // The hole is content exhaustion never covered: adopt the
          // window's cursor and let exhaustion re-derive from re-paging.
          nextCursor = transcript.olderCursor;
          exhaustedRef.current = false;
        } else if (!exhaustedRef.current)
          nextCursor = cursorRef.current ?? transcript.olderCursor;
        else nextCursor = cursorRef.current;
        cursorRef.current = nextCursor;
        setState((current) => {
          const kept = empty
            ? current.events
            : current.events.filter((event) => {
                if (event.id > transcript.lastEventId) return true;
                if (event.id >= firstId) return false;
                // Older than the window: only events the user paged in
                // survive, only while the paged region abuts the window,
                // and item projections never do — the raw originals are
                // what the server stands behind after a retraction.
                return (
                  pagedRef.current &&
                  contiguous &&
                  event.id <= (pagedHeadRef.current ?? -1) &&
                  event.assembledFromItem !== true
                );
              });
          return {
            ...current,
            summary,
            summaryRequestSeq,
            summaryTurnConflict,
            events: mergeManagedEvents(kept, transcript.events),
            olderCursor: nextCursor,
            loading: false,
          };
        });
        retire('session');
        retire('transcript');
      } else {
        dropPendingDeltas();
        cursorRef.current = transcript.olderCursor;
        update({
          summary,
          summaryRequestSeq,
          summaryTurnConflict,
          events: transcript.events,
          olderCursor: transcript.olderCursor,
          loading: false,
        });
        retire('session');
        retire('transcript');
      }
      return transcript.lastEventId;
    };
    void (async () => {
      let lastEventId: number | undefined;
      let failures = 0;
      while (!abort.signal.aborted && lastEventId === undefined) {
        try {
          lastEventId = await snapshot(false);
          failures = 0;
        } catch (error) {
          // The transcript leg being definitively gone says nothing about
          // the session: record it stickily but keep retrying so the
          // stream starts as soon as the read recovers.
          if (error instanceof SnapshotLegError && error.leg === 'transcript') {
            failed(error, 'transcript');
          } else if (failed(error, 'session')) {
            // This shared ref outlives the run: guard it even though the
            // record() writes above are abort-guarded internally.
            if (abort.signal.aborted) return;
            endedRef.current = true;
            return;
          }
          await pause(abort.signal, failureRetryDelayMs(failures++));
        }
      }
      if (lastEventId === undefined || abort.signal.aborted) return;
      // A completed bootstrap certifies the session: the re-arm budget
      // starts over.
      rearmRef.current = 0;
      // The durable snapshot read has its own health: the stream can keep
      // delivering while it fails, so it climbs its own ladder instead of
      // being charged to (and zeroed by) the stream's counter.
      let snapshotFailures = 0;
      let gapStalls = 0;
      while (!abort.signal.aborted) {
        let gap = false;
        let delayMs = 0;
        let delivered = false;
        let alive = false;
        let proofOfLifePassed = false;
        // Captured when the proof-of-life timer below fires: the expiry it
        // accompanies stands only if the attempt goes on to answer
        // error-free, so a throw restores the verdict.
        let expiredVerdictMessage: string | undefined;
        const connectedAt = Date.now();
        // The same duration that certifies a connection for the backoff
        // ladder below (a throw before it stretches the rung) also
        // certifies the stream leg itself — provided the attempt actually
        // answered. An open-but-silent connection is no answer, so the
        // expiry is gated on a delivered frame (a replay counts: delivered
        // is set before the replay guard) or a heartbeat (onAlive below).
        // A failed attempt is no answer either: the catch below restores a
        // verdict this removed — unless a heartbeat or a late frame
        // certified the connection, no matter how it later ends.
        const proofOfLife = setTimeout(() => {
          proofOfLifePassed = true;
          // An attempt that answered nothing expires nothing, so it must
          // arm nothing: captured here, the catch below would re-stamp a
          // verdict that was never removed, and the fresh seq would
          // suppress another leg's newer record.
          if (!delivered && !alive) return;
          // Capture from the mirror synchronously: the state update runs
          // at React's flush, which an attempt failing right after the
          // expiry would beat to the catch. A heartbeat-certified attempt
          // keeps nothing armed: what it expires must never come back from
          // that connection's later failure.
          if (!alive) expiredVerdictMessage = streamVerdictMessageRef.current;
          expireAnswered('stream');
        }, BASE_RETRY_DELAY_MS);
        try {
          try {
            for await (const event of provider.subscribeEvents(sessionId, {
              ...opts,
              lastEventId,
              onEstablished: () => {
                // Establishment certifies the connection, not the data path:
                // it may release a transient failure, never a terminal
                // verdict or a stall.
                expireTransient('stream');
                markStreamConnected();
              },
              // A heartbeat is the attempt answering when an idle Session
              // delivers no frame: it certifies the stream the same way, so
              // it lands the expiry the proof-of-life point was holding.
              onAlive: () => {
                // A heartbeat certifies the connection, not the data path:
                // it must not reset the reconnect ladder, and an expiry it
                // lands is never restored by this connection's later drop.
                alive = true;
                expiredVerdictMessage = undefined;
                if (proofOfLifePassed) expireAnswered('stream');
                markStreamConnected();
              },
            })) {
              if (abort.signal.aborted) return;
              delivered = true;
              // A frame landing past the proof-of-life point is the attempt
              // answering: land the expiry the point was holding — the
              // replay guard below must not swallow it (a replay counts).
              // Like a heartbeat, an expiry landed here is never restored
              // by this connection's later drop.
              if (proofOfLifePassed) {
                expiredVerdictMessage = undefined;
                expireAnswered('stream');
              }
              if (event.type === 'stream_gap') {
                gap = true;
                break;
              }
              if (event.id <= lastEventId) continue;
              lastEventId = event.id;
              gapStalls = 0;
              if (streamStalled) {
                streamStalled = false;
                reschedulePoll?.();
              }
              // A genuinely new frame is the stream certifying itself: it
              // retires the stream leg's records, and the live delivery
              // refutes whatever the transcript leg had standing. Replays and
              // gap frames do not count — only data the loop had not seen
              // before does.
              expiredVerdictMessage = undefined;
              retire('stream');
              retire('transcript');
              const projectedThrough =
                itemCoverageRef.current.get(itemId(event) ?? '') ?? -1;
              const shouldAppend =
                !itemPagesRef.current ||
                !itemContent(event) ||
                event.id > projectedThrough;
              if (isDeltaEvent(event)) {
                if (shouldAppend) {
                  pendingDeltas.push(event);
                  scheduleDeltaFlush();
                }
              } else {
                const buffered = takePendingDeltas();
                const batch = shouldAppend ? [...buffered, event] : buffered;
                if (batch.length > 0) {
                  setState((current) => ({
                    ...current,
                    events: mergeManagedEvents(
                      current.events,
                      batch,
                      itemPagesRef.current,
                    ),
                  }));
                }
              }
              if (invalidatesEnvironment(event)) {
                environmentGeneration.current++;
                observeEnvironmentChange([event]);
              }
              if (event.type === 'artifact_changed') {
                setDeliverablesVersion((current) => current + 1);
              }
              if (
                event.type === 'context_changed' ||
                (provider.recovery &&
                  [
                    'completed',
                    'cancelled',
                    'failed',
                    'runtime_released',
                  ].includes(event.type)) ||
                (streamConnected &&
                  [
                    'accepted',
                    'completed',
                    'cancelled',
                    'failed',
                    'runtime_released',
                  ].includes(event.type))
              ) {
                void refreshSummary().catch((error: unknown) =>
                  failed(error, 'session'),
                );
              }
            }
          } finally {
            const wasConnected = streamConnected;
            streamConnected = false;
            if (wasConnected) {
              reschedulePoll?.();
            }
            flushPendingDeltas();
          }
          if (gap) {
            try {
              const head = await snapshot(true);
              setDeliverablesVersion((current) => current + 1);
              snapshotFailures = 0;
              if (head > lastEventId) {
                lastEventId = head;
                gapStalls = 0;
                if (streamStalled) {
                  streamStalled = false;
                  reschedulePoll?.();
                }
                retire('stream');
              } else {
                // A resync that cannot advance the cursor replays its
                // trigger identically: slow to the normal cadence, and
                // after a few stalls surface an error instead of spinning.
                // The stream answered and the durable read fulfilled, so a
                // terminal stream verdict cannot survive it — expire it
                // first, or the monotonicity guard would block the stall
                // warning below too. The stall record lives in the stream
                // leg's own slot, so re-asserting on every stall keeps the
                // banner up for the whole stall, and a resync that advances
                // the cursor retires it.
                expireFinal('stream');
                gapStalls += 1;
                delayMs = BASE_RETRY_DELAY_MS;
                if (gapStalls >= 3) {
                  streamStalled = true;
                  reschedulePoll?.();
                  failed(
                    new StreamStallError(
                      'Managed Agent event stream is not advancing; retrying',
                    ),
                    'stream',
                  );
                }
              }
            } catch (error) {
              // A definite-4xx snapshot is recorded but must not kill a
              // live stream: the gap simply re-detects and the read climbs
              // its own ladder.
              streamNeedsReconnectRefresh = true;
              failed(
                error,
                error instanceof SnapshotLegError ? error.leg : 'session',
              );
              delayMs = failureRetryDelayMs(snapshotFailures++);
            }
          } else if (!abort.signal.aborted) {
            // An error-free completion is the stream leg's own success
            // evidence even when it carried nothing new: a standing
            // verdict or a transient failure on the leg cannot survive it.
            expireAnswered('stream');
            // Same policy as the gap branch: a definite answer from a
            // routine summary read is recorded, never a kill for a stream
            // that is otherwise healthy; its success retires session-leg
            // verdicts.
            try {
              const retained = acceptSummaryRead(
                await readSummary(sessionId, opts),
              );
              update({
                summary: retained.summary,
                summaryRequestSeq: retained.requestSeq,
                summaryTurnConflict: retained.turnConflict,
              });
              retire('session');
            } catch (error) {
              streamNeedsReconnectRefresh = true;
              failed(error, 'session');
            }
            delayMs = BASE_RETRY_DELAY_MS;
          }
          failures = 0;
        } catch (error) {
          streamNeedsReconnectRefresh = true;
          // A failed attempt is not the success the proof-of-life timer
          // credited: restore a terminal verdict it removed while the
          // attempt was still failing, so the weaker write below meets the
          // monotonicity guard and cannot permanently replace it.
          if (expiredVerdictMessage !== undefined) {
            stop('stream', expiredVerdictMessage);
            expiredVerdictMessage = undefined;
          }
          // The event log's own answer is a stream-leg verdict and is
          // recorded rather than killing the loop outright: reconnects keep
          // coming on the ladder, and an advancing resync retires it.
          failed(error, 'stream');
          // Any delivered frame, or a connection that simply lived long
          // enough, proves the path healthy; only back-to-back failures
          // with nothing delivered should stretch the ladder.
          if (delivered || Date.now() - connectedAt >= BASE_RETRY_DELAY_MS)
            failures = 0;
          delayMs = failureRetryDelayMs(failures++);
        } finally {
          clearTimeout(proofOfLife);
        }
        await pause(abort.signal, delayMs);
      }
    })();
    void (async () => {
      let failures = 0;
      while (!abort.signal.aborted) {
        await waitForNextSummaryPoll(failures);
        if (abort.signal.aborted) return;
        try {
          const retained = acceptSummaryRead(
            await readSummary(sessionId, opts),
          );
          update({
            summary: retained.summary,
            summaryRequestSeq: retained.requestSeq,
            summaryTurnConflict: retained.turnConflict,
          });
          retire('session');
          failures = 0;
        } catch (error) {
          // A definite answer is recorded (sticky through fail/stop) but
          // keeps this loop alive on its ladder: the summary that froze a
          // genuinely dead session stays retired only while no read ever
          // succeeds again, and a daemon restart or proxy blip heals.
          failed(error, 'session');
          failures++;
        }
      }
    })();
    return () => {
      abort.abort();
      dropPendingDeltas();
      flushPendingDeltasRef.current = undefined;
      if (typeof document !== 'undefined') {
        document.removeEventListener(
          'visibilitychange',
          onDeltaVisibilityChange,
        );
      }
    };
  }, [
    provider,
    clientId,
    sessionId,
    revision,
    acceptSummaryRead,
    readSummary,
    refreshSummary,
  ]);

  const loadOlder = useCallback(async () => {
    const abort = lifetime.current;
    const before = cursorRef.current;
    if (!abort || abort.signal.aborted || !sessionId || !before || loadingOlder)
      return;
    setLoadingOlder(true);
    const fetchPage = async (
      cursor: string,
      allowRetry: boolean,
    ): Promise<void> => {
      try {
        const page = await provider.getTranscript(sessionId, {
          clientId,
          before: cursor,
          limit: 100,
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        // A gap resync moved the cursor while this fetch was in flight. If
        // it cleared the cursor (full-history snapshot), the page carries
        // raw events the snapshot has since assembled into items — merging
        // it would duplicate them, so discard it. If it merely slid forward
        // (a windowed gap), retry once on the new cursor instead of
        // swallowing the click.
        if (cursorRef.current !== cursor) {
          const moved = cursorRef.current;
          if (moved !== undefined && allowRetry) return fetchPage(moved, false);
          return;
        }
        cursorRef.current = page.olderCursor;
        if (page.history === 'items')
          rememberItemCoverage(itemCoverageRef.current, page);
        flushPendingDeltasRef.current?.();
        pagedRef.current = true;
        exhaustedRef.current = page.olderCursor === undefined;
        if (page.events.length > 0)
          pagedHeadRef.current = Math.max(
            pagedHeadRef.current ?? 0,
            ...page.events.map((event) => event.id),
          );
        // The fresh page wins over local copies on a shared id: the server
        // may have corrected (e.g. retracted) the text since.
        activeSignalsRef.current.delete('transcript');
        setState((current) => ({
          ...current,
          events: mergeManagedEvents(
            page.history === 'items'
              ? withoutReplacedItemEvents(current.events, page)
              : current.events,
            page.events,
            page.history === 'items',
          ),
          olderCursor: page.olderCursor,
          ...(current.signals?.transcript
            ? {
                signals: (() => {
                  const rest = { ...current.signals };
                  delete rest.transcript;
                  return rest;
                })(),
              }
            : {}),
        }));
      } catch (error) {
        if (abort.signal.aborted) return;
        if (cursorRef.current !== cursor) {
          // The cursor moved mid-flight (a gap resync): retry once on the
          // new cursor rather than swallowing the click silently.
          const moved = cursorRef.current;
          if (moved !== undefined && allowRetry) return fetchPage(moved, false);
          return;
        }
        // A failed click is a transcript-leg read failing; record it on
        // that leg with the monotonicity guard the effect's record()
        // applies (this callback lives outside the effect closure, so it
        // mirrors the guarded write rather than calling it). A click stays
        // transient even on a definite 4xx: it is one-off evidence with no
        // ladder asking again to confirm terminality — a genuinely gone
        // session is certified by the poll loop, while a failover 404 on a
        // live session must not stick as a terminal verdict. The guard
        // still keeps anything weaker from downgrading a standing one, and
        // the next page or resync success retires it.
        const message = error instanceof Error ? error.message : String(error);
        activeSignalsRef.current.add('transcript');
        setState((current) => {
          if (current.signals?.transcript?.final) return current;
          return {
            ...current,
            signals: {
              ...(current.signals ?? {}),
              transcript: {
                leg: 'transcript',
                message,
                final: false,
                seq: ++seqRef.current,
              },
            },
          };
        });
      }
    };
    try {
      await fetchPage(before, true);
    } finally {
      if (!abort.signal.aborted) setLoadingOlder(false);
    }
  }, [provider, clientId, sessionId, loadingOlder]);
  const reload = useCallback(() => {
    setRevision((current) => current + 1);
    setDeliverablesVersion((current) => current + 1);
  }, []);
  const markSessionClosed = useCallback(() => {
    const current = summaryRef.current;
    if (!current) return;
    environmentGeneration.current++;
    const closed: ManagedAgentSessionSummary = {
      ...current,
      workerEnvironment: undefined,
      lifecycleStatus: 'closed',
      capabilities: {
        ...current.capabilities,
        canSend: false,
        canCancel: false,
      },
      recovery: {
        state: 'operator_required',
        reasonCode: 'session_not_active',
        turnId: current.recovery?.turnId ?? current.activeTurnId,
        nextTurnAllowed: false,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: true,
        },
      },
    };
    summaryRef.current = closed;
    summaryTurnConflictRef.current = false;
    setState((state) =>
      state.summary?.sessionId === current.sessionId
        ? { ...state, summary: closed, summaryTurnConflict: false }
        : state,
    );
  }, []);
  const visible =
    state.sessionId === sessionId
      ? state
      : {
          events: [],
          loading: Boolean(sessionId),
          summaryRequestSeq: undefined,
          summaryTurnConflict: false,
        };
  const entries = Object.values(visible.signals ?? {});
  // The displayed sticky is the standing verdict of the most specific
  // authority that currently has one: a blip on a less specific leg never
  // displaces it — it leaves only when its own leg heals (or a more
  // specific authority also goes terminal).
  const standing = (['stream', 'transcript', 'session'] as const)
    .map((leg) => entries.find((entry) => entry.final && entry.leg === leg))
    .find((entry) => entry !== undefined);
  // Between live records the newest booking wins the field: the latest
  // failure is the freshest evidence of what is broken, and a healed leg's
  // record is deleted outright rather than merely outranked.
  const newest = entries.sort((a, b) => b.seq - a.seq)[0];
  return {
    ...visible,
    deliverablesVersion,
    stoppedReason: standing?.message,
    stoppedLeg: standing?.leg,
    error: newest?.final ? undefined : newest?.message,
    loadingOlder,
    loadOlder,
    reload,
    refreshSummary,
    applyTitle,
    applyPrs,
    markSessionClosed,
    getLatestSummaryRequestSeq,
    // A refresh can resume before React commits the matching conflict state.
    summaryTurnConflictRef,
  };
}
