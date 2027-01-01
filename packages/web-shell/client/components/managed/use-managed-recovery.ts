import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionRecovery,
} from './managed-agent-provider';
import type { ManagedRequestClock } from './use-managed-session';

const RECOVERY_POLL_MS = 5_000;
const RECOVERY_POLL_MAX_MS = 30_000;

type RecoveryScope = 'uninitialized' | 'no-turn' | 'closed' | `turn:${string}`;

function turnScope(turnId: string | undefined): RecoveryScope {
  return turnId === undefined ? 'no-turn' : `turn:${turnId}`;
}

function summaryScopeFor(
  summary: ManagedAgentSessionSummary | undefined,
  previous: RecoveryScope,
): RecoveryScope {
  if (!summary) return previous;
  if (
    summary.lifecycleStatus === 'closed' ||
    summary.recovery?.reasonCode === 'session_not_active'
  )
    return 'closed';
  const activeTurnId = summary.activeTurnId;
  const recoveryTurnId = summary.recovery?.turnId;
  if (previous.startsWith('turn:')) {
    const previousTurnId = previous.slice('turn:'.length);
    if (activeTurnId !== undefined && activeTurnId !== previousTurnId)
      return turnScope(activeTurnId);
    if (recoveryTurnId !== undefined && recoveryTurnId !== previousTurnId)
      return turnScope(recoveryTurnId);
  }
  return turnScope(activeTurnId ?? recoveryTurnId);
}

function queryScopeFor(recovery: ManagedSessionRecovery): RecoveryScope {
  return recovery.reasonCode === 'session_not_active'
    ? 'closed'
    : turnScope(recovery.turnId);
}

interface SummaryStamp {
  readonly updatedAt: number;
  readonly lastSequence?: number;
}

function summaryStampIsNewer(
  summary: ManagedAgentSessionSummary,
  previous: SummaryStamp | undefined,
): boolean {
  if (!previous) return false;
  if (summary.updatedAt !== previous.updatedAt)
    return summary.updatedAt > previous.updatedAt;
  return (
    summary.lastSequence !== undefined &&
    previous.lastSequence !== undefined &&
    summary.lastSequence > previous.lastSequence
  );
}

interface ActionAvailabilityBlock {
  readonly summaryRevision: number;
  readonly requestSeq: number;
}

function withoutConfirmReattach(
  recovery: ManagedSessionRecovery | undefined,
): ManagedSessionRecovery | undefined {
  if (!recovery?.actions?.confirmReattach) return recovery;
  return {
    ...recovery,
    actions: { ...recovery.actions, confirmReattach: false },
  };
}

function gateConfirmReattach(
  recovery: ManagedSessionRecovery | undefined,
  requestSeq: number | undefined,
  floor: number,
): ManagedSessionRecovery | undefined {
  if (
    recovery?.actions?.confirmReattach &&
    requestSeq !== undefined &&
    requestSeq <= floor
  ) {
    return withoutConfirmReattach(recovery);
  }
  return recovery;
}

