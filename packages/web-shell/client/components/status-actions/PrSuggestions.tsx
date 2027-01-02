/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GitPullRequestIcon } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { WebShellLanguage } from '../../i18n-language';
import { formatPrReasonSummary, prMessages, prPrompt } from './pr-messages';
import {
  canonicalKey,
  findWatchForPr,
  isWatchActivePhase,
  normalizePrUrlKey,
  parseAutofixPrInput,
  resolveSessionAutofixPrAction,
  type IndexedAutofixPrWatch,
} from '../../utils/autofixPrWatches';
import {
  acknowledgePrAttention,
  derivePrAttention,
  ensurePrAttentionBaseline,
  getPrAttentionAckVersion,
  subscribePrAttentionAck,
} from '../../utils/prAttention';
import {
  derivePrSuggestionPlan,
  type PrSuggestionKind,
  type PrWatchIntervention,
} from '../../utils/pr-suggestions';
import {
  getAutofixWatchListForWorkspace,
  isAutofixWatchStateReady,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { FollowupSuggestions } from '../FollowupSuggestions';
import {
  parseGitHubPrUrl,
  usePrLinkOpener,
  type PrLinkOpener,
} from '../pr-panel/pr-link';
import { openableSessionPrs } from '../SessionPrBadge';
import {
  runPrActionPrecompress,
  shouldPrecompressBeforePrAction,
  type PrActionPrecompressTriggerReason,
  type RunPrActionPrecompressInput,
} from '../../utils/pr-action-precompress';
import {
  PrPrecompressStatusStrip,
  type PrPrecompressDispatchMode,
  type PrPrecompressStripState,
} from './PrPrecompressStatusStrip';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context';
import { usePrConflictOptimisticState } from './pr-conflict-bar-state';
import {
  buildConflictPromptDetails,
  isValidConflictPreflightData,
  probePrConflictPreflight,
  type PrConflictPreflightData,
  type PrConflictPreflightFetcher,
  type PrConflictPreflightRequest,
} from './pr-conflict-preflight';
export {
  buildConflictPromptDetails,
  DEFAULT_CONFLICT_PREFLIGHT_TIMEOUT_MS,
  probePrConflictPreflight,
  type PrConflictPreflightData,
  type PrConflictPreflightFetcher,
  type PrConflictPreflightRequest,
} from './pr-conflict-preflight';
import { buildConflictBarSummaryFromPreflight } from './pr-suggestion-runtime';
import { PrPromptEditDialog } from './PrSuggestionBarDialogs';
import {
  syncSessionPrHandledInEventInbox,
  type InboxPrSyncClient,
} from '../event-inbox/event-inbox-pr-sync';
import { statusLifetime } from './actions';
import {
  buildPrBarDirectActions,
  type PrBarDirectActionsHostContext,
} from './pr-bar-direct-actions';
import {
  extractPrActionTemplates,
  extractPrRepoAndNumber,
  renderPrActionTemplate,
  resolvePrActionPrompt,
} from './pr-prompt-templates';
import {
  dismissPrSuggestion,
  getPrSuggestionDismissVersion,
  isPrSuggestionDismissed,
  subscribePrSuggestionDismiss,
} from './pr-suggestion-dismiss';
import type {
  PrSuggestionFillRecord,
  PrSuggestionFillTracker,
} from './pr-suggestion-fill';
import { getSessionIdentity } from '../overview/overview-model';
import {
  PrSuggestionBar,
  type PrSuggestionBarAction,
  type PrSuggestionBarProps,
} from './PrSuggestionBar';

const MAX_CACHED_PREFLIGHT_ENTRIES = 16;
const MAX_CONFLICT_PREFLIGHT_ATTEMPTS = 3;
const MAX_PENDING_DISPATCH_RETRIES = 3;

export interface PrSuggestionTarget {
  readonly sessionId?: string;
  readonly workspaceCwd?: string;
}

export interface PrSuggestionOptions {
  watch: AutofixPrContextValue | null;
  preparing?: boolean;
  readOnly?: boolean;
  openPrLink?: PrLinkOpener | null;
  onRefreshPr?: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrInfo | void>;
  directActionsHost?: PrBarDirectActionsHostContext;
  inboxSyncClient?: InboxPrSyncClient;
  inboxSyncWorkspaces?: readonly Pick<
    DaemonWorkspaceCapability,
    'id' | 'cwd'
  >[];
  actionTemplates?: unknown;
  onSaveTemplate?: (
    templateKey: string,
    template: string,
  ) => Promise<void> | void;
  requiresTemplateModeConfirmation?: boolean;
  focusEditor?: () => void;
  fill: (prompt: string) => boolean;
  fillRecord?: (record: PrSuggestionFillRecord) => boolean;
  /** Actual active session/workspace, independent of PR bar visibility. */
  readonly sessionTarget?: PrSuggestionTarget;
  submit: (text: string, commitAccepted: () => void) => boolean | 'deferred';
  /** Composer content-independent submit gate; parked dispatches wait until it clears. */
  submitBlocked?: boolean;
  clear: () => void;
  /** Optional model output language for generated prompts; UI labels still use `language`. */
  promptLanguage?: WebShellLanguage;
  /** Optional fail-open pre-compression config invoked before direct fix submission. */
  precompress?: RunPrActionPrecompressInput;
  /** Optional externally-managed preflight snapshot (single or keyed by PR URL / canonical key). */
  conflictPreflight?:
    | PrConflictPreflightData
    | ReadonlyMap<string, PrConflictPreflightData>
    | null;
  /** Optional fail-open async conflict preflight probe invoked when a conflicting PR suggestion is active. */
  preflightConflict?: PrConflictPreflightFetcher;
}

function isPreflightDataMap(
  value: PrConflictPreflightData | ReadonlyMap<string, PrConflictPreflightData>,
): value is ReadonlyMap<string, PrConflictPreflightData> {
  return 'get' in value && typeof value.get === 'function';
}

function lookupStaticPreflight(
  source: PrSuggestionOptions['conflictPreflight'],
  prUrl: string,
  targetUrl: string,
  prKey: string | null,
): PrConflictPreflightData | undefined {
  if (!source) return undefined;
  if (isPreflightDataMap(source)) {
    return (
      source.get(targetUrl) ??
      source.get(prUrl) ??
      (prKey ? source.get(prKey) : undefined)
    );
  }
  return source;
}

type WatchErrorMap = ReadonlyMap<string, { key: string; message: string }>;

interface PrSuggestionBarSlotProps
  extends Omit<PrSuggestionBarProps, 'onInspect' | 'inspectOpensPanel'> {
  readonly sessionId: string;
  readonly workspaceCwd?: string;
  readonly isArchived?: boolean;
  readonly readOnly?: boolean;
  readonly pr: DaemonSessionPrInfo;
  readonly isDraft: boolean;
  readonly openPrLink?: PrLinkOpener | null;
  readonly onFallbackInspect?: (button: HTMLButtonElement) => void;
}

function PrSuggestionBarSlot({
  sessionId,
  workspaceCwd,
  isArchived,
  readOnly,
  pr,
  isDraft,
  openPrLink: explicitOpenPrLink,
  onFallbackInspect,
  ...barProps
}: PrSuggestionBarSlotProps) {
  const contextOpenPrLink = usePrLinkOpener();
  const openPrLink =
    explicitOpenPrLink !== undefined ? explicitOpenPrLink : contextOpenPrLink;
  const canOpenPanel = Boolean(openPrLink && !readOnly && !isArchived);

  const handleInspect =
    canOpenPanel || onFallbackInspect
      ? (button: HTMLButtonElement) => {
          if (canOpenPanel && openPrLink) {
            const parsed = parseGitHubPrUrl(pr.url);
            const opened = openPrLink({
              prNumber: pr.number,
              prUrl: parsed?.url ?? pr.url,
              ...(parsed?.repoSlug ? { repo: parsed.repoSlug } : {}),
              prState: isDraft ? 'draft' : pr.state,
              workspaceCwd,
            });
            if (opened) {
              acknowledgePrAttention(sessionId, pr);
              return;
            }
          }
          onFallbackInspect?.(button);
        }
      : undefined;

  return (
    <PrSuggestionBar
      {...barProps}
      inspectOpensPanel={canOpenPanel}
      onInspect={handleInspect}
    />
  );
}

function resolveWatchIntervention(
  entry: IndexedAutofixPrWatch | undefined,
  watchInFlight: boolean,
): PrWatchIntervention | undefined {
  if (!entry || watchInFlight) return undefined;
  if (
    entry.phase === 'merged' ||
    entry.phase === 'closed' ||
    entry.phase === 'ended' ||
    entry.phase === 'unscheduled'
  ) {
    return undefined;
  }
  if (entry.watch.health === 'needs_human') {
    return {
      kind: 'watchNeedsHuman',
      count: Math.max(1, entry.needsHumanCount),
    };
  }
  if (isWatchActivePhase(entry.phase) && entry.needsHumanCount > 0) {
    return { kind: 'watchNeedsHuman', count: entry.needsHumanCount };
  }
  if (entry.phase === 'abandonedFix') {
    return { kind: 'watchAbandoned' };
  }
  return undefined;
}

function latestWatchNeedsHumanAt(
  entry: IndexedAutofixPrWatch | undefined,
): string | undefined {
  if (!entry || entry.needsHumanCount <= 0) return undefined;
  if (entry.watch.health !== undefined) {
    return entry.watch.needsHuman
      .filter((item) => item.sha === entry.watch.headSha)
      .at(-1)?.at;
  }
  return entry.watch.needsHuman.at(-1)?.at;
}

interface PreflightTarget {
  readonly scopeKey: string;
  readonly request: PrConflictPreflightRequest;
}

function pendingObservationKey(session: DaemonSessionSummary): string {
  return (session.prs ?? [])
    .map(
      (pr) =>
        `${pr.number}:${pr.state ?? ''}:${pr.activity?.headSha ?? ''}:${pr.activity?.observedAt ?? ''}:${pr.activity?.mergeable ?? ''}:${pr.activity?.mergeStateStatus ?? ''}`,
    )
    .join('|');
}

type PrecompressAbortIntent =
  | 'user_cancel'
  | 'skip_compress'
  | 'user_takeover'
  | 'session_switch'
  | 'session_invalid'
  | 'unmount'
  | 'config_removed';

interface ActivePrecompressRun {
  readonly controller: AbortController;
  readonly targetKey: string;
  readonly sessionId: string;
  readonly cancelSession?: RunPrActionPrecompressInput['cancelSession'];
  abortIntent?: PrecompressAbortIntent;
}

interface PendingPrDispatch {
  readonly sessionId: string;
  readonly workspaceCwd: string;
  readonly prompt: string;
  readonly commit: (latestObservedAt?: string) => void;
  readonly track?: () => void;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly headSha: string;
  readonly baseRefName?: string;
  readonly requiresConflict: boolean;
  readonly strip?: Omit<PrPrecompressStripState, 'phase'>;
}

function isFixSubmitKind(kind: string): boolean {
  return kind !== 'comment' && kind !== 'analyze';
}

function isConflictSubmitKind(kind: string, hasConflict: boolean): boolean {
  return (
    kind === 'conflict' ||
    ((kind === 'all' || kind === 'deep' || kind === 'handoff') && hasConflict)
  );
}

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
  barDetailsResult?: ReactNode;
  suppressedPrNumbers: Set<number>;
  preflightTarget?: PreflightTarget;
}

