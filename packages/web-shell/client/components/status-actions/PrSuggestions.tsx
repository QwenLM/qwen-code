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
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { WebShellLanguage } from '../../i18n-language';
import {
  formatPrReasonSummary,
  prMessages,
  prPrompt,
  type PrConflictPromptDetails,
} from './pr-messages';
import {
  runPrActionPrecompress,
  type RunPrActionPrecompressInput,
} from '../../utils/pr-action-precompress';
import { usePrConflictOptimisticState } from './pr-conflict-bar-state';
import { buildConflictBarSummaryFromPreflight } from './pr-suggestion-runtime';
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
  matchesHexShaPrefix,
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

export const DEFAULT_CONFLICT_PREFLIGHT_TIMEOUT_MS = 2500;
const MAX_CACHED_PREFLIGHT_ENTRIES = 16;

export interface PrConflictPreflightData {
  readonly status: 'clean' | 'conflicting' | 'unavailable';
  readonly reason?: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly headSha?: string;
  readonly behindCount?: number;
  readonly aheadCount?: number;
  readonly isShallow?: boolean;
  readonly partialCloneFilter?: string;
  readonly conflictedFiles?: readonly string[];
  readonly totalConflictedFiles?: number;
  readonly truncated?: boolean;
}

export interface PrConflictPreflightRequest {
  readonly workspaceCwd: string;
  readonly sessionId: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly baseRef?: string;
  readonly headRefName?: string;
  readonly headSha?: string;
  readonly signal?: AbortSignal;
}

export type PrConflictPreflightFetcher = (
  request: PrConflictPreflightRequest,
) => Promise<PrConflictPreflightData | null | undefined>;

export interface PrSuggestionTarget {
  readonly sessionId?: string;
  readonly workspaceCwd?: string;
}