export function useManagedRecovery(
  provider: ManagedAgentProvider,
  clientId: string,
  summary: ManagedAgentSessionSummary | undefined,
  interactive: boolean,
  refreshSummary: () => Promise<ManagedAgentSessionSummary | undefined>,
  summaryRequestSeq?: number,
  requestClock?: ManagedRequestClock,
  turnConflictRef?: RefObject<boolean>,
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
  const sessionId = summary?.sessionId;
  const key = JSON.stringify([provider.storageKey, sessionId]);
  const [snapshot, setSnapshot] = useState<{
    key: string;
    value?: ManagedSessionRecovery;
    error?: string;
  }>({ key });
  const [pending, setPending] = useState(false);
  const [actionBlock, setActionBlock] = useState<
    ActionAvailabilityBlock | undefined
  >();
  const actionBlockRef = useRef<ActionAvailabilityBlock | undefined>(undefined);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const refreshRef = useRef(refreshSummary);
  refreshRef.current = refreshSummary;
  const currentValue = useRef<ManagedSessionRecovery | undefined>(undefined);
  // canSend from the summary that produced the verdict the hook trusts; a held
  // verdict must not follow the raw summary's recovery-derived send gate.
  const trustedCanSend = useRef<boolean | undefined>(undefined);
  const stableReads = useRef(0);
  const suppressed = useRef<{ turnId?: string; count: number }>({
    count: 0,
  });
  const summaryRef = useRef(summary);
  summaryRef.current = summary;
  const hasSummaryRequestSeq = summaryRequestSeq !== undefined;
  const summaryRevisionRef = useRef(0);
  const lastSummaryRef = useRef<ManagedAgentSessionSummary | undefined>(
    summary,
  );
  if (lastSummaryRef.current !== summary) {
    lastSummaryRef.current = summary;
    summaryRevisionRef.current += 1;
  }
  const latestAcceptedOrderRef = useRef(0);
  const latestAcceptedScopeRef = useRef<RecoveryScope>('uninitialized');
  const latestAcceptedSourceRef = useRef<'summary' | 'query' | undefined>(
    undefined,
  );
  const lastAppliedSummaryStampRef = useRef<SummaryStamp | undefined>(
    undefined,
  );
  const latestIssuedQuerySeqRef = useRef(0);
  const confirmActionFloorRef = useRef(0);
  // A held verdict keeps the gate of the read that produced it. Before any
  // read is trusted there is no held gate, so the summary's own gate applies.
  const trustedCanSendDefault = summary?.capabilities.canSend;
  const value = snapshot.key === key ? snapshot.value : undefined;
  currentValue.current = value;

  const clearActionBlock = useCallback(() => {
    if (!actionBlockRef.current) return;
    actionBlockRef.current = undefined;
    setActionBlock(undefined);
  }, []);
  const blockActionsThrough = useCallback((blockSeq: number) => {
    latestAcceptedOrderRef.current = Math.max(
      latestAcceptedOrderRef.current,
      blockSeq,
    );
    confirmActionFloorRef.current = Math.max(
      confirmActionFloorRef.current,
      blockSeq,
    );
    const block: ActionAvailabilityBlock = {
      summaryRevision: summaryRevisionRef.current,
      requestSeq: blockSeq,
    };
    actionBlockRef.current = block;
    setActionBlock(block);
  }, []);
  const invalidateActions = useCallback(() => {
    blockActionsThrough(clock.latest());
  }, [blockActionsThrough, clock]);
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    stableReads.current = 0;
    suppressed.current = { count: 0 };
    trustedCanSend.current = undefined;
    actionBlockRef.current = undefined;
    setActionBlock(undefined);
    latestAcceptedOrderRef.current = 0;
    latestAcceptedScopeRef.current = 'uninitialized';
    latestAcceptedSourceRef.current = undefined;
    lastAppliedSummaryStampRef.current = undefined;
    latestIssuedQuerySeqRef.current = 0;
    confirmActionFloorRef.current = 0;
    setPending(false);
    setSnapshot({ key });
    return () => abort.abort();
  }, [provider, key]);

  const publish = useCallback(
    (next?: ManagedSessionRecovery) => {
      const previous = currentValue.current;
      if (previous !== next) {
        stableReads.current =
          previous?.state === next?.state &&
          previous?.reasonCode === next?.reasonCode
            ? stableReads.current + 1
            : 0;
      }
      currentValue.current = next;
      setSnapshot((current) => ({
        ...(current.key === key ? current : { key }),
        value: next,
        // A confirmed read supersedes an earlier failed one: keeping the
        // failure would report a stale refusal for the rest of the Session,
        // even when the verdict itself did not change.
        error: undefined,
      }));
      return previous;
    },
    [key],
  );

  const publishHeld = useCallback(
    (next?: ManagedSessionRecovery) => {
      if (next === currentValue.current) return;
      currentValue.current = next;
      setSnapshot((current) => ({
        ...(current.key === key ? current : { key }),
        value: next,
      }));
    },
    [key],
  );

  const invalidateIfLatestQueryLacksConfirmation = useCallback(
    (querySeq: number, next: ManagedSessionRecovery) => {
      if (!hasSummaryRequestSeq) return;
      if (next.actions?.confirmReattach === true) return;
      if (querySeq !== latestIssuedQuerySeqRef.current) return;
      // A query can only withdraw offers through its own read. A later
      // summary may already be in flight when the query returns.
      blockActionsThrough(querySeq);
    },
    [blockActionsThrough, hasSummaryRequestSeq],
  );

  const markSessionEnded = useCallback(() => {
    const turnId =
      currentValue.current?.turnId ?? summaryRef.current?.activeTurnId;
    const closed: ManagedSessionRecovery = {
      state: 'operator_required',
      reasonCode: 'session_not_active',
      ...(turnId !== undefined ? { turnId } : {}),
      nextTurnAllowed: false,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: true,
      },
    };
    latestAcceptedScopeRef.current = 'closed';
    latestAcceptedSourceRef.current = 'query';
    latestAcceptedOrderRef.current = Math.max(
      latestAcceptedOrderRef.current,
      clock.latest(),
    );
    setPending(false);
    trustedCanSend.current = false;
    clearActionBlock();
    publish(closed);
  }, [clearActionBlock, clock, publish]);

  const accept = useCallback(
    (
      incoming?: ManagedSessionRecovery,
    ): { value?: ManagedSessionRecovery; held: boolean } => {
      const current = currentValue.current;
      if (!incoming) {
        suppressed.current = { count: 0 };
        return { held: false };
      }
      const miss =
        incoming.state === 'operator_required' &&
        incoming.reasonCode === 'recovery_evidence_unavailable';
      if (!miss) {
        suppressed.current = { count: 0 };
        return { value: incoming, held: false };
      }
      const count =
        suppressed.current.turnId === incoming.turnId
          ? suppressed.current.count + 1
          : 1;
      suppressed.current = { turnId: incoming.turnId, count };
      // 多副本部署里没有 attachment 的副本会把 ready 读成 evidence unavailable；
      // 同一轮次连续两次读到缺失才接受，避免一次读就收回发送能力造成闪烁
      return count > 1
        ? { value: incoming, held: false }
        : {
            // Keep the trusted send verdict but adopt the latest operation
            // availability so a withdrawn action cannot be submitted on held
            // evidence.
            value: current
              ? { ...current, actions: incoming.actions }
              : current,
            held: true,
          };
    },
    [],
  );

  const pollRecovery =
    pending ||
    (value !== undefined &&
      value.state !== 'ready' &&
      value.reasonCode !== 'turn_active' &&
      value.reasonCode !== 'session_not_active');
  useEffect(() => {
    if (!summary) return;
    const block = actionBlockRef.current;
    const currentScope = latestAcceptedScopeRef.current;
    const summaryScope = summaryScopeFor(summary, currentScope);
    if (currentScope === 'closed' && summaryScope !== 'closed') return;
    const scopeChanged =
      currentScope !== 'uninitialized' && summaryScope !== currentScope;
    // Closing is one-way: an older active summary must not reopen a session,
    // while a closed/new-turn summary still wins over an older turn result.
    const scopeBypass = scopeChanged && currentScope !== 'closed';
    const blocked = Boolean(
      block &&
        summaryRequestSeq !== undefined &&
        summaryRequestSeq <= block.requestSeq,
    );
    const stampNewer =
      summaryRequestSeq !== undefined &&
      latestAcceptedSourceRef.current !== 'query' &&
      summaryStampIsNewer(summary, lastAppliedSummaryStampRef.current);
    if (summaryRequestSeq !== undefined) {
      if (
        !scopeBypass &&
        (blocked ||
          (!stampNewer && summaryRequestSeq <= latestAcceptedOrderRef.current))
      ) {
        return;
      }
      latestAcceptedOrderRef.current =
        scopeBypass || stampNewer
          ? Math.max(latestAcceptedOrderRef.current, summaryRequestSeq)
          : summaryRequestSeq;
      latestAcceptedScopeRef.current = summaryScope;
      latestAcceptedSourceRef.current = 'summary';
      if (block && (!scopeBypass || summaryRequestSeq > block.requestSeq))
        clearActionBlock();
    } else {
      if (block && summaryRevisionRef.current > block.summaryRevision) {
        clearActionBlock();
      }
      latestAcceptedScopeRef.current = summaryScope;
      latestAcceptedSourceRef.current = 'summary';
    }
    lastAppliedSummaryStampRef.current = {
      updatedAt: summary.updatedAt,
      lastSequence: summary.lastSequence,
    };
    let recoveryForPublish = gateConfirmReattach(
      summary.recovery,
      summaryRequestSeq,
      confirmActionFloorRef.current,
    );
    if (turnConflictRef?.current) {
      recoveryForPublish = withoutConfirmReattach(recoveryForPublish);
    }
    const decision = accept(recoveryForPublish);
    if (decision.held) {
      setPending(true);
      publishHeld(decision.value);
      return;
    }
    setPending(false);
    trustedCanSend.current = summary.capabilities.canSend;
    publish(decision.value);
  }, [
    accept,
    clearActionBlock,
    publish,
    publishHeld,
    summary,
    summaryRequestSeq,
    turnConflictRef,
  ]);

  const read = useCallback(async () => {
    const api = provider.recovery;
    const abort = lifetime.current;
    if (!api || !sessionId || !abort || abort.signal.aborted) return;
    if (turnConflictRef?.current) return;
    const querySeq = clock.next();
    latestIssuedQuerySeqRef.current = querySeq;
    const startedSummaryRevision = summaryRevisionRef.current;
    const startedScope = latestAcceptedScopeRef.current;
    try {
      const next = await api.query(sessionId, {
        clientId,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      const queryScope = queryScopeFor(next);
      if (queryScope !== 'closed' && querySeq <= latestAcceptedOrderRef.current)
        return;
      if (
        queryScope !== 'closed' &&
        next.turnId !== summaryRef.current?.activeTurnId
      ) {
        const currentScope = latestAcceptedScopeRef.current;
        if (currentScope === startedScope || queryScope === currentScope) {
          invalidateIfLatestQueryLacksConfirmation(querySeq, next);
          await refreshRef.current();
          return;
        }
      }
      if (
        !hasSummaryRequestSeq &&
        summaryRevisionRef.current !== startedSummaryRevision
      )
        return;
      const block = actionBlockRef.current;
      if (block && queryScope !== 'closed' && querySeq <= block.requestSeq)
        return;
      const currentScope = latestAcceptedScopeRef.current;
      if (hasSummaryRequestSeq) {
        if (currentScope === 'closed' && queryScope !== 'closed') return;
        if (
          currentScope.startsWith('turn:') &&
          queryScope !== 'closed' &&
          queryScope !== currentScope
        )
          return;
      }
      const decision = accept(next);
      if (next.actions?.confirmReattach !== true) {
        confirmActionFloorRef.current = Math.max(
          confirmActionFloorRef.current,
          querySeq,
        );
      }
      latestAcceptedOrderRef.current =
        queryScope === 'closed'
          ? Math.max(latestAcceptedOrderRef.current, querySeq)
          : querySeq;
      latestAcceptedScopeRef.current = queryScope;
      latestAcceptedSourceRef.current = 'query';
      if (decision.held) {
        setPending(true);
        publishHeld(
          turnConflictRef?.current
            ? withoutConfirmReattach(decision.value)
            : decision.value,
        );
        if (block) clearActionBlock();
        return;
      }
      setPending(false);
      const previous = publish(
        turnConflictRef?.current ? withoutConfirmReattach(next) : next,
      );
      if (block) clearActionBlock();
      if (
        previous?.state !== next.state ||
        previous?.nextTurnAllowed !== next.nextTurnAllowed
      )
        await refreshRef.current();
    } catch (error) {
      if (
        !abort.signal.aborted &&
        querySeq >= latestAcceptedOrderRef.current &&
        !(
          actionBlockRef.current &&
          querySeq <= actionBlockRef.current.requestSeq
        )
      )
        setSnapshot((current) => ({
          ...(current.key === key ? current : { key }),
          error: String(error),
        }));
    }
  }, [
    accept,
    clearActionBlock,
    clock,
    invalidateIfLatestQueryLacksConfirmation,
    publish,
    publishHeld,
    provider,
    clientId,
    sessionId,
    key,
    hasSummaryRequestSeq,
    turnConflictRef,
  ]);

  useEffect(() => {
    if (!interactive || !provider.recovery || !pollRecovery) return;
    let cancelled = false;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const delay = () =>
      currentValue.current?.state === 'operator_required'
        ? Math.min(
            RECOVERY_POLL_MS * 2 ** Math.max(0, stableReads.current - 1),
            RECOVERY_POLL_MAX_MS,
          )
        : RECOVERY_POLL_MS;
    const schedule = () => {
      if (!cancelled) timer = setTimeout(tick, delay());
    };
    const tick = () => {
      if (cancelled) return;
      if (document.visibilityState === 'hidden' || reading) {
        schedule();
        return;
      }
      reading = true;
      void read().finally(() => {
        reading = false;
        schedule();
      });
    };
    tick();
    const onVisible = () => {
      if (document.visibilityState === 'hidden' || reading) return;
      if (timer !== undefined) clearTimeout(timer);
      tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [interactive, provider, read, pollRecovery]);

  const refresh = useCallback(async () => {
    const api = provider.recovery;
    const abort = lifetime.current;
    if (!sessionId || !abort || abort.signal.aborted) return;
    const startingTurnId = summaryRef.current?.activeTurnId;
    const startedSummaryRevision = summaryRevisionRef.current;
    const refreshedSummary = await Promise.resolve(refreshRef.current()).catch(
      () => undefined,
    );
    if (abort.signal.aborted || !api) return;
    if (turnConflictRef?.current) return;
    if (
      !hasSummaryRequestSeq &&
      summaryRevisionRef.current !== startedSummaryRevision &&
      summaryRef.current !== refreshedSummary
    )
      return;
    const querySeq = clock.next();
    latestIssuedQuerySeqRef.current = querySeq;
    const querySummaryRevision = summaryRevisionRef.current;
    try {
      const next = await api.query(sessionId, {
        clientId,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      const queryScope = queryScopeFor(next);
      const block = actionBlockRef.current;
      if (block && queryScope !== 'closed' && querySeq <= block.requestSeq)
        return;
      const latestSummary = summaryRef.current;
      if (
        !hasSummaryRequestSeq &&
        summaryRevisionRef.current !== querySummaryRevision &&
        latestSummary !== refreshedSummary
      )
        return;
      const acceptedScope = latestAcceptedScopeRef.current;
      if (
        hasSummaryRequestSeq &&
        acceptedScope === 'closed' &&
        queryScope !== 'closed'
      )
        return;
      if (queryScope !== 'closed' && querySeq <= latestAcceptedOrderRef.current)
        return;
      const latestTurnId = latestSummary?.activeTurnId;
      const scopeSummary =
        latestTurnId !== startingTurnId
          ? latestSummary
          : (refreshedSummary ?? latestSummary);
      const expectedScope = scopeSummary
        ? summaryScopeFor(scopeSummary, acceptedScope)
        : acceptedScope;
      if (
        hasSummaryRequestSeq &&
        queryScope !== 'closed' &&
        expectedScope !== 'uninitialized' &&
        queryScope !== expectedScope
      ) {
        invalidateIfLatestQueryLacksConfirmation(querySeq, next);
        return;
      }
      const expectedTurnId =
        latestTurnId !== startingTurnId
          ? latestTurnId
          : refreshedSummary
            ? refreshedSummary.activeTurnId
            : latestTurnId;
      if (queryScope !== 'closed' && next.turnId !== expectedTurnId) {
        invalidateIfLatestQueryLacksConfirmation(querySeq, next);
        return;
      }
      const decision = accept(next);
      if (next.actions?.confirmReattach !== true) {
        confirmActionFloorRef.current = Math.max(
          confirmActionFloorRef.current,
          querySeq,
        );
      }
      latestAcceptedOrderRef.current =
        queryScope === 'closed'
          ? Math.max(latestAcceptedOrderRef.current, querySeq)
          : querySeq;
      latestAcceptedScopeRef.current = queryScope;
      latestAcceptedSourceRef.current = 'query';
      if (decision.held) {
        setPending(true);
        publishHeld(
          turnConflictRef?.current
            ? withoutConfirmReattach(decision.value)
            : decision.value,
        );
        if (block) clearActionBlock();
        return;
      }
      setPending(false);
      publish(turnConflictRef?.current ? withoutConfirmReattach(next) : next);
      if (block) clearActionBlock();
      if (
        refreshedSummary &&
        (refreshedSummary.recovery?.state !== next.state ||
          refreshedSummary.recovery?.nextTurnAllowed !== next.nextTurnAllowed)
      ) {
        await Promise.resolve(refreshRef.current()).catch(() => undefined);
      }
    } catch {
      // Preserve any freshly loaded summary verdict when the follow-up query fails.
    }
  }, [
    accept,
    clearActionBlock,
    clock,
    invalidateIfLatestQueryLacksConfirmation,
    publish,
    publishHeld,
    provider,
    clientId,
    sessionId,
    hasSummaryRequestSeq,
    turnConflictRef,
  ]);

  const summaryVerdict = summary?.recovery;
  const valueDiffersFromSummary =
    value !== undefined &&
    (summaryVerdict === undefined ||
      value.state !== summaryVerdict.state ||
      value.reasonCode !== summaryVerdict.reasonCode ||
      value.turnId !== summaryVerdict.turnId);
  const displayedValue =
    value && (actionBlock || turnConflictRef?.current)
      ? {
          ...value,
          actions: { ...value.actions, confirmReattach: false },
        }
      : value;
  return {
    value: displayedValue,
    // While the hook holds a verdict the raw summary disagrees with, the send
    // gate must follow the verdict and the authorization from the read that
    // produced it, not a canSend recomputed from the distrusted miss.
    canSend:
      pending || valueDiffersFromSummary
        ? (trustedCanSend.current ?? trustedCanSendDefault)
        : undefined,
    error: snapshot.key === key ? snapshot.error : undefined,
    refresh,
    invalidateActions,
    markSessionEnded,
  };
}