interface ComputePrSuggestionsParams {
  session: DaemonSessionSummary;
  options: PrSuggestionOptions;
  language: WebShellLanguage;
  hookOpenPrLink: PrLinkOpener | null;
  handled: ReadonlyMap<string, string>;
  barPendingOwners: ReadonlySet<string>;
  watchErrors: WatchErrorMap;
  onInspect?: (button: HTMLButtonElement) => void;
  onSyncEventInbox: (
    targetSession: DaemonSessionSummary,
    prUrl?: string,
    expectedHeadSha?: string,
    localOnly?: boolean,
  ) => void;
  setBarPendingOwners: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setWatchErrors: Dispatch<SetStateAction<WatchErrorMap>>;
  barPendingOwnersRef: MutableRefObject<Set<string>>;
  preflightByKey: ReadonlyMap<string, PrConflictPreflightData>;
  conflictOptimistic: ReturnType<typeof usePrConflictOptimisticState>;
  precompressRunsRef: MutableRefObject<Map<string, ActivePrecompressRun>>;
  activePrecompressTargetKeyRef: MutableRefObject<string>;
  precompressSessionInvalidRef: MutableRefObject<boolean>;
  userIntervenedRef: MutableRefObject<boolean>;
  precompressBusyKeys: ReadonlySet<string>;
  setPrecompressBusyKey: (targetKey: string, busy: boolean) => void;
  setActivePrecompress: Dispatch<
    SetStateAction<PrPrecompressStripState | undefined>
  >;
  pendingDispatchQueued: boolean;
  queuePendingDispatch: (dispatch: PendingPrDispatch) => boolean;
  mountedRef: MutableRefObject<boolean>;
  fillTracker?: PrSuggestionFillTracker;
}

