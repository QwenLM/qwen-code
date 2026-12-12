/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  AlertCircleIcon,
  EyeIcon,
  RotateCwIcon,
  WrenchIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  buildAutofixPrRestartCommand,
  buildAutofixPrStartCommand,
  findWatchForPr,
  isPrOpenForAutofix,
  isWatchActivePhase,
  nonEmptyCwd,
  parseAutofixPrInput,
  resolveSessionAutofixPrAction,
  resumeCommand,
  type IndexedAutofixPrWatch,
} from '../../utils/autofixPrWatches';
import {
  getAutofixWatchListForWorkspace,
  isAutofixWatchStateReady,
  useAutofixPrOptional,
} from './AutofixPrContext';
import { AutofixPrWatchDetails } from './AutofixPrWatchDetails';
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
  workspaceCwd,
  targetSession,
  prominent = false,
  compact = false,
  tabIndex,
  onTriggered,
}: AutofixPrActionButtonProps) {
  const ctx = useAutofixPrOptional();
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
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

  const surfaceCwd = nonEmptyCwd(workspaceCwd);

  const runAction = (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    onTriggered?.();
    void work()
      .catch(() => undefined)
      .finally(() => {
        if (aliveRef.current) setBusy(false);
      });
  };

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
    });
    if (!resolved || !targetSessionId) return null;
    if (resolved.kind === 'open') {
      decision = resolved;
    } else if (resolved.kind === 'resume') {
      decision = {
        kind: 'resume',
        hint: t('autofixPr.action.resumeHint', { number: prNumber }),
        dispatch: () =>
          ctx.startInSession({
            prompt: resolved.prompt,
            sessionId: targetSessionId,
            workspaceCwd: surfaceCwd,
            failureFallback: t('autofixPrWatches.resumeFailed'),
          }),
      };
    } else {
      decision = {
        kind: 'start',
        hint: t('autofixPr.action.startInSessionHint', { number: prNumber }),
        dispatch: () =>
          ctx.startInSession({
            prompt: resolved.prompt,
            sessionId: targetSessionId,
            workspaceCwd: surfaceCwd,
          }),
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
    } else if (entry && entry.phase === 'idle') {
      const resumeCwd = watchCwd ?? surfaceCwd;
      if (!ctx.canStartInWorkspace(resumeCwd)) return null;
      decision = {
        kind: 'resume',
        hint: t('autofixPr.action.resumeHint', { number: prNumber }),
        dispatch: () =>
          ctx.startInNewSession({
            prompt: resumeCommand(entry.watch),
            workspaceCwd: resumeCwd,
            sessionTitle: t('autofixPr.sessionTitle', { number: prNumber }),
          }),
      };
    } else {
      const startCwd = entry ? (watchCwd ?? surfaceCwd) : surfaceCwd;
      if (!entry && !isAutofixWatchStateReady(ctx, startCwd)) return null;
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
        hint: t('autofixPr.action.startHint', { number: prNumber }),
        dispatch: () =>
          ctx.startInNewSession({
            prompt: startPrompt,
            workspaceCwd: startCwd,
            sessionTitle: t('autofixPr.sessionTitle', { number: prNumber }),
          }),
      };
    }
  }

  if (decision.kind === 'open') {
    const { entry } = decision;
    const needsHumanCount = entry.needsHumanCount;
    let toneClass = styles.watching;
    let label = t('autofixPr.action.watching');
    let Icon = EyeIcon;
    if (needsHumanCount > 0) {
      toneClass = styles.attention;
      label = t('autofixPr.action.needsHuman', { count: needsHumanCount });
      Icon = AlertCircleIcon;
    } else if (entry.phase === 'fixing') {
      toneClass = styles.fixing;
      label = t('autofixPr.action.fixing');
      Icon = WrenchIcon;
    } else if (entry.phase === 'abandonedFix') {
      toneClass = styles.attention;
      label = t('autofixPr.action.retrying');
      Icon = RotateCwIcon;
    }
    const hint = t('autofixPr.action.openWatchHint', { number: prNumber });
    return (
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
          disabled={busy}
          className={`${styles.button} ${toneClass}${compact ? ` ${styles.compact}` : ''}`}
          data-testid="autofix-pr-action"
          data-autofix-pr-state={
            needsHumanCount > 0 ? 'needsHuman' : entry.phase
          }
          aria-label={`${label} — ${hint}`}
          title={hint}
          onClick={(event) => event.stopPropagation()}
        >
          <Icon className={styles.icon} aria-hidden="true" />
          <span>{label}</span>
        </button>
      </AutofixPrWatchDetails>
    );
  }

  if (decision.kind === 'resume') {
    const label = t('autofixPr.action.resume');
    const { hint, dispatch } = decision;
    return (
      <button
        type="button"
        tabIndex={tabIndex}
        disabled={busy}
        className={`${styles.button} ${styles.attention}${compact ? ` ${styles.compact}` : ''}`}
        data-testid="autofix-pr-action"
        data-autofix-pr-state="idle"
        aria-label={`${label} PR #${prNumber}`}
        title={hint}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          runAction(dispatch);
        }}
      >
        <RotateCwIcon className={styles.icon} aria-hidden="true" />
        <span>{label}</span>
      </button>
    );
  }

  const label = t('autofixPr.action.start');
  const { hint, dispatch } = decision;
  return (
    <button
      type="button"
      tabIndex={tabIndex}
      disabled={busy}
      className={`${styles.button}${prominent ? ` ${styles.prominent}` : ''}${compact ? ` ${styles.compact}` : ''}`}
      data-testid="autofix-pr-action"
      data-autofix-pr-state="start"
      aria-label={`${label} PR #${prNumber}`}
      title={hint}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        runAction(dispatch);
      }}
    >
      <WrenchIcon className={styles.icon} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}
