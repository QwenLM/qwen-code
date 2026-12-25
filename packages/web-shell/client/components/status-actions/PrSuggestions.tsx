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
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context';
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
  submit: EditorHandle['selectFollowupChip'];
  clear: () => void;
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
  mountedRef,
  fillTracker,
}: ComputePrSuggestionsParams): PrSuggestionComputation {
  const { watch, submit, clear } = options;
  const text = prMessages[language];
  const templates = extractPrActionTemplates(options.actionTemplates);
  let barResult: PrSuggestionBarResult | undefined;
  let detailsResult: ReactNode | undefined;
  let barDetailsResult: ReactNode | undefined;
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

    const resolveBarAction = (
      kind: PrSuggestionKind,
    ): PrSuggestionBarAction => {
      const builtInPrompt = prPrompt(
        text,
        kind,
        target.url,
        attention,
        watchIntervention,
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

    if (needDetails || needBar) {
      const detailActions = barActions.map(({ kind, prompt }) => ({
        kind,
        label: `PR #${target.number}: ${text.labels[kind]}`,
        prompt,
      }));
      const renderDetails = () => (
        <FollowupSuggestions
          key={owner + key}
          disabled={options.preparing}
          suggestions={detailActions}
          icon={GitPullRequestIcon}
          showSendControls
          onSelect={(label, edited) => {
            const action = detailActions.find((item) => item.label === label);
            if (!action) return false;
            const record: PrSuggestionFillRecord = {
              owner,
              key,
              kind: action.kind,
              prompt: action.prompt,
              sessionId: session.sessionId,
              workspaceCwd: session.workspaceCwd,
              prUrl: target.url,
              prHeadSha: attention.headSha,
            };
            const previous = fillTracker?.getLastFill() ?? null;
            fillTracker?.track(record);
            // Editor commit only clears the draft and tracked record; handled
            // marking and inbox sync run at daemon admission via commitPr.
            const ok = submit(edited ?? action.prompt, () => {
              fillTracker?.untrack(record);
              clear();
            });
            if (!ok && fillTracker) fillTracker.untrack(record, previous);
            return ok;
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
          ? () => watch.openWatch(entry)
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
                await watch.startInSession({
                  prompt: watchableDecision.prompt,
                  sessionId: session.sessionId,
                  workspaceCwd: session.workspaceCwd,
                  surfaceFailure: true,
                });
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
            disabled={options.preparing}
            text={text}
            actions={barActions}
            individualActions={individualActions}
            directActions={directActions}
            onFill={(action) => {
              const record: PrSuggestionFillRecord = {
                owner,
                key,
                kind: action.kind,
                prompt: action.prompt,
                sessionId: session.sessionId,
                workspaceCwd: session.workspaceCwd,
                prUrl: target.url,
                prHeadSha: attention.headSha,
              };
              return options.fillRecord
                ? options.fillRecord(record)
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

  return { barResult, detailsResult, barDetailsResult, suppressedPrNumbers };
}

export function usePrSuggestions(
  session: DaemonSessionSummary | undefined,
  language: WebShellLanguage,
  options: PrSuggestionOptions | undefined,
  visible: boolean,
  onInspect?: (button: HTMLButtonElement) => void,
  fillTracker?: PrSuggestionFillTracker,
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
  const hookOpenPrLink = usePrLinkOpener();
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
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!fillTracker) return;
    return fillTracker.subscribeHandled((target) => {
      const { owner, key, kind } = target;
      markHandled(owner, key, kind);
      if (kind === 'analyze') return;
      // Match the submitted session, PR and head captured at fill time rather
      // than volatile suggestion keys that change when the bar hides.
      const current = syncContextRef.current;
      const sessionId = target.sessionId ?? current.session?.sessionId;
      const workspaceCwd = target.workspaceCwd ?? current.session?.workspaceCwd;
      if (!sessionId || !workspaceCwd) return;
      const identity = getSessionIdentity({ sessionId, workspaceCwd });
      const targetSession =
        current.session && getSessionIdentity(current.session) === identity
          ? current.session
          : sessionCacheRef.current.get(identity);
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
  }, [fillTracker, markHandled, syncEventInboxForPr]);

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
          mountedRef,
          fillTracker,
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
    barDetails: computation.barDetailsResult,
  };
}