function* prSuggestionCandidates(
  session: DaemonSessionSummary,
  watch: AutofixPrContextValue | null,
  barPendingOwners: ReadonlySet<string>,
) {
  const canStartWatch = Boolean(
    watch?.canStartInWorkspace(session.workspaceCwd),
  );
  if (
    watch &&
    canStartWatch &&
    !isAutofixWatchStateReady(watch, session.workspaceCwd)
  )
    return;
  const now = Date.now();
  const prs = openableSessionPrs(session.prs ?? []).reverse();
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
    const entry = watch
      ? findWatchForPr(watch.watchIndex, target.url)
      : undefined;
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
            canStartInWorkspace: canStartWatch,
            fleetPaused: watch.fleet?.snapshot?.paused === true,
            resolveNativeWatchOwnerCwd: watch.resolveNativeWatchOwnerCwd,
          })
        : null;
      return cachedWatchDecision;
    };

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
    const watchIntervention = resolveWatchIntervention(entry, watchInFlight);
    if (
      entry?.phase === 'idle' &&
      !watchIntervention &&
      getWatchDecision()?.kind !== 'resume'
    ) {
      continue;
    }

    const watched = Boolean(
      (entry && isWatchActivePhase(entry.phase)) || watchInFlight,
    );
    const attention = derivePrAttention(session.sessionId, pr);
    const { kinds, fixKinds, reasons } = derivePrSuggestionPlan(
      attention,
      watched,
      watchIntervention,
    );
    if (!kinds.length) continue;

    const hasActionableComment = reasons.some(
      (reason) => reason.kind === 'comment',
    );
    const key = JSON.stringify([
      attention.headSha,
      kinds,
      fixKinds,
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
      entry?.phase,
      entry?.watch.health,
      entry?.needsHumanCount ?? 0,
      latestWatchNeedsHumanAt(entry),
      entry?.phase === 'abandonedFix'
        ? (entry.watch.fix?.attempt ?? entry.watch.fix?.startedAt ?? undefined)
        : undefined,
    ]);
    yield {
      pr,
      target,
      stale,
      staleAt,
      entry,
      getWatchDecision,
      owner,
      prKey,
      barInitiatedPending,
      watchIntervention,
      attention,
      kinds,
      fixKinds,
      reasons,
      key,
    };
  }
}

