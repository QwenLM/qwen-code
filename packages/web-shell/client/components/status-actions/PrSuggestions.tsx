/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GitPullRequestIcon } from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { WebShellLanguage } from '../../i18n-language';
import { formatPrReasonSummary, prMessages, prPrompt } from './pr-messages';
import {
  canonicalKey,
  findWatchForPr,
  isWatchActivePhase,
  normalizePrUrlKey,
  parseAutofixPrInput,
  resolveSessionAutofixPrAction,
} from '../../utils/autofixPrWatches';
import {
  derivePrAttention,
  ensurePrAttentionBaseline,
  getPrAttentionAckVersion,
  subscribePrAttentionAck,
} from '../../utils/prAttention';
import { derivePrSuggestionPlan } from '../../utils/pr-suggestions';
import {
  getAutofixWatchListForWorkspace,
  isAutofixWatchStateReady,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { FollowupSuggestions } from '../FollowupSuggestions';
import { openableSessionPrs } from '../SessionPrBadge';
import { statusLifetime } from './actions';
import {
  dismissPrSuggestion,
  getPrSuggestionDismissVersion,
  isPrSuggestionDismissed,
  subscribePrSuggestionDismiss,
} from './pr-suggestion-dismiss';
import { PrSuggestionBar, type PrSuggestionBarAction } from './PrSuggestionBar';

export interface PrSuggestionOptions {
  watch: AutofixPrContextValue | null;
  preparing?: boolean;
  fill: (prompt: string) => boolean;
  submit: EditorHandle['selectFollowupChip'];
  clear: () => void;
}

type WatchErrorMap = ReadonlyMap<string, { key: string; message: string }>;

interface PrSuggestionBarResult {
  prNumber: number;
  staleAt?: number;
  owner: string;
  key: string;
  element: ReactNode;
}

interface PrSuggestionComputation {
  barResult?: PrSuggestionBarResult;
  detailsResult?: ReactNode;
  suppressedPrNumbers: Set<number>;
}

interface ComputePrSuggestionsParams {
  session: DaemonSessionSummary;
  options: PrSuggestionOptions;
  language: WebShellLanguage;
  handled: ReadonlyMap<string, string>;
  barPendingOwners: ReadonlySet<string>;
  watchErrors: WatchErrorMap;
  onInspect?: (button: HTMLButtonElement) => void;
  setHandled: Dispatch<SetStateAction<Map<string, string>>>;
  setBarPendingOwners: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setWatchErrors: Dispatch<SetStateAction<WatchErrorMap>>;
  barPendingOwnersRef: MutableRefObject<Set<string>>;
  mountedRef: MutableRefObject<boolean>;
}

function computePrSuggestions({
  session,
  options,
  language,
  handled,
  barPendingOwners,
  watchErrors,
  onInspect,
  setHandled,
  setBarPendingOwners,
  setWatchErrors,
  barPendingOwnersRef,
  mountedRef,
}: ComputePrSuggestionsParams): PrSuggestionComputation {
  const { watch, submit, clear } = options;
  const text = prMessages[language];
  const now = Date.now();
  const prs = openableSessionPrs(session.prs ?? []).reverse();
  let barResult: PrSuggestionBarResult | undefined;
  let detailsResult: ReactNode | undefined;
  const suppressedPrNumbers = new Set<number>();

  for (const pr of prs) {
    if (
      pr.state !== 'open' ||
      !pr.activity?.headSha?.trim() ||
      pr.source === 'review' ||
      pr.role === 'review' ||
      pr.role === 'verify'
    )
      continue;
    const target = parseAutofixPrInput(pr.url);
    if (
      target?.kind !== 'url' ||
      target.number !== pr.number ||
      prs.some((other) => other.number === pr.number && other.url !== pr.url)
    )
      continue;
    const observed = Date.parse(pr.activity.observedAt);
    if (!Number.isFinite(observed) || observed > now) continue;
    const staleAt = observed + statusLifetime;
    const stale = now >= staleAt;
    const entry = watch && findWatchForPr(watch.watchIndex, target.url);
    if (entry?.phase === 'merged' || entry?.phase === 'closed') continue;

    let watchDecisionResolved = false;
    let cachedWatchDecision: ReturnType<typeof resolveSessionAutofixPrAction> =
      null;
    const getWatchDecision = () => {
      if (watchDecisionResolved) return cachedWatchDecision;
      watchDecisionResolved = true;
      cachedWatchDecision = watch
        ? resolveSessionAutofixPrAction({
            prUrl: target.url,
            prState: pr.state,
            sessionId: session.sessionId,
            sessionWorkspaceCwd: session.workspaceCwd,
            sessionUnavailable: session.isArchived === true,
            watchIndex: watch.watchIndex,
            sessionWatchList: getAutofixWatchListForWorkspace(
              watch,
              session.workspaceCwd,
            ),
            watchStateReady: isAutofixWatchStateReady(
              watch,
              session.workspaceCwd,
            ),
            canStartInWorkspace: watch.canStartInWorkspace(
              session.workspaceCwd,
            ),
            fleetPaused: watch.fleet?.snapshot?.paused === true,
            resolveNativeWatchOwnerCwd: watch.resolveNativeWatchOwnerCwd,
          })
        : null;
      return cachedWatchDecision;
    };

    if (entry?.phase === 'idle' && getWatchDecision()?.kind !== 'resume') {
      continue;
    }

    const owner = JSON.stringify([
      session.workspaceCwd,
      session.sessionId,
      target.url,
    ]);
    const prKey = normalizePrUrlKey(target.url);
    const barInitiatedPending = barPendingOwners.has(owner);
    const externalFleetPending = Boolean(
      !barInitiatedPending && prKey && watch?.fleet?.pendingPrKeys.has(prKey),
    );
    const watchInFlight = Boolean(
      watch &&
        prKey &&
        (watch.locallyStartedPrKeys?.has(canonicalKey(prKey)) ||
          externalFleetPending ||
          watch.fleet?.admittedPrKeys.has(prKey) ||
          watch.fleet?.queuedPrKeys.has(prKey) ||
          watch.fleet?.snapshot?.items.some(
            (item) => item.prKey === prKey && item.state === 'queued',
          )),
    );
    const watched = Boolean(
      (entry && isWatchActivePhase(entry.phase)) || watchInFlight,
    );
    const attention = derivePrAttention(session.sessionId, pr);
    const { kinds, reasons } = derivePrSuggestionPlan(attention, watched);
    if (!kinds.length) continue;

    const hasActionableComment = reasons.some(
      (reason) => reason.kind === 'comment',
    );
    const key = JSON.stringify([
      attention.headSha,
      kinds,
      attention.hasConflict,
      attention.hasFailingCi,
      attention.failingChecksCount,
      attention.failingChecks,
      attention.reviewDecision,
      attention.unresolvedReviewThreadsCount,
      attention.hasFailingVerification,
      attention.verificationMatchesHead
        ? attention.verification?.status
        : undefined,
      attention.verificationMatchesHead
        ? attention.verification?.reason
        : undefined,
      attention.isBehind,
      hasActionableComment ? attention.latestComment?.id : undefined,
    ]);
    const last = handled.get(owner);
    if (key === last) continue;
    const activeKinds = kinds.filter(
      (kind) => kind !== 'analyze' || last !== `analysis:${key}`,
    );
    if (!activeKinds.length) continue;

    const barDismissed = isPrSuggestionDismissed(owner, key);
    if (barDismissed) {
      suppressedPrNumbers.add(target.number);
    }
    const needBar = !barResult && !barDismissed;
    const needDetails = !detailsResult;
    if (!needBar && !needDetails) continue;

    const promptsByKind = activeKinds.map((kind) => ({
      kind,
      prompt: prPrompt(text, kind, target.url, attention),
    }));

    if (needDetails) {
      const detailActions = promptsByKind.map(({ kind, prompt }) => ({
        kind,
        label: `PR #${target.number}: ${text.labels[kind]}`,
        prompt,
      }));
      detailsResult = (
        <FollowupSuggestions
          key={owner + key}
          disabled={options.preparing}
          suggestions={detailActions}
          icon={GitPullRequestIcon}
          showSendControls
          onSelect={(label, edited) => {
            const action = detailActions.find((item) => item.label === label);
            if (!action) return false;
            return submit(edited ?? action.prompt, () => {
              const value = action.kind === 'analyze' ? `analysis:${key}` : key;
              setHandled((previous) => new Map(previous).set(owner, value));
              clear();
            });
          }}
        />
      );
    }

    if (needBar) {
      suppressedPrNumbers.add(target.number);
      const barActions: PrSuggestionBarAction[] = promptsByKind.map(
        ({ kind, prompt }) => ({
          kind,
          label: text.labels[kind],
          shortLabel: text.shortLabels[kind],
          prompt,
        }),
      );

      const hasFixableAction = activeKinds.some(
        (kind) => kind !== 'analyze' && kind !== 'comment' && kind !== 'behind',
      );
      const watchDecision = hasFixableAction ? getWatchDecision() : null;
      const watchableDecision =
        watchDecision?.kind === 'start' || watchDecision?.kind === 'resume'
          ? watchDecision
          : null;
      const resumeUnavailableReason =
        watchableDecision?.kind === 'resume' &&
        watch?.fleet?.preferences.strict === true
          ? text.bar.resumeUnavailable
          : null;
      const watchErrorRecord = watchErrors.get(owner);
      const currentWatchError =
        watchErrorRecord?.key === key ? watchErrorRecord.message : null;
      const isWatchBusy = Boolean(
        barInitiatedPending ||
          (prKey && watch?.fleet?.pendingPrKeys.has(prKey)),
      );

      const onWatch =
        watch && watchableDecision && !resumeUnavailableReason
          ? async (): Promise<string | undefined> => {
              if (barPendingOwnersRef.current.has(owner)) return undefined;
              barPendingOwnersRef.current.add(owner);
              if (mountedRef.current) {
                setBarPendingOwners(new Set(barPendingOwnersRef.current));
                setWatchErrors((previous) => {
                  if (!previous.has(owner)) return previous;
                  const next = new Map(previous);
                  next.delete(owner);
                  return next;
                });
              }
              const recordError = (message: string) => {
                if (!mountedRef.current) return;
                setWatchErrors((previous) =>
                  new Map(previous).set(owner, { key, message }),
                );
              };
              try {
                if (watch.fleet && watchableDecision.kind === 'start') {
                  const outcome = await watch.fleet.startWatchNonPreemptive({
                    prUrl: target.url,
                    prNumber: target.number,
                    sessionId: session.sessionId,
                    workspaceCwd: session.workspaceCwd,
                    fallbackPrompt: watchableDecision.prompt,
                  });
                  if (outcome.ok) {
                    if (prKey && !outcome.alreadyInFlight) {
                      watch.markLocallyStarted?.(prKey);
                    }
                    return undefined;
                  }
                  recordError(outcome.error ?? text.bar.watchFailed);
                  return undefined;
                }
                await watch.startInSession({
                  prompt: watchableDecision.prompt,
                  sessionId: session.sessionId,
                  workspaceCwd: session.workspaceCwd,
                  surfaceFailure: true,
                });
                if (prKey) watch.markLocallyStarted?.(prKey);
                return undefined;
              } catch (error: unknown) {
                recordError(
                  error instanceof Error && error.message
                    ? error.message
                    : text.bar.watchFailed,
                );
                return undefined;
              } finally {
                barPendingOwnersRef.current.delete(owner);
                if (mountedRef.current) {
                  setBarPendingOwners(new Set(barPendingOwnersRef.current));
                }
              }
            }
          : undefined;

      const reasonSummary = formatPrReasonSummary(text, reasons);
      barResult = {
        prNumber: target.number,
        staleAt: stale ? undefined : staleAt,
        owner,
        key,
        element: (
          <PrSuggestionBar
            key={owner + key}
            prNumber={target.number}
            reasonSummary={reasonSummary}
            stale={stale}
            disabled={options.preparing}
            text={text}
            actions={barActions}
            onFill={(action) => options.fill(action.prompt)}
            onInspect={onInspect}
            onWatch={onWatch}
            watchBusy={isWatchBusy}
            watchError={currentWatchError}
            watchLabel={
              watchableDecision?.kind === 'resume'
                ? text.bar.resumeWatch
                : text.bar.watch
            }
            watchDisabledReason={resumeUnavailableReason}
            onDismiss={() => {
              setWatchErrors((previous) => {
                if (!previous.has(owner)) return previous;
                const next = new Map(previous);
                next.delete(owner);
                return next;
              });
              dismissPrSuggestion(owner, key);
            }}
          />
        ),
      };
    }
  }

  return { barResult, detailsResult, suppressedPrNumbers };
}

export function usePrSuggestions(
  session: DaemonSessionSummary | undefined,
  language: WebShellLanguage,
  options: PrSuggestionOptions | undefined,
  onInspect?: (button: HTMLButtonElement) => void,
) {
  const [handled, setHandled] = useState(new Map<string, string>());
  const [barPendingOwners, setBarPendingOwners] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [watchErrors, setWatchErrors] = useState<WatchErrorMap>(
    () => new Map(),
  );
  const barPendingOwnersRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useSyncExternalStore(
    subscribePrAttentionAck,
    getPrAttentionAckVersion,
    getPrAttentionAckVersion,
  );
  useSyncExternalStore(
    subscribePrSuggestionDismiss,
    getPrSuggestionDismissVersion,
    getPrSuggestionDismissVersion,
  );
  const eligible =
    !!options &&
    !!session &&
    !session.isArchived &&
    !session.hasActivePrompt &&
    !session.prsUnreadable;
  useEffect(() => {
    if (!eligible) return;
    for (const pr of openableSessionPrs(session.prs ?? [])) {
      if (pr.state === 'open') ensurePrAttentionBaseline(session.sessionId, pr);
    }
  }, [eligible, session?.sessionId, session?.prs]);

  const watchReady = eligible
    ? !options.watch ||
      isAutofixWatchStateReady(options.watch, session.workspaceCwd)
    : false;
  const computation =
    watchReady && options && session
      ? computePrSuggestions({
          session,
          options,
          language,
          handled,
          barPendingOwners,
          watchErrors,
          onInspect,
          setHandled,
          setBarPendingOwners,
          setWatchErrors,
          barPendingOwnersRef,
          mountedRef,
        })
      : undefined;
  const activeBarScope = computation?.barResult
    ? `${computation.barResult.owner}\u0000${computation.barResult.key}`
    : '';
  useEffect(() => {
    setWatchErrors((previous) => {
      if (previous.size === 0) return previous;
      const scopeMatches = (owner: string, record: { key: string }) =>
        `${owner}\u0000${record.key}` === activeBarScope;
      let hasStale = false;
      for (const [owner, record] of previous) {
        if (!scopeMatches(owner, record)) {
          hasStale = true;
          break;
        }
      }
      if (!hasStale) return previous;
      const next = new Map<string, { key: string; message: string }>();
      for (const [owner, record] of previous) {
        if (scopeMatches(owner, record)) next.set(owner, record);
      }
      return next;
    });
  }, [activeBarScope]);

  if (!computation?.barResult && !computation?.detailsResult) return;
  return {
    barPrNumber: computation.barResult?.prNumber,
    suppressedPrNumbers: computation.suppressedPrNumbers,
    staleAt: computation.barResult?.staleAt,
    bar: computation.barResult?.element,
    details: computation.detailsResult,
  };
}
