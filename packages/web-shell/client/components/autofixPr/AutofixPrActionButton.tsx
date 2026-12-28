/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ClockIcon,
  EyeIcon,
  RotateCwIcon,
  WrenchIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  canonicalKey,
  buildAutofixPrRestartCommand,
  buildAutofixPrStartCommand,
  findWatchForPr,
  isPrOpenForAutofix,
  isWatchActivePhase,
  nonEmptyCwd,
  normalizePrUrlKey,
  parseAutofixPrInput,
  resolveSessionAutofixPrAction,
  resumeCommand,
  type IndexedAutofixPrWatch,
} from '../../utils/autofixPrWatches';
import {
  getAutofixWatchListForWorkspace,
  isAutofixWatchStateReady,
  useAutofixPrOptional,
  type AutofixPrDirectStartRequest,
} from './AutofixPrContext';
import { AutofixPrWatchDetails } from './AutofixPrWatchDetails';
import { indexAuditEntriesByPrKey } from './watch-fleet-audit';
import {
  classifyPrDecisionBucket,
  type WatchFleetPrActivityInput,
} from './watch-fleet-model';
import styles from './AutofixPrActionButton.module.css';

export interface AutofixPrTargetSession {
  sessionId: string;
  isArchived?: boolean;
  worktreeRemoved?: boolean;
}

export interface AutofixPrActionButtonProps {
  prNumber: number;
  prUrl: string;
  prState?: string;
  /** Optional PR review/CI/mergeable metadata to surface a Ready to Merge badge. */
  prActivity?: WatchFleetPrActivityInput;
  workspaceCwd?: string;
  /**
   * When present, dispatch autofix/resume into this session in place (matching
   * the session overflow menu) instead of opening a dedicated session.
   */
  targetSession?: AutofixPrTargetSession;
  /** Highlight unwatched open PRs that already need attention (e.g. failing CI). */
  prominent?: boolean;
  /** Slightly tighter padding for dense hover tooltips. */
  compact?: boolean;
  tabIndex?: number;
  /** Called immediately when the user activates the button (e.g. close popover/dialog). */
  onTriggered?: () => void;
  /** Called after a start dispatch succeeds, before the watch list refreshes. */
  onStarted?: () => void;
}

/**
 * State-aware `/autofix-pr` trigger shared by PR surfaces:
 * - active watch → inspect before navigating or dispatching
 * - idle watch → Resume button running `/autofix-pr resume <n>`
 * - unwatched or ended open PR → Autofix button running `/autofix-pr <url>`
 *   (in a new session on cross-session PR lists, or in place inside
 *   `targetSession` on session-owned surfaces)
 */