function computePrSuggestions({
  session,
  options,
  language,
  hookOpenPrLink,
  handled,
  barPendingOwners,
  watchErrors,
  onInspect,
  onSyncEventInbox,
  setBarPendingOwners,
  setWatchErrors,
  barPendingOwnersRef,
  preflightByKey,
  conflictOptimistic,
  precompressRunsRef,
  activePrecompressTargetKeyRef,
  precompressSessionInvalidRef,
  userIntervenedRef,
  precompressBusyKeys,
  setPrecompressBusyKey,
  setActivePrecompress,
  pendingDispatchQueued,
  queuePendingDispatch,
  mountedRef,
  fillTracker,
}: ComputePrSuggestionsParams): PrSuggestionComputation {
  const { watch, submit, clear } = options;
  const text = prMessages[language];
  const promptText = prMessages[options.promptLanguage ?? language];
  const templates = extractPrActionTemplates(options.actionTemplates);
  const precompressTargetKey = options.precompress
    ? `${options.precompress.sessionId}\u0000${options.precompress.workspaceCwd ?? ''}`
    : undefined;
  const precompressBusy =
    precompressTargetKey !== undefined &&
    precompressBusyKeys.has(precompressTargetKey);
  const actionBusy = options.preparing || precompressBusy;
  const startPrecompress = (
    input: RunPrActionPrecompressInput,
    meta: {
      readonly actionLabel: string;
      readonly reason: PrActionPrecompressTriggerReason;
      readonly contextUsageRatio: number;
    },
    onProceed: (mode: PrPrecompressDispatchMode) => void,
  ): boolean => {
    const sessionId = input.sessionId?.trim();
    if (!sessionId) return false;
    const targetKey = `${input.sessionId}\u0000${input.workspaceCwd ?? ''}`;
    const runs = precompressRunsRef.current;
    if (runs.has(targetKey) || input.signal?.aborted) return false;
    const controller = new AbortController();
    const externalSignal = input.signal;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    externalSignal?.addEventListener('abort', onExternalAbort, {
      once: true,
    });
    const run: ActivePrecompressRun = {
      controller,
      targetKey,
      sessionId,
      cancelSession: input.cancelSession,
    };
    runs.set(targetKey, run);
    setPrecompressBusyKey(targetKey, true);
    setActivePrecompress({
      targetKey,
      actionLabel: meta.actionLabel,
      phase: 'compressing',
      reason: meta.reason,
      contextUsageRatio: meta.contextUsageRatio,
    });
    void runPrActionPrecompress({
      ...input,
      signal: controller.signal,
    })
      .catch(() => undefined)
      .then((result) => {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        if (runs.get(targetKey) === run) {
          runs.delete(targetKey);
        }
        if (!mountedRef.current) return;
        setPrecompressBusyKey(targetKey, false);
        setActivePrecompress((previous) =>
          previous?.targetKey === targetKey ? undefined : previous,
        );
        const targetStillValid =
          activePrecompressTargetKeyRef.current === targetKey &&
          !precompressSessionInvalidRef.current &&
          !userIntervenedRef.current;
        const intent = run.abortIntent;
        if (intent === 'skip_compress') {
          if (targetStillValid) onProceed('skipped');
          return;
        }
        if (
          intent === 'user_cancel' ||
          intent === 'user_takeover' ||
          intent === 'session_switch' ||
          intent === 'session_invalid' ||
          intent === 'unmount'
        ) {
          return;
        }
        if (intent === 'config_removed') {
          if (targetStillValid) onProceed('fallback');
          return;
        }
        if (result?.status === 'cancelled' || controller.signal.aborted) {
          return;
        }
        if (targetStillValid) {
          onProceed(
            result?.status === 'compressed' ? 'compressed' : 'fallback',
          );
        }
      });
    return true;
  };
  let barResult: PrSuggestionBarResult | undefined;
  let detailsResult: ReactNode | undefined;
  let barDetailsResult: ReactNode | undefined;
  let preflightTarget: PreflightTarget | undefined;
  const suppressedPrNumbers = new Set<number>();

  for (const {
    pr,
    target,
    stale,
    staleAt,
    entry,
    getWatchDecision,
    owner,
    prKey,
    barInitiatedPending,
    watchIntervention,
    attention,
    kinds,
    fixKinds,
    reasons,
    key,
  } of prSuggestionCandidates(session, watch, barPendingOwners)) {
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

    const activity = pr.activity;
    if (!activity?.headSha?.trim()) continue;
    const headRefName = pr.headRefName ?? entry?.watch.headRefName;
    const baseRefName = pr.baseRefName;
    const headSha = activity.headSha;
    const observedAt = activity.observedAt;
    const preflightScopeKey = JSON.stringify([
      session.workspaceCwd,
      session.sessionId,
      target.url,
      attention.headSha ?? '',
      baseRefName ?? '',
      observedAt ?? '',
    ]);
    const staticPreflightCandidate = lookupStaticPreflight(
      options.conflictPreflight,
      pr.url,
      target.url,
      prKey,
    );
    const staticPreflight = isValidConflictPreflightData(
      staticPreflightCandidate,
      headSha,
    )
      ? staticPreflightCandidate
      : undefined;
    const resolvedPreflight =
      staticPreflight ?? preflightByKey.get(preflightScopeKey);
    if (
      needBar &&
      attention.hasConflict &&
      !preflightTarget &&
      !staticPreflight &&
      options.preflightConflict &&
      session.workspaceCwd
    ) {
      preflightTarget = {
        scopeKey: preflightScopeKey,
        request: {
          workspaceCwd: session.workspaceCwd,
          sessionId: session.sessionId,
          prNumber: target.number,
          prUrl: target.url,
          ...(baseRefName ? { baseRef: baseRefName } : {}),
          ...(headRefName ? { headRefName } : {}),
          ...(attention.headSha ? { headSha: attention.headSha } : {}),
        },
      };
    }
    const conflictDetails = buildConflictPromptDetails(
      { headRefName, baseRefName },
      resolvedPreflight,
    );
    const conflictSummary = attention.hasConflict
      ? buildConflictBarSummaryFromPreflight(resolvedPreflight)
      : undefined;
    const resolvingConflict =
      attention.hasConflict &&
      (precompressBusy ||
        conflictOptimistic.isResolving({
          sessionId: session.sessionId,
          prNumber: target.number,
          headSha: attention.headSha,
          observedAt,
          hasConflict: attention.hasConflict,
        }));

    const resolveBarAction = (
      kind: PrSuggestionKind,
    ): PrSuggestionBarAction => {
      const builtInPrompt = prPrompt(
        promptText,
        kind,
        target.url,
        attention,
        watchIntervention,
        isConflictSubmitKind(kind, attention.hasConflict)
          ? conflictDetails
          : undefined,
      );
      const resolved = resolvePrActionPrompt({
        kind,
        prUrl: target.url,
        attention,
        templates,
        builtInPrompt,
      });
      return {
        kind,
        label: text.labels[kind],
        shortLabel: text.shortLabels[kind],
        prompt: resolved.prompt,
        prNumberOffset: resolved.prNumberOffset,
        ...(resolved.templateKey
          ? {
              templateKey: resolved.templateKey,
              ...(resolved.rawTemplate !== undefined
                ? { templateText: resolved.rawTemplate }
                : {}),
              renderDraft: (draft: string) =>
                renderPrActionTemplate(draft, {
                  ...extractPrRepoAndNumber(target.url),
                  url: target.url,
                  event: resolved.eventClass ?? '',
                  sender: attention.commentsStale
                    ? ''
                    : (attention.latestComment?.author ?? ''),
                  role: resolved.role ?? '',
                }),
            }
          : {}),
      };
    };

    const barActions: PrSuggestionBarAction[] =
      activeKinds.map(resolveBarAction);

    const fillRecord = ({
      kind,
      prompt,
      prNumberOffset,
    }: PrSuggestionBarAction): PrSuggestionFillRecord => ({
      owner,
      key,
      kind,
      prompt,
      prNumberOffset,
      sessionId: session.sessionId,
      workspaceCwd: session.workspaceCwd,
      prUrl: target.url,
      prHeadSha: attention.headSha,
    });

    if ((needDetails || needBar) && !resolvingConflict) {
      const detailActions = barActions.map((action) => ({
        ...action,
        label: `PR #${target.number}: ${action.label}`,
      }));
      const renderDetails = () => (
        <FollowupSuggestions
          key={owner + key}
          disabled={actionBusy || pendingDispatchQueued}
          suggestions={detailActions}
          icon={GitPullRequestIcon}
          showSendControls
          onSelect={(label, edited) => {
            if (pendingDispatchQueued) return false;
            const action = detailActions.find((item) => item.label === label);
            if (!action) return false;
            const prompt = edited ?? action.prompt;
            const conflictSubmit = isConflictSubmitKind(
              action.kind,
              attention.hasConflict,
            );
            const commit = (latestObservedAt?: string) => {
              if (
                conflictSubmit &&
                !fillTracker &&
                (!edited || prompt.includes(target.url))
              ) {
                conflictOptimistic.markResolving({
                  sessionId: session.sessionId,
                  prNumber: target.number,
                  headSha: attention.headSha,
                  observedAt: latestObservedAt ?? observedAt,
                });
              }
              clear();
            };
            if (options.precompress && isFixSubmitKind(action.kind)) {
              const precompress = options.precompress;
              const decision = shouldPrecompressBeforePrAction(precompress);
              if (
                decision.shouldCompress &&
                typeof precompress.compactSession === 'function'
              ) {
                const targetKey = `${precompress.sessionId}\u0000${precompress.workspaceCwd ?? ''}`;
                return startPrecompress(
                  precompress,
                  {
                    actionLabel: action.label,
                    reason: decision.reason,
                    contextUsageRatio: decision.contextUsageRatio,
                  },
                  (dispatchMode) => {
                    queuePendingDispatch({
                      sessionId: session.sessionId,
                      workspaceCwd: session.workspaceCwd,
                      prompt,
                      commit,
                      track: () =>
                        fillTracker?.trackDetails(fillRecord(action), prompt),
                      prNumber: target.number,
                      prUrl: target.url,
                      headSha,
                      baseRefName,
                      requiresConflict: conflictSubmit,
                      strip: {
                        targetKey,
                        actionLabel: action.label,
                        reason: decision.reason,
                        contextUsageRatio: decision.contextUsageRatio,
                        dispatchMode,
                      },
                    });
                  },
                );
              }
            }
            fillTracker?.trackDetails(fillRecord(action), prompt);
            return submit(prompt, commit) !== false;
          }}
        />
      );
      if (needDetails) detailsResult = renderDetails();
      if (needBar) barDetailsResult = renderDetails();
    }

    if (needBar) {
      suppressedPrNumbers.add(target.number);
      const readOnly = options.readOnly === true || session.isArchived === true;
      const primaryKind = activeKinds.find(
        (kind) => kind !== 'analyze' && kind !== 'deep',
      );
      const individualActions =
        primaryKind === 'all' && fixKinds.length > 1
          ? fixKinds.map(resolveBarAction)
          : undefined;
      const directActions = readOnly
        ? undefined
        : buildPrBarDirectActions({
            pr,
            attention,
            primaryKind,
            sessionId: session.sessionId,
            sessionWorkspaceCwd: session.workspaceCwd,
            text,
            host: options.directActionsHost,
            onDirectActionSucceeded: (handledPr) =>
              onSyncEventInbox(session, handledPr.url, attention.headSha),
          });

      const hasFixableAction = activeKinds.some(
        (kind) => kind !== 'analyze' && kind !== 'comment' && kind !== 'behind',
      );
      const watchDecision =
        !watchIntervention && hasFixableAction ? getWatchDecision() : null;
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

      const onOpenWatch =
        watchIntervention && watch && entry
          ? () => watch.openWatch(entry).catch(() => undefined)
          : undefined;

      const onWatch =
        !watchIntervention &&
        watch &&
        watchableDecision &&
        !resumeUnavailableReason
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
                  if (outcome.cancelled) return undefined;
                  if (outcome.ok) {
                    if (prKey && !outcome.alreadyInFlight) {
                      watch.markLocallyStarted?.(prKey);
                    }
                    onSyncEventInbox(session, target.url, attention.headSha);
                    return undefined;
                  }
                  recordError(outcome.error ?? text.bar.watchFailed);
                  return undefined;
                }
                const started = await watch.startInSession({
                  prompt: watchableDecision.prompt,
                  sessionId: session.sessionId,
                  workspaceCwd: session.workspaceCwd,
                  surfaceFailure: true,
                });
                if (started === false) return undefined;
                if (prKey) watch.markLocallyStarted?.(prKey);
                onSyncEventInbox(session, target.url, attention.headSha);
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

      const onRefreshPr = readOnly ? undefined : options.onRefreshPr;
      const onRefresh = onRefreshPr
        ? async () => {
            await onRefreshPr(pr);
          }
        : undefined;
      const resolvedOpenPrLink =
        options.openPrLink !== undefined
          ? options.openPrLink
          : (hookOpenPrLink ?? undefined);

      const reasonSummary = formatPrReasonSummary(text, reasons);
      barResult = {
        prNumber: target.number,
        staleAt: stale ? undefined : staleAt,
        owner,
        key,
        element: (
          <PrSuggestionBarSlot
            key={owner + key}
            stateKey={owner + key}
            prNumber={target.number}
            reasonSummary={reasonSummary}
            stale={stale}
            disabled={actionBusy}
            actionsDisabled={pendingDispatchQueued}
            text={text}
            promptText={promptText}
            language={language}
            conflictSummary={conflictSummary}
            resolvingConflict={resolvingConflict}
            actions={barActions}
            individualActions={individualActions}
            directActions={directActions}
            onFill={(action) => {
              if (pendingDispatchQueued) return false;
              return options.fillRecord
                ? options.fillRecord(fillRecord(action))
                : options.fill(action.prompt);
            }}
            onFallbackInspect={onInspect}
            onRefresh={onRefresh}
            onOpenWatch={onOpenWatch}
            onWatch={onWatch}
            watchBusy={isWatchBusy}
            watchError={currentWatchError}
            watchLabel={
              watchableDecision?.kind === 'resume'
                ? text.bar.resumeWatch
                : text.bar.watch
            }
            watchDisabledReason={resumeUnavailableReason}
            onSaveTemplate={readOnly ? undefined : options.onSaveTemplate}
            requiresTemplateModeConfirmation={
              options.requiresTemplateModeConfirmation
            }
            onFocusComposer={options.focusEditor}
            onDismiss={() => {
              setWatchErrors((previous) => {
                if (!previous.has(owner)) return previous;
                const next = new Map(previous);
                next.delete(owner);
                return next;
              });
              dismissPrSuggestion(owner, key);
              onSyncEventInbox(session, target.url, attention.headSha, true);
            }}
            sessionId={session.sessionId}
            workspaceCwd={session.workspaceCwd}
            isArchived={session.isArchived}
            readOnly={readOnly}
            pr={pr}
            isDraft={attention.isDraft}
            openPrLink={resolvedOpenPrLink}
          />
        ),
      };
    }
  }

  return {
    barResult,
    detailsResult,
    barDetailsResult,
    suppressedPrNumbers,
    preflightTarget,
  };
}