export interface PrSuggestionOptions {
  watch: AutofixPrContextValue | null;
  preparing?: boolean;
  /** Actual active session/workspace, independent of PR bar visibility. */
  readonly sessionTarget?: PrSuggestionTarget;
  fill: (prompt: string) => boolean;
  submit: EditorHandle['selectFollowupChip'];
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

export function buildWorkspaceConflictPreflightPath(
  workspaceSelector: string,
  query?: { readonly sessionId?: string; readonly baseRef?: string },
): string {
  const base = `/workspaces/${encodeURIComponent(workspaceSelector)}/git/conflict-preflight`;
  const params = new URLSearchParams();
  if (query?.sessionId) params.set('sessionId', query.sessionId);
  if (query?.baseRef) params.set('baseRef', query.baseRef);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

function isValidConflictPreflightData(
  value: PrConflictPreflightData | null | undefined,
  headSha?: string,
): value is PrConflictPreflightData {
  if (!value) return false;
  const { status, conflictedFiles } = value;
  return (
    (status === 'clean' ||
      status === 'conflicting' ||
      status === 'unavailable') &&
    (!headSha || matchesHexShaPrefix(value.headSha, headSha)) &&
    [value.headRef, value.baseRef, value.partialCloneFilter].every(
      (field) => field === undefined || typeof field === 'string',
    ) &&
    (conflictedFiles === undefined ||
      (Array.isArray(conflictedFiles) &&
        conflictedFiles.every((file) => typeof file === 'string')))
  );
}

/**
 * Fail-open bounded conflict preflight probe. Returns `null` on timeout,
 * abort, malformed response, or any transport error so suggestion actions
 * never block on preflight availability.
 */
export async function probePrConflictPreflight(
  fetcher: PrConflictPreflightFetcher | undefined,
  request: PrConflictPreflightRequest,
  options?: { readonly timeoutMs?: number },
): Promise<PrConflictPreflightData | null> {
  if (!fetcher || request.signal?.aborted) return null;
  const timeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_CONFLICT_PREFLIGHT_TIMEOUT_MS;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  request.signal?.addEventListener('abort', onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    const result = await Promise.race([
      Promise.resolve()
        .then(() => fetcher({ ...request, signal: controller.signal }))
        .catch(() => null),
      timeoutPromise,
    ]);
    return isValidConflictPreflightData(result, request.headSha)
      ? result
      : null;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    request.signal?.removeEventListener('abort', onParentAbort);
  }
}

export function buildConflictPromptDetails(
  pr: { readonly headRefName?: string; readonly baseRefName?: string },
  preflight?: PrConflictPreflightData | null,
): PrConflictPromptDetails | undefined {
  const headRefName = pr.headRefName?.trim() || preflight?.headRef?.trim();
  const preflightBaseRef = preflight?.baseRef?.trim() || undefined;
  const baseRefName = preflightBaseRef || pr.baseRefName?.trim() || undefined;
  const behindCount =
    typeof preflight?.behindCount === 'number' &&
    Number.isSafeInteger(preflight.behindCount) &&
    preflight.behindCount > 0
      ? preflight.behindCount
      : undefined;
  const conflictedFiles =
    preflight?.status === 'conflicting' && preflight.conflictedFiles?.length
      ? preflight.conflictedFiles
      : undefined;
  const shallowUnrelatedHistories =
    preflight?.status === 'unavailable' &&
    preflight.reason === 'shallow_unrelated_histories';
  const partialCloneFilter = preflight?.partialCloneFilter?.trim() || undefined;

  if (
    !headRefName &&
    !baseRefName &&
    behindCount === undefined &&
    !conflictedFiles &&
    !shallowUnrelatedHistories &&
    !partialCloneFilter
  ) {
    return undefined;
  }
  return {
    ...(headRefName ? { headRefName } : {}),
    ...(baseRefName ? { baseRefName } : {}),
    ...(preflightBaseRef ? { baseRefResolved: true } : {}),
    ...(behindCount !== undefined ? { behindCount } : {}),
    ...(conflictedFiles
      ? {
          conflictedFiles,
          ...(preflight?.totalConflictedFiles !== undefined
            ? { conflictedFilesTotal: preflight.totalConflictedFiles }
            : {}),
          ...(preflight?.truncated ? { conflictedFilesTruncated: true } : {}),
        }
      : {}),
    ...(shallowUnrelatedHistories ? { shallowUnrelatedHistories: true } : {}),
    ...(partialCloneFilter ? { partialCloneFilter } : {}),
  };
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

interface PrSuggestionBarResult {
  prNumber: number;
  staleAt?: number;
  owner: string;
  key: string;
  element: ReactNode;
}

interface PreflightTarget {
  readonly scopeKey: string;
  readonly request: PrConflictPreflightRequest;
}

interface PendingPrDispatch {
  readonly sessionId: string;
  readonly workspaceCwd: string;
  readonly prompt: string;
  readonly commit: () => void;
}

interface PrSuggestionComputation {
  barResult?: PrSuggestionBarResult;
  detailsResult?: ReactNode;
  suppressedPrNumbers: Set<number>;
  preflightTarget?: PreflightTarget;
}

interface ComputePrSuggestionsParams {
  session: DaemonSessionSummary;
  options: PrSuggestionOptions;
  language: WebShellLanguage;
  handled: ReadonlyMap<string, string>;
  barPendingOwners: ReadonlySet<string>;
  watchErrors: WatchErrorMap;
  preflightByKey: ReadonlyMap<string, PrConflictPreflightData>;
  conflictOptimistic: ReturnType<typeof usePrConflictOptimisticState>;
  precompressBusyRef: MutableRefObject<boolean>;
  onInspect?: (button: HTMLButtonElement) => void;
  setHandled: Dispatch<SetStateAction<Map<string, string>>>;
  setBarPendingOwners: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setWatchErrors: Dispatch<SetStateAction<WatchErrorMap>>;
  barPendingOwnersRef: MutableRefObject<Set<string>>;
  queuePendingDispatch: (dispatch: PendingPrDispatch) => void;
  mountedRef: MutableRefObject<boolean>;
}

function isFixSubmitKind(kind: string): boolean {
  return kind !== 'comment' && kind !== 'analyze';
}

function isConflictSubmitKind(kind: string, hasConflict: boolean): boolean {
  return (
    kind === 'conflict' || ((kind === 'all' || kind === 'deep') && hasConflict)
  );
}

function computePrSuggestions({
  session,
  options,
  language,
  handled,
  barPendingOwners,
  watchErrors,
  preflightByKey,
  conflictOptimistic,
  precompressBusyRef,
  onInspect,
  setHandled,
  setBarPendingOwners,
  setWatchErrors,
  barPendingOwnersRef,
  queuePendingDispatch,
  mountedRef,
}: ComputePrSuggestionsParams): PrSuggestionComputation {
  const { watch, submit, clear } = options;
  const text = prMessages[language];
  const promptText = prMessages[options.promptLanguage ?? language];
  const now = Date.now();
  const prs = openableSessionPrs(session.prs ?? []).reverse();
  let barResult: PrSuggestionBarResult | undefined;
  let detailsResult: ReactNode | undefined;
  let preflightTarget: PreflightTarget | undefined;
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

    const headRefName = pr.headRefName ?? entry?.watch.headRefName;
    const baseRefName = pr.baseRefName;
    const preflightScopeKey = JSON.stringify([
      session.workspaceCwd,
      session.sessionId,
      target.url,
      attention.headSha ?? '',
      baseRefName ?? '',
      pr.activity.observedAt ?? '',
    ]);
    const staticPreflight = lookupStaticPreflight(
      options.conflictPreflight,
      pr.url,
      target.url,
      prKey,
    );
    const resolvedPreflight =
      staticPreflight ?? preflightByKey.get(preflightScopeKey);
    if (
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

    const promptsByKind = activeKinds.map((kind) => ({
      kind,
      prompt: prPrompt(
        promptText,
        kind,
        target.url,
        attention,
        isConflictSubmitKind(kind, attention.hasConflict)
          ? conflictDetails
          : undefined,
      ),
    }));

    const observedAt = pr.activity.observedAt;
    const conflictSummary = attention.hasConflict
      ? buildConflictBarSummaryFromPreflight(resolvedPreflight)
      : undefined;
    const resolvingConflict =
      attention.hasConflict &&
      conflictOptimistic.isResolving({
        sessionId: session.sessionId,
        prNumber: target.number,
        headSha: attention.headSha,
        observedAt,
        hasConflict: attention.hasConflict,
      });

    if (needDetails && !resolvingConflict) {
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
            const prompt = edited ?? action.prompt;
            const commit = () => {
              if (isConflictSubmitKind(action.kind, attention.hasConflict)) {
                conflictOptimistic.markResolving({
                  sessionId: session.sessionId,
                  prNumber: target.number,
                  headSha: attention.headSha,
                  observedAt,
                });
              } else {
                const value =
                  action.kind === 'analyze' ? `analysis:${key}` : key;
                setHandled((previous) => new Map(previous).set(owner, value));
              }
              clear();
            };
            const dispatchNow = () => submit(prompt, commit);
            if (options.precompress && isFixSubmitKind(action.kind)) {
              if (precompressBusyRef.current) return false;
              precompressBusyRef.current = true;
              const precompressInput = options.precompress;
              void runPrActionPrecompress(precompressInput)
                .catch(() => undefined)
                .finally(() => {
                  precompressBusyRef.current = false;
                  if (mountedRef.current) {
                    queuePendingDispatch({
                      sessionId: session.sessionId,
                      workspaceCwd: session.workspaceCwd,
                      prompt,
                      commit,
                    });
                  }
                });
              return true;
            }
            return dispatchNow();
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
            language={language}
            conflictSummary={conflictSummary}
            resolvingConflict={resolvingConflict}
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

  return { barResult, detailsResult, suppressedPrNumbers, preflightTarget };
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
  const [preflightByKey, setPreflightByKey] = useState<
    ReadonlyMap<string, PrConflictPreflightData>
  >(() => new Map());
  const [preflightRetryVersion, setPreflightRetryVersion] = useState(0);
  const barPendingOwnersRef = useRef<Set<string>>(new Set());
  const attemptedPreflightKeysRef = useRef<Set<string>>(new Set());
  const precompressBusyRef = useRef(false);
  const pendingDispatchRef = useRef<PendingPrDispatch | undefined>(undefined);
  const pendingRetryTimerRef = useRef<
    ReturnType<typeof setTimeout> | undefined
  >(undefined);
  const [pendingDispatchVersion, setPendingDispatchVersion] = useState(0);
  const mountedRef = useRef(true);
  const activeSessionId =
    options?.sessionTarget?.sessionId ?? session?.sessionId;
  const activeWorkspaceCwd =
    options?.sessionTarget?.workspaceCwd ?? session?.workspaceCwd;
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

  const clearPendingDispatch = useCallback(() => {
    pendingDispatchRef.current = undefined;
    if (pendingRetryTimerRef.current !== undefined) {
      clearTimeout(pendingRetryTimerRef.current);
      pendingRetryTimerRef.current = undefined;
    }
  }, []);
  const queuePendingDispatch = useCallback((dispatch: PendingPrDispatch) => {
    if (pendingRetryTimerRef.current !== undefined) {
      clearTimeout(pendingRetryTimerRef.current);
      pendingRetryTimerRef.current = undefined;
    }
    pendingDispatchRef.current = dispatch;
    setPendingDispatchVersion((version) => version + 1);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPendingDispatch();
    };
  }, [clearPendingDispatch]);

  useEffect(() => {
    const pending = pendingDispatchRef.current;
    if (!pending) return;
    if (
      !options ||
      activeSessionId !== pending.sessionId ||
      activeWorkspaceCwd !== pending.workspaceCwd
    ) {
      clearPendingDispatch();
    }
  }, [activeSessionId, activeWorkspaceCwd, options, clearPendingDispatch]);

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
      options.preparing
    ) {
      return;
    }
    let accepted = false;
    try {
      accepted = options.submit(pending.prompt, pending.commit);
    } catch {
      accepted = false;
    }
    if (accepted) {
      if (pendingDispatchRef.current === pending) clearPendingDispatch();
    } else if (
      pendingRetryTimerRef.current === undefined &&
      mountedRef.current
    ) {
      pendingRetryTimerRef.current = setTimeout(() => {
        pendingRetryTimerRef.current = undefined;
        if (mountedRef.current) {
          setPendingDispatchVersion((version) => version + 1);
        }
      }, 500);
    }
  }, [
    pendingDispatchVersion,
    activeSessionId,
    activeWorkspaceCwd,
    options,
    session,
    clearPendingDispatch,
  ]);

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
          preflightByKey,
          conflictOptimistic,
          precompressBusyRef,
          onInspect,
          setHandled,
          setBarPendingOwners,
          setWatchErrors,
          barPendingOwnersRef,
          queuePendingDispatch,
          mountedRef,
        })
      : undefined;

  const preflightTarget = computation?.preflightTarget;
  const preflightScopeKey = preflightTarget?.scopeKey;
  const preflightFetcher = options?.preflightConflict;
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
        if (mountedRef.current) {
          retryTimer = setTimeout(() => {
            if (mountedRef.current) {
              setPreflightRetryVersion((version) => version + 1);
            }
          }, 2000);
        }
        return;
      }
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
  }, [preflightScopeKey, preflightFetcher, preflightRetryVersion]);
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