export function AutofixPrActionButton({
  prNumber,
  prUrl,
  prState,
  prActivity,
  workspaceCwd,
  targetSession,
  prominent = false,
  compact = false,
  tabIndex,
  onTriggered,
  onStarted,
}: AutofixPrActionButtonProps) {
  const ctx = useAutofixPrOptional();
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  if (!ctx || !isPrOpenForAutofix(prState)) return null;
  const parsedPrUrl = parseAutofixPrInput(prUrl);
  if (!parsedPrUrl || parsedPrUrl.kind !== 'url') return null;
  const canonicalPrUrl = parsedPrUrl.url;
  const prKey = normalizePrUrlKey(canonicalPrUrl);

  const surfaceCwd = nonEmptyCwd(workspaceCwd);
  const fleet = ctx.fleet;
  const fleetItem = prKey
    ? fleet?.snapshot?.items.find((item) => item.prKey === prKey)
    : undefined;
  const isFleetPending = Boolean(prKey && fleet?.pendingPrKeys.has(prKey));
  const isFleetAdmitted = Boolean(prKey && fleet?.admittedPrKeys.has(prKey));
  const isLocallyStarted = Boolean(
    prKey && ctx.locallyStartedPrKeys?.has(canonicalKey(prKey)),
  );
  const isFleetQueued = Boolean(
    (prKey && fleet?.queuedPrKeys.has(prKey)) || fleetItem?.state === 'queued',
  );
  const isBusy = busy || isFleetPending || isFleetAdmitted || isLocallyStarted;

  const runAction = (work: () => Promise<void>) => {
    if (isBusy) return;
    setBusy(true);
    setActionError(null);
    onTriggered?.();
    void work()
      .catch(() => undefined)
      .finally(() => {
        if (aliveRef.current) setBusy(false);
      });
  };

  const dispatchFleetStart = (request: AutofixPrDirectStartRequest) =>
    fleet!.startWatchNonPreemptive(request).then((outcome) => {
      if (outcome.ok && !outcome.alreadyInFlight) {
        if (prKey) ctx.markLocallyStarted?.(prKey);
        onStarted?.();
      } else if (!outcome.ok && !outcome.cancelled && aliveRef.current) {
        setActionError(
          outcome.paused
            ? t('autofixPrWatches.fleetPaused')
            : (outcome.error ?? t('autofixPrWatches.startFailed')),
        );
      }
    });

  let decision:
    | { kind: 'open'; entry: IndexedAutofixPrWatch }
    | { kind: 'resume'; hint: string; dispatch: () => Promise<void> }
    | { kind: 'start'; hint: string; dispatch: () => Promise<void> }
    | null = null;

  if (targetSession) {
    const targetSessionId = targetSession.sessionId.trim();
    const resolved = resolveSessionAutofixPrAction({
      prUrl: canonicalPrUrl,
      prState,
      sessionId: targetSession.sessionId,
      sessionWorkspaceCwd: surfaceCwd,
      sessionUnavailable:
        targetSession.isArchived === true ||
        targetSession.worktreeRemoved === true,
      watchIndex: ctx.watchIndex,
      sessionWatchList: getAutofixWatchListForWorkspace(ctx, surfaceCwd),
      watchStateReady: isAutofixWatchStateReady(ctx, surfaceCwd),
      canStartInWorkspace: ctx.canStartInWorkspace(surfaceCwd),
      fleetPaused: fleet?.snapshot?.paused === true,
      resolveNativeWatchOwnerCwd: ctx.resolveNativeWatchOwnerCwd,
    });
    if (!resolved || !targetSessionId) return null;
    if (resolved.kind === 'open') {
      decision = resolved;
    } else if (resolved.kind === 'resume' && !fleet?.preferences.strict) {
      decision = {
        kind: 'resume',
        hint: t('autofixPr.action.resumeHint', { number: prNumber }),
        dispatch: async () => {
          const started = await ctx.startInSession({
            prompt: resolved.prompt,
            sessionId: targetSessionId,
            workspaceCwd: surfaceCwd,
            failureFallback: t('autofixPrWatches.resumeFailed'),
            surfaceFailure: true,
          });
          if (started === false) return;
          if (prKey) ctx.markLocallyStarted?.(prKey);
          onStarted?.();
        },
      };
    } else {
      decision = {
        kind: 'start',
        hint: fleet
          ? t('watchFleet.action.startDirectHint', { number: prNumber })
          : t('autofixPr.action.startInSessionHint', { number: prNumber }),
        dispatch: fleet
          ? () =>
              dispatchFleetStart({
                prUrl: canonicalPrUrl,
                prNumber,
                sessionId: targetSessionId,
                workspaceCwd: surfaceCwd,
                fallbackPrompt: resolved.prompt,
              })
          : async () => {
              const started = await ctx.startInSession({
                prompt: resolved.prompt,
                sessionId: targetSessionId,
                workspaceCwd: surfaceCwd,
                failureFallback: t('autofixPrWatches.startFailed'),
                surfaceFailure: true,
              });
              if (started === false) return;
              onStarted?.();
            },
      };
    }
  } else {
    const entry = findWatchForPr(ctx.watchIndex, canonicalPrUrl);
    const watchCwd = nonEmptyCwd(entry?.workspaceCwd);
    if (entry && isWatchActivePhase(entry.phase)) {
      decision = { kind: 'open', entry };
    } else if (
      entry &&
      (entry.phase === 'merged' || entry.phase === 'closed')
    ) {
      // Live watch state knows the PR was merged/closed even when the session's
      // cached PR state is stale or absent.
      return null;
    } else if (
      entry &&
      entry.phase === 'idle' &&
      entry.watch.health !== undefined
    ) {
      // Under the health protocol, single-owner recovery must never spawn a
      // fresh session for `/autofix-pr resume`; open the watch panel instead.
      decision = { kind: 'open', entry };
    } else if (entry && entry.phase === 'idle' && !fleet?.preferences.strict) {
      if (fleet?.snapshot?.paused === true) return null;
      const resumeCwd = watchCwd ?? surfaceCwd;
      if (!isAutofixWatchStateReady(ctx, resumeCwd)) return null;
      if (!ctx.canStartInWorkspace(resumeCwd)) return null;
      decision = {
        kind: 'resume',
        hint: t('autofixPr.action.resumeHint', { number: prNumber }),
        dispatch: async () => {
          await ctx.startInNewSession({
            prompt: resumeCommand(entry.watch),
            workspaceCwd: resumeCwd,
            sessionTitle: t('autofixPr.sessionTitle', { number: prNumber }),
            surfaceFailure: true,
          });
          if (prKey) ctx.markLocallyStarted?.(prKey);
          onStarted?.();
        },
      };
    } else {
      if (fleet?.snapshot?.paused === true) return null;
      if (entry?.watch.health !== undefined && entry.watch.ended === null)
        return null;
      const startCwd = entry ? (watchCwd ?? surfaceCwd) : surfaceCwd;
      if (!isAutofixWatchStateReady(ctx, startCwd)) return null;
      if (!ctx.canStartInWorkspace(startCwd)) return null;
      const startPrompt = entry
        ? buildAutofixPrRestartCommand({
            pr: entry.watch.pr,
            url: entry.watch.url || canonicalPrUrl,
            inPlace: entry.watch.inPlace,
            watch: entry.watch.watch,
            lastWatch: entry.watch.lastWatch,
          })
        : buildAutofixPrStartCommand({ pr: canonicalPrUrl });
      decision = {
        kind: 'start',
        hint: fleet
          ? t('watchFleet.action.startDirectHint', { number: prNumber })
          : t('autofixPr.action.startHint', { number: prNumber }),
        dispatch: fleet
          ? () =>
              dispatchFleetStart({
                prUrl: canonicalPrUrl,
                prNumber,
                workspaceCwd: startCwd,
                fallbackPrompt: startPrompt,
                sessionTitle: t('autofixPr.sessionTitle', { number: prNumber }),
              })
          : async () => {
              await ctx.startInNewSession({
                prompt: startPrompt,
                workspaceCwd: startCwd,
                sessionTitle: t('autofixPr.sessionTitle', { number: prNumber }),
                surfaceFailure: true,
              });
              onStarted?.();
            },
      };
    }
  }

  const auditEntry = prKey
    ? fleet?.snapshot?.auditing?.length
      ? indexAuditEntriesByPrKey(fleet.snapshot).get(prKey)
      : fleet?.snapshot?.auditStates?.[prKey]
    : undefined;
  const watchEntry =
    decision.kind === 'open'
      ? decision.entry
      : findWatchForPr(ctx.watchIndex, canonicalPrUrl);
  const bucket = classifyPrDecisionBucket({
    activity: prActivity,
    watchEntry,
    auditEntry,
    fleetItem,
    pendingStart: isFleetPending || isFleetAdmitted,
    localQueued: isFleetQueued,
  });
  const isReadyToMerge = bucket === 'ready_to_merge';
  const showAutoTag = Boolean(
    fleet && (fleetItem?.autonomous ?? fleet.preferences.mode === 'auto'),
  );

  const readyBadge = isReadyToMerge ? (
    <span className={styles.readyBadge} data-autofix-pr-badge="ready-to-merge">
      <CheckCircle2Icon className={styles.icon} aria-hidden="true" />
      <span>{t('watchFleet.badge.readyToMerge')}</span>
    </span>
  ) : null;

  if (decision.kind === 'open') {
    const { entry } = decision;
    const needsHumanCount = Math.max(
      entry.needsHumanCount,
      fleetItem?.needsHumanCount ?? 0,
      fleetItem?.needsHuman ? 1 : 0,
    );
    const isFleetProblem =
      fleetItem?.state === 'blocked' || fleetItem?.state === 'failed';
    const health = entry.watch.health;
    let toneClass = styles.watching;
    let label = t('autofixPr.action.watching');
    let Icon = EyeIcon;
    let stateAttr: string = entry.phase;
    if (needsHumanCount > 0) {
      toneClass = styles.attention;
      label = t('autofixPr.action.needsHuman', { count: needsHumanCount });
      Icon = AlertCircleIcon;
      stateAttr = 'needsHuman';
    } else if (
      health === 'stalled' ||
      health === 'degraded' ||
      health === 'paused' ||
      health === 'needs_human'
    ) {
      toneClass = styles.attention;
      label = t(`autofixPrWatches.health.${health}`);
      Icon = AlertCircleIcon;
      stateAttr = health === 'needs_human' ? 'needsHuman' : health;
    } else if (isFleetProblem) {
      toneClass = styles.attention;
      label = t('watchFleet.badge.needsHuman');
      Icon = AlertCircleIcon;
      stateAttr = 'needsHuman';
    } else if (entry.phase === 'fixing') {
      toneClass = styles.fixing;
      label = t('autofixPr.action.fixing');
      Icon = WrenchIcon;
    } else if (entry.phase === 'abandonedFix') {
      toneClass = styles.attention;
      label = t('autofixPr.action.retrying');
      Icon = RotateCwIcon;
    } else if (health === 'initializing') {
      label = t('autofixPrWatches.health.initializing');
      stateAttr = health;
    }
    const hint = t('autofixPr.action.openWatchHint', { number: prNumber });
    const trigger = (
      <AutofixPrWatchDetails
        key={`${entry.workspaceKey}:${surfaceCwd ?? ''}:${targetSession?.sessionId ?? ''}:${entry.watch.url}:${entry.watch.session}:${entry.watch.watch?.task}`}
        entry={entry}
        ctx={ctx}
        session={targetSession}
        cwd={surfaceCwd}
        run={runAction}
      >
        <button
          type="button"
          tabIndex={tabIndex}
          disabled={isBusy}
          className={`${styles.button} ${toneClass}${compact ? ` ${styles.compact}` : ''}`}
          data-testid="autofix-pr-action"
          data-autofix-pr-state={stateAttr}
          aria-label={`${label} — ${hint}`}
          title={hint}
          onClick={(event) => event.stopPropagation()}
        >
          <Icon className={styles.icon} aria-hidden="true" />
          <span>{label}</span>
          {showAutoTag && stateAttr !== 'needsHuman' && (
            <span className={styles.modeTag} data-autofix-pr-badge="auto">
              {t('watchFleet.badge.auto')}
            </span>
          )}
        </button>
      </AutofixPrWatchDetails>
    );
    return readyBadge ? (
      <span className={styles.actionGroup}>
        {readyBadge}
        {trigger}
      </span>
    ) : (
      trigger
    );
  }

  if (decision.kind === 'resume') {
    const label = t('autofixPr.action.resume');
    const { hint, dispatch } = decision;
    const btn = (
      <button
        type="button"
        tabIndex={tabIndex}
        disabled={isBusy || isFleetQueued}
        className={`${styles.button} ${styles.attention}${compact ? ` ${styles.compact}` : ''}`}
        data-testid="autofix-pr-action"
        data-autofix-pr-state="idle"
        aria-label={`${label} PR #${prNumber}`}
        title={hint}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (isBusy || isFleetQueued) return;
          runAction(dispatch);
        }}
      >
        <RotateCwIcon className={styles.icon} aria-hidden="true" />
        <span>{label}</span>
      </button>
    );
    return readyBadge ? (
      <span className={styles.actionGroup}>
        {readyBadge}
        {btn}
      </span>
    ) : (
      btn
    );
  }

  if (isFleetQueued && !isFleetPending && !isFleetAdmitted) {
    const queuedLabel = fleetItem?.queuePosition
      ? t('watchFleet.badge.queuedPosition', {
          position: fleetItem.queuePosition,
        })
      : t('watchFleet.badge.queued');
    return (
      <button
        type="button"
        tabIndex={tabIndex}
        disabled
        className={`${styles.button} ${styles.queued}${compact ? ` ${styles.compact}` : ''}`}
        data-testid="autofix-pr-action"
        data-autofix-pr-state="queued"
        aria-label={`${queuedLabel} PR #${prNumber}`}
      >
        <ClockIcon className={styles.icon} aria-hidden="true" />
        <span>{queuedLabel}</span>
        {showAutoTag && (
          <span className={styles.modeTag} data-autofix-pr-badge="auto">
            {t('watchFleet.badge.auto')}
          </span>
        )}
      </button>
    );
  }

  const isStarting = isFleetPending || isFleetAdmitted || isLocallyStarted;
  const label = isStarting
    ? t('watchFleet.badge.starting')
    : t('autofixPr.action.start');
  const { hint, dispatch } = decision;
  const startButton = (
    <button
      type="button"
      tabIndex={tabIndex}
      disabled={isBusy}
      className={`${styles.button}${isStarting ? ` ${styles.queued}` : prominent ? ` ${styles.prominent}` : ''}${compact ? ` ${styles.compact}` : ''}`}
      data-testid="autofix-pr-action"
      data-autofix-pr-state={isStarting ? 'starting' : 'start'}
      aria-label={`${label} PR #${prNumber}`}
      title={hint}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        runAction(dispatch);
      }}
    >
      {isStarting ? (
        <ClockIcon className={styles.icon} aria-hidden="true" />
      ) : (
        <WrenchIcon className={styles.icon} aria-hidden="true" />
      )}
      <span>{label}</span>
    </button>
  );
  const errorNode = actionError ? (
    <span
      role="alert"
      className={styles.errorText}
      data-testid="autofix-pr-action-error"
    >
      {actionError}
    </span>
  ) : null;
  return readyBadge ? (
    <span className={styles.actionGroup}>
      {readyBadge}
      {startButton}
      {errorNode}
    </span>
  ) : (
    <>
      {startButton}
      {errorNode}
    </>
  );
}