export function usePrSuggestions(
  session: DaemonSessionSummary | undefined,
  language: WebShellLanguage,
  options: PrSuggestionOptions | undefined,
  visible: boolean,
  onInspect?: (button: HTMLButtonElement) => void,
  fillTracker?: PrSuggestionFillTracker,
  userIntervened = false,
) {
  const [handled, setHandled] = useState(new Map<string, string>());
  const [barPendingOwners, setBarPendingOwners] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [watchErrors, setWatchErrors] = useState<WatchErrorMap>(
    () => new Map(),
  );
  const [preflightByKey, setPreflightByKey] = useState<
    ReadonlyMap<string, PrConflictPreflightData>
  >(() => new Map());
  const [preflightRetryVersion, setPreflightRetryVersion] = useState(0);
  const [precompressBusyKeys, setPrecompressBusyKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [activePrecompress, setActivePrecompress] = useState<
    PrPrecompressStripState | undefined
  >(undefined);
  const [pendingDispatchStrip, setPendingDispatchStrip] = useState<
    PrPrecompressStripState | undefined
  >(undefined);
  const [pendingDispatchQueued, setPendingDispatchQueued] = useState(false);
  const barPendingOwnersRef = useRef<Set<string>>(new Set());
  const attemptedPreflightKeysRef = useRef<Set<string>>(new Set());
  const preflightRetryAttemptsRef = useRef<Map<string, number>>(new Map());
  const precompressRunsRef = useRef<Map<string, ActivePrecompressRun>>(
    new Map(),
  );
  const pendingDispatchRef = useRef<PendingPrDispatch | undefined>(undefined);
  const pendingRetryTimerRef = useRef<
    ReturnType<typeof setTimeout> | undefined
  >(undefined);
  const pendingDispatchAttemptsRef = useRef(0);
  const pendingAttemptedVersionRef = useRef(-1);
  const pendingObservationKeyRef = useRef<string | null>(null);
  const pendingWasBlockedRef = useRef(false);
  const [pendingDispatchVersion, setPendingDispatchVersion] = useState(0);
  const [unsent, setUnsent] = useState<{
    targetKey: string;
    prNumber: number;
    prompt: string;
    fillBlocked?: boolean;
  }>();
  const mountedRef = useRef(true);
  const hookOpenPrLink = usePrLinkOpener();
  const activeSessionId =
    options?.sessionTarget?.sessionId ?? session?.sessionId;
  const activeWorkspaceCwd =
    options?.sessionTarget?.workspaceCwd ?? session?.workspaceCwd;
  const activePrecompressTargetKey = `${activeSessionId ?? ''}\u0000${activeWorkspaceCwd ?? ''}`;
  const activePrecompressTargetKeyRef = useRef(activePrecompressTargetKey);
  activePrecompressTargetKeyRef.current = activePrecompressTargetKey;
  const hasPrecompress = Boolean(options?.precompress);
  const precompressSessionInvalid = Boolean(
    session && (session.isArchived || session.prsUnreadable),
  );
  const precompressSessionInvalidRef = useRef(precompressSessionInvalid);
  precompressSessionInvalidRef.current = precompressSessionInvalid;
  const userIntervenedRef = useRef(userIntervened);
  userIntervenedRef.current = userIntervened;
  const activeConflictPr = session
    ? openableSessionPrs(session.prs ?? []).find(
        (pr) =>
          pr.state === 'open' &&
          (pr.activity?.mergeable === 'conflicting' ||
            pr.activity?.mergeStateStatus === 'dirty'),
      )
    : undefined;
  const conflictOptimistic = usePrConflictOptimisticState(
    session && activeConflictPr
      ? {
          snapshot: {
            sessionId: session.sessionId,
            prNumber: activeConflictPr.number,
            headSha: activeConflictPr.activity?.headSha,
            observedAt: activeConflictPr.activity?.observedAt,
            hasConflict: true,
          },
        }
      : undefined,
  );
  const markConflictResolving = conflictOptimistic.markResolving;
  const clearPendingDispatch = useCallback(() => {
    const wasPending = pendingDispatchRef.current !== undefined;
    pendingDispatchRef.current = undefined;
    pendingDispatchAttemptsRef.current = 0;
    pendingAttemptedVersionRef.current = -1;
    pendingObservationKeyRef.current = null;
    pendingWasBlockedRef.current = false;
    if (pendingRetryTimerRef.current !== undefined) {
      clearTimeout(pendingRetryTimerRef.current);
      pendingRetryTimerRef.current = undefined;
    }
    if (wasPending && mountedRef.current) {
      setPendingDispatchQueued(false);
      setPendingDispatchStrip(undefined);
    }
  }, []);
  const queuePendingDispatch = useCallback((dispatch: PendingPrDispatch) => {
    if (pendingDispatchRef.current) return false;
    if (pendingRetryTimerRef.current !== undefined) {
      clearTimeout(pendingRetryTimerRef.current);
      pendingRetryTimerRef.current = undefined;
    }
    pendingDispatchAttemptsRef.current = 0;
    pendingObservationKeyRef.current = null;
    pendingWasBlockedRef.current = false;
    pendingDispatchRef.current = dispatch;
    setPendingDispatchQueued(true);
    setPendingDispatchStrip(
      dispatch.strip ? { ...dispatch.strip, phase: 'dispatching' } : undefined,
    );
    setPendingDispatchVersion((version) => version + 1);
    return true;
  }, []);
  const handleSkipPrecompress = useCallback(() => {
    const run = precompressRunsRef.current.get(
      activePrecompressTargetKeyRef.current,
    );
    if (!run || run.abortIntent) return;
    run.abortIntent = 'skip_compress';
    setActivePrecompress((previous) =>
      previous?.targetKey === run.targetKey
        ? { ...previous, pendingAction: 'skip' }
        : previous,
    );
    if (run.cancelSession) {
      try {
        void Promise.resolve(run.cancelSession(run.sessionId)).catch(() => {});
      } catch {
        // Ignore best-effort cancel errors; abort proceeds immediately.
      }
    }
    run.controller.abort();
  }, []);
  const handleCancelPrecompress = useCallback(() => {
    const run = precompressRunsRef.current.get(
      activePrecompressTargetKeyRef.current,
    );
    if (run && !run.abortIntent) {
      run.abortIntent = 'user_cancel';
      setActivePrecompress((previous) =>
        previous?.targetKey === run.targetKey
          ? { ...previous, pendingAction: 'cancel' }
          : previous,
      );
      if (run.cancelSession) {
        try {
          void Promise.resolve(run.cancelSession(run.sessionId)).catch(
            () => {},
          );
        } catch {
          // Ignore best-effort cancel errors; local cancel still clears state.
        }
      }
      run.controller.abort();
    }
    clearPendingDispatch();
  }, [clearPendingDispatch]);
  const setPrecompressBusyKey = useCallback(
    (targetKey: string, busy: boolean) => {
      setPrecompressBusyKeys((previous) => {
        if (previous.has(targetKey) === busy) return previous;
        const next = new Set(previous);
        if (busy) next.add(targetKey);
        else next.delete(targetKey);
        return next;
      });
    },
    [],
  );
  const workspaceRuntime = useOptionalWorkspaceRuntime();
  const inboxSyncClient = options?.inboxSyncClient ?? workspaceRuntime?.client;
  const inboxSyncWorkspaces =
    options?.inboxSyncWorkspaces ?? workspaceRuntime?.capabilities?.workspaces;
  const currentSession =
    options && session && !session.isArchived && !session.prsUnreadable
      ? session
      : undefined;
  const syncContext = {
    session: currentSession,
    watch: options?.watch ?? null,
    barPendingOwners,
    client: inboxSyncClient,
    workspaces: inboxSyncWorkspaces,
  };
  const syncContextRef = useRef(syncContext);
  syncContextRef.current = syncContext;
  const sessionCacheRef = useRef(new Map<string, DaemonSessionSummary>());
  useEffect(() => {
    if (!currentSession) return;
    const identity = getSessionIdentity(currentSession);
    sessionCacheRef.current.delete(identity);
    sessionCacheRef.current.set(identity, currentSession);
    if (sessionCacheRef.current.size > 16) {
      const oldest = sessionCacheRef.current.keys().next().value;
      if (oldest !== undefined) sessionCacheRef.current.delete(oldest);
    }
  }, [currentSession]);

  const syncEventInboxForPr = useCallback(
    (
      targetSession: DaemonSessionSummary,
      prUrl?: string,
      expectedHeadSha?: string,
      localOnly?: boolean,
    ) => {
      const current = syncContextRef.current;
      void syncSessionPrHandledInEventInbox({
        session: targetSession,
        prUrl,
        expectedHeadSha,
        localOnly,
        client: current.client,
        workspaces: current.workspaces,
      });
    },
    [],
  );

  const markHandled = useCallback(
    (owner: string, key: string, kind: PrSuggestionKind) => {
      const value = kind === 'analyze' ? `analysis:${key}` : key;
      setHandled((previous) => new Map(previous).set(owner, value));
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    const runs = precompressRunsRef.current;
    return () => {
      mountedRef.current = false;
      for (const run of runs.values()) {
        run.abortIntent ??= 'unmount';
        run.controller.abort();
      }
      runs.clear();
      clearPendingDispatch();
    };
  }, [clearPendingDispatch]);

  useEffect(() => {
    if (userIntervened) {
      clearPendingDispatch();
    }
    for (const [key, run] of precompressRunsRef.current) {
      if (userIntervened) {
        run.abortIntent ??= 'user_takeover';
        run.controller.abort();
      } else if (key !== activePrecompressTargetKey) {
        run.abortIntent ??= 'session_switch';
        run.controller.abort();
      } else if (precompressSessionInvalid) {
        run.abortIntent ??= 'session_invalid';
        run.controller.abort();
      } else if (!hasPrecompress) {
        run.abortIntent ??= 'config_removed';
        run.controller.abort();
      }
    }
  }, [
    activePrecompressTargetKey,
    hasPrecompress,
    precompressSessionInvalid,
    userIntervened,
    clearPendingDispatch,
  ]);

  useEffect(() => {
    if (unsent && unsent.targetKey !== activePrecompressTargetKey) {
      setUnsent(undefined);
    }
  }, [unsent, activePrecompressTargetKey]);

  useEffect(() => {
    const pending = pendingDispatchRef.current;
    if (!pending) return;
    if (
      activeSessionId !== pending.sessionId ||
      activeWorkspaceCwd !== pending.workspaceCwd
    ) {
      clearPendingDispatch();
    }
  }, [activeSessionId, activeWorkspaceCwd, clearPendingDispatch]);

  useEffect(() => {
    const pending = pendingDispatchRef.current;
    if (!pending || !options) return;
    if (
      activeSessionId !== pending.sessionId ||
      activeWorkspaceCwd !== pending.workspaceCwd
    ) {
      clearPendingDispatch();
      return;
    }
    if (
      !session ||
      session.sessionId !== pending.sessionId ||
      session.workspaceCwd !== pending.workspaceCwd ||
      session.hasActivePrompt ||
      session.prsUnreadable ||
      options.preparing ||
      options.submitBlocked
    ) {
      pendingWasBlockedRef.current = true;
      if (pendingRetryTimerRef.current !== undefined) {
        clearTimeout(pendingRetryTimerRef.current);
        pendingRetryTimerRef.current = undefined;
      }
      return;
    }
    // Revalidate before every attempt, including retries parked across a PR refresh.
    const matches = openableSessionPrs(session.prs ?? []).filter(
      (pr) => pr.number === pending.prNumber,
    );
    const current = matches.length === 1 ? matches[0] : undefined;
    const phase = options.watch
      ? findWatchForPr(options.watch.watchIndex, pending.prUrl)?.phase
      : undefined;
    if (
      options.readOnly ||
      session.isArchived ||
      current?.state !== 'open' ||
      phase === 'closed' ||
      phase === 'merged' ||
      normalizePrUrlKey(current.url) !== normalizePrUrlKey(pending.prUrl) ||
      current.activity?.headSha !== pending.headSha ||
      current.baseRefName !== pending.baseRefName ||
      (pending.requiresConflict && current.activity.mergeable !== 'conflicting')
    ) {
      clearPendingDispatch();
      setUnsent({
        targetKey: activePrecompressTargetKey,
        prNumber: pending.prNumber,
        prompt: pending.prompt,
      });
      return;
    }
    const observationKey = pendingObservationKey(session);
    const observationChanged =
      pendingObservationKeyRef.current !== null &&
      pendingObservationKeyRef.current !== observationKey;
    const blockedTransition = pendingWasBlockedRef.current;
    if (blockedTransition || observationChanged) {
      if (pendingRetryTimerRef.current !== undefined) {
        clearTimeout(pendingRetryTimerRef.current);
        pendingRetryTimerRef.current = undefined;
      }
      pendingDispatchAttemptsRef.current = 0;
      pendingAttemptedVersionRef.current = -1;
    } else if (pendingAttemptedVersionRef.current === pendingDispatchVersion) {
      pendingObservationKeyRef.current = observationKey;
      return;
    }
    pendingWasBlockedRef.current = false;
    pendingObservationKeyRef.current = observationKey;
    pendingAttemptedVersionRef.current = pendingDispatchVersion;
    let accepted: boolean | 'deferred' = false;
    const latestObservedAt = current.activity.observedAt;
    const dispatchCommit = () => {
      if (pendingDispatchRef.current === pending) clearPendingDispatch();
      pending.commit(latestObservedAt);
    };
    try {
      pending.track?.();
      accepted = options.submit(pending.prompt, dispatchCommit);
    } catch {
      accepted = false;
    }
    if (accepted === 'deferred') {
      if (pendingDispatchRef.current === pending) clearPendingDispatch();
      return;
    }
    if (accepted) {
      if (pendingDispatchRef.current === pending) clearPendingDispatch();
    } else {
      const attempt = pendingDispatchAttemptsRef.current + 1;
      if (attempt > MAX_PENDING_DISPATCH_RETRIES) {
        pendingDispatchAttemptsRef.current = 0;
        return;
      }
      pendingDispatchAttemptsRef.current = attempt;
      if (pendingRetryTimerRef.current === undefined && mountedRef.current) {
        pendingRetryTimerRef.current = setTimeout(
          () => {
            pendingRetryTimerRef.current = undefined;
            if (mountedRef.current) {
              setPendingDispatchVersion((version) => version + 1);
            }
          },
          500 * 2 ** (attempt - 1),
        );
      }
    }
  }, [
    pendingDispatchVersion,
    activePrecompressTargetKey,
    activeSessionId,
    activeWorkspaceCwd,
    options,
    session,
    clearPendingDispatch,
  ]);

  useEffect(() => {
    if (!fillTracker) return;
    return fillTracker.subscribeHandled((target) => {
      const { owner, key, kind } = target;
      // Match the submitted session, PR and head captured at fill time rather
      // than volatile suggestion keys that change when the bar hides.
      const current = syncContextRef.current;
      const sessionId = target.sessionId ?? current.session?.sessionId;
      const workspaceCwd = target.workspaceCwd ?? current.session?.workspaceCwd;
      const identity =
        sessionId && workspaceCwd
          ? getSessionIdentity({ sessionId, workspaceCwd })
          : undefined;
      const targetSession = identity
        ? current.session && getSessionIdentity(current.session) === identity
          ? current.session
          : sessionCacheRef.current.get(identity)
        : undefined;
      const admittedPr =
        kind === 'conflict' && targetSession && target.prUrl
          ? openableSessionPrs(targetSession.prs ?? []).find(
              (pr) => pr.url === target.prUrl,
            )
          : undefined;
      const admittedAttention =
        admittedPr && targetSession
          ? derivePrAttention(targetSession.sessionId, admittedPr)
          : undefined;
      const admittedObservedAt = admittedPr?.activity?.observedAt;
      if (
        admittedPr &&
        admittedAttention?.hasConflict &&
        admittedObservedAt &&
        targetSession
      ) {
        markConflictResolving({
          sessionId: targetSession.sessionId,
          prNumber: admittedPr.number,
          headSha:
            admittedAttention.headSha ??
            admittedPr.activity?.headSha ??
            target.prHeadSha,
          observedAt: admittedObservedAt,
        });
      } else {
        markHandled(owner, key, kind);
      }
      if (kind === 'analyze' || kind === 'comment') return;
      if (!targetSession) return;
      // A legacy fill without a captured head must not sync against the live
      // head; only ack/cancel with the head recorded at fill time.
      if (!target.prHeadSha) return;
      if (target.prUrl) {
        syncEventInboxForPr(targetSession, target.prUrl, target.prHeadSha);
        return;
      }
      for (const candidate of prSuggestionCandidates(
        targetSession,
        current.watch,
        current.barPendingOwners,
      )) {
        if (candidate.owner === owner) {
          syncEventInboxForPr(
            targetSession,
            candidate.target.url,
            target.prHeadSha,
          );
          return;
        }
      }
    });
  }, [fillTracker, markHandled, syncEventInboxForPr, markConflictResolving]);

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
  const eligible = visible && currentSession && !currentSession.hasActivePrompt;
  useEffect(() => {
    if (!eligible) return;
    for (const pr of openableSessionPrs(currentSession.prs ?? [])) {
      if (pr.state === 'open')
        ensurePrAttentionBaseline(currentSession.sessionId, pr);
    }
  }, [eligible, currentSession?.sessionId, currentSession?.prs]);

  const computation =
    eligible && options
      ? computePrSuggestions({
          session: currentSession,
          options,
          language,
          hookOpenPrLink,
          handled,
          barPendingOwners,
          watchErrors,
          onInspect,
          onSyncEventInbox: syncEventInboxForPr,
          setBarPendingOwners,
          setWatchErrors,
          barPendingOwnersRef,
          preflightByKey,
          conflictOptimistic,
          precompressRunsRef,
          activePrecompressTargetKeyRef,
          precompressSessionInvalidRef,
          userIntervenedRef,
          precompressBusyKeys,
          setPrecompressBusyKey,
          setActivePrecompress,
          pendingDispatchQueued,
          queuePendingDispatch,
          mountedRef,
          fillTracker,
        })
      : undefined;

  const preflightTarget = computation?.preflightTarget;
  const preflightScopeKey = preflightTarget?.scopeKey;
  const preflightFetcher = options?.preflightConflict;
  const hasPreflightFetcher = Boolean(preflightFetcher);
  const preflightTargetRef = useRef<PreflightTarget | undefined>(undefined);
  preflightTargetRef.current = preflightTarget;
  const preflightFetcherRef = useRef<PrConflictPreflightFetcher | undefined>(
    undefined,
  );
  preflightFetcherRef.current = preflightFetcher;
  useEffect(() => {
    if (!preflightScopeKey || !preflightFetcherRef.current) return;
    const target = preflightTargetRef.current;
    if (!target || target.scopeKey !== preflightScopeKey) return;
    const attemptedKeys = attemptedPreflightKeysRef.current;
    if (attemptedKeys.has(preflightScopeKey)) return;
    attemptedKeys.add(preflightScopeKey);
    if (attemptedKeys.size > MAX_CACHED_PREFLIGHT_ENTRIES) {
      const oldest = attemptedKeys.values().next().value;
      if (oldest !== undefined) {
        attemptedKeys.delete(oldest);
      }
    }
    let settled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    void probePrConflictPreflight(preflightFetcherRef.current, {
      ...target.request,
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      settled = true;
      if (!result) {
        attemptedKeys.delete(preflightScopeKey);
        const retryAttempts = preflightRetryAttemptsRef.current;
        const attempt = (retryAttempts.get(preflightScopeKey) ?? 0) + 1;
        if (attempt >= MAX_CONFLICT_PREFLIGHT_ATTEMPTS) {
          retryAttempts.delete(preflightScopeKey);
          return;
        }
        retryAttempts.set(preflightScopeKey, attempt);
        if (retryAttempts.size > MAX_CACHED_PREFLIGHT_ENTRIES) {
          const oldest = retryAttempts.keys().next().value;
          if (oldest !== undefined) retryAttempts.delete(oldest);
        }
        if (mountedRef.current) {
          retryTimer = setTimeout(
            () => {
              if (mountedRef.current) {
                setPreflightRetryVersion((version) => version + 1);
              }
            },
            2000 * 2 ** (attempt - 1),
          );
        }
        return;
      }
      preflightRetryAttemptsRef.current.delete(preflightScopeKey);
      if (!mountedRef.current) return;
      setPreflightByKey((previous) => {
        const next = new Map(previous);
        next.set(preflightScopeKey, result);
        while (next.size > MAX_CACHED_PREFLIGHT_ENTRIES) {
          const oldest = next.keys().next().value;
          if (oldest === undefined) break;
          next.delete(oldest);
        }
        return next;
      });
    });
    return () => {
      controller.abort();
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      if (!settled) {
        attemptedKeys.delete(preflightScopeKey);
      }
    };
  }, [preflightScopeKey, hasPreflightFetcher, preflightRetryVersion]);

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

  const visiblePrecompressState =
    activePrecompress?.targetKey === activePrecompressTargetKey
      ? activePrecompress
      : pendingDispatchStrip?.targetKey === activePrecompressTargetKey
        ? pendingDispatchStrip
        : undefined;
  const precompressStrip = visiblePrecompressState ? (
    <PrPrecompressStatusStrip
      state={visiblePrecompressState}
      language={language}
      onSkip={handleSkipPrecompress}
      onCancel={handleCancelPrecompress}
    />
  ) : undefined;

  if (unsent && options && unsent.targetKey === activePrecompressTargetKey) {
    const text = prMessages[language];
    return {
      precompressStrip,
      recovery: (
        <PrPromptEditDialog
          open
          changedPrNumber={unsent.prNumber}
          value={unsent.prompt}
          disabled={!!options.readOnly || !!session?.isArchived}
          saving={false}
          canSaveTemplate={false}
          text={text}
          saveError={unsent.fillBlocked ? text.bar.fillBlocked : undefined}
          onOpenChange={(open) => {
            if (!open) setUnsent(undefined);
          }}
          onChange={(prompt) =>
            setUnsent({ ...unsent, prompt, fillBlocked: false })
          }
          onFillOnce={() => {
            if (options.fill(unsent.prompt)) setUnsent(undefined);
            else setUnsent({ ...unsent, fillBlocked: true });
          }}
        />
      ),
    };
  }
  if (!computation?.barResult && !computation?.detailsResult) {
    return precompressStrip ? { precompressStrip } : undefined;
  }
  return {
    barPrNumber: computation.barResult?.prNumber,
    suppressedPrNumbers: computation.suppressedPrNumbers,
    staleAt: computation.barResult?.staleAt,
    bar: computation.barResult?.element,
    details: computation.detailsResult,
    barDetails: computation.barDetailsResult,
    precompressStrip,
  };
}
