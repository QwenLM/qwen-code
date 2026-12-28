/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useId,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { ChevronDownIcon, ExternalLinkIcon } from 'lucide-react';
import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import type {
  DaemonAutofixPrWatch,
  DaemonPrWatchDiagnosticEntry,
} from '../../daemon/workspace/types';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { usePrConsoleOpener } from '../SessionPrBadge';
import {
  parseAutofixPrInput,
  watchPhase,
  watchPrUrlKey,
  type AutofixPrWatchPhase,
} from '../../utils/autofixPrWatches';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import {
  hasFailingVerificationForHead,
  mergePrActivitySnapshots,
  type MergeablePrActivity,
} from '../../utils/prAttention';
import { Button } from '../ui/button';
import { PrLinkGroup } from '../dialogs/PrLinkGroup';
import {
  AutofixPrWatchSummary,
  type AutofixPrWatchAction,
} from './AutofixPrWatchSummary';
import { WatchFleetPrBadges } from './AutofixPrFleetBar';
import { AutofixPrSelectionCheckbox } from './AutofixPrSelectionCheckbox';
import {
  WatchDiagnosticBadge,
  WatchDiagnosticDetails,
} from './WatchDiagnosticsSummary';
import type { ClassifiedFleetPr } from './watch-fleet-model';
import styles from './WatchCompactRow.module.css';

export interface WatchCompactRowSelection {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}

export interface WatchCompactRowWatch {
  key: string;
  title?: string;
  activity?: DaemonSessionPrActivity;
  workspaceCwd?: string;
  watch: DaemonAutofixPrWatch;
  owner: string | null;
}

export interface WatchCompactRowLink {
  url: string;
  sessionId: string;
  kind: 'binding' | 'verify';
  role?: 'review' | 'verify' | 'fix';
  activity?: MergeablePrActivity;
  cwd: string;
}

export interface WatchCompactRowLinkGroup {
  key: string;
  url: string;
  links: ReadonlyArray<WatchCompactRowLink>;
  channels: ReadonlySet<string>;
}

interface WatchCompactRowCommonProps {
  selection?: WatchCompactRowSelection;
  expanded?: boolean;
  defaultExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  badges?: ReactNode;
  auditBadge?: ReactNode;
  quickAction?: ReactNode;
  className?: string;
  testId?: string;
}

export interface WatchCompactRowWatchProps extends WatchCompactRowCommonProps {
  kind: 'watch';
  row: WatchCompactRowWatch;
  workspaceLabel?: string;
  stale?: boolean;
  onOpenSession?: () => void;
  primaryAction?: AutofixPrWatchAction;
  onStop?: () => void;
  stopLabel?: string;
  stopHint?: string;
  stopping?: boolean;
  actionsDisabled?: boolean;
  outsideDaemon?: boolean;
  note?: ReactNode;
  watchDiagnostic?: DaemonPrWatchDiagnosticEntry;
}

export interface WatchCompactRowLinkOnlyProps
  extends WatchCompactRowCommonProps {
  kind: 'link-only';
  group: WatchCompactRowLinkGroup;
  activity?: DaemonSessionPrActivity;
  onOpenSession: (sessionId: string, cwd: string) => void;
  action?: ReactNode;
  note?: ReactNode;
}

export interface WatchCompactRowCatalogOnlyProps
  extends WatchCompactRowCommonProps {
  kind: 'catalog-only';
  item: ClassifiedFleetPr;
  onOpenSession?: () => void;
  action?: ReactNode;
  note?: ReactNode;
}

export type WatchCompactRowProps =
  | WatchCompactRowWatchProps
  | WatchCompactRowLinkOnlyProps
  | WatchCompactRowCatalogOnlyProps;

const MINUTE_MS = 60_000;

const checkLabels: Record<string, string> = {
  passing: 'watchManagement.passing',
  none: 'watchManagement.none',
  failing: 'sidebar.sessionPrCiFailed',
  pending: 'sidebar.sessionPrCiPending',
};

const reviewLabels: Record<string, string> = {
  approved: 'sidebar.sessionPrApproved',
  changes_requested: 'sidebar.sessionPrChangesRequested',
  review_required: 'sidebar.sessionPrReviewRequired',
};

const mergeableLabels = {
  mergeable: 'prLinks.mergeable.mergeable',
  conflicting: 'prLinks.mergeable.conflicting',
  unknown: 'prLinks.unknown',
} as const;

type Translate = ReturnType<typeof useI18n>['t'];

function activityLabel(
  labels: Record<string, string>,
  value: string | null | undefined,
  t: Translate,
): string | undefined {
  if (!value) return undefined;
  const key = labels[value];
  return key ? t(key) : value;
}

function watchDisplayPhase(
  watch: DaemonAutofixPrWatch,
): AutofixPrWatchPhase | NonNullable<DaemonAutofixPrWatch['health']> {
  const terminal = watch.stopped ?? (watch.ended ? 'ended' : undefined);
  return terminal ?? watch.health ?? watchPhase(watch);
}

function phaseText(watch: DaemonAutofixPrWatch, t: Translate): string {
  const terminal = watch.stopped ?? (watch.ended ? 'ended' : undefined);
  if (terminal) {
    switch (terminal) {
      case 'merged':
        return t('autofixPrWatches.phase.merged');
      case 'closed':
        return t('autofixPrWatches.phase.closed');
      case 'ended':
        return t('autofixPrWatches.phase.ended', {
          reason: watch.ended?.reason ?? '',
        });
    }
  }
  if (watch.health) {
    return t(`autofixPrWatches.health.${watch.health}`);
  }
  const phase = watchPhase(watch);
  switch (phase) {
    case 'merged':
      return t('autofixPrWatches.phase.merged');
    case 'closed':
      return t('autofixPrWatches.phase.closed');
    case 'ended':
      return t('autofixPrWatches.phase.ended', {
        reason: watch.ended?.reason ?? '',
      });
    case 'unscheduled':
      return t('autofixPrWatches.phase.unscheduled');
    case 'fixing': {
      const started = watch.fix?.startedAt
        ? Date.parse(watch.fix.startedAt)
        : NaN;
      return Number.isNaN(started)
        ? t('autofixPrWatches.phase.fixingStarting')
        : t('autofixPrWatches.phase.fixing', {
            minutes: Math.max(
              0,
              Math.floor((Date.now() - started) / MINUTE_MS),
            ),
          });
    }
    case 'abandonedFix':
      return t('autofixPrWatches.phase.abandonedFix');
    case 'watching':
      return t('autofixPrWatches.phase.watching');
    case 'idle':
      return t('autofixPrWatches.phase.idle');
  }
}

function phaseTone(
  phase: AutofixPrWatchPhase | NonNullable<DaemonAutofixPrWatch['health']>,
): string {
  switch (phase) {
    case 'fixing':
      return styles.toneRunning ?? '';
    case 'watching':
    case 'initializing':
      return styles.toneReady ?? '';
    case 'abandonedFix':
    case 'idle':
    case 'stalled':
    case 'degraded':
    case 'needs_human':
    case 'paused':
      return styles.toneAttention ?? '';
    case 'merged':
    case 'closed':
    case 'ended':
    case 'unscheduled':
    case 'completed':
      return styles.toneMuted ?? '';
  }
}

function latestActivity(
  links: ReadonlyArray<WatchCompactRowLink>,
): DaemonSessionPrActivity | undefined {
  return mergePrActivitySnapshots(links.map((link) => link.activity));
}

function catalogStatus(
  item: ClassifiedFleetPr,
  t: Translate,
): { label: string; tone: string } {
  const health = item.watchEntry?.watch.health;
  const healthLabel = health
    ? t(`autofixPrWatches.health.${health}`)
    : undefined;
  const attentionHealthLabel =
    health === 'stalled' ||
    health === 'degraded' ||
    health === 'paused' ||
    health === 'needs_human'
      ? healthLabel
      : undefined;
  switch (item.bucket) {
    case 'ready_to_merge':
      return {
        label: t('watchFleet.badge.readyToMerge'),
        tone: styles.toneReady,
      };
    case 'needs_human':
      return {
        label:
          item.needsHumanCount > 0
            ? t('watchFleet.badge.needsHumanCount', {
                count: item.needsHumanCount,
              })
            : (attentionHealthLabel ?? t('watchFleet.badge.needsHuman')),
        tone: styles.toneAttention,
      };
    case 'auditing':
      return {
        label: t('watchFleet.badge.auditing'),
        tone: styles.toneRunning,
      };
    case 'fixing':
      return { label: t('watchFleet.badge.fixing'), tone: styles.toneRunning };
    case 'queued':
      return {
        label:
          item.pendingStart && !item.isQueued
            ? t('watchFleet.badge.starting')
            : item.queuePosition
              ? t('watchFleet.badge.queuedPosition', {
                  position: item.queuePosition,
                })
              : t('watchFleet.badge.queued'),
        tone: styles.toneQueued,
      };
    case 'watching':
      return {
        label: healthLabel ?? t('watchFleet.badge.watching'),
        tone: styles.toneReady,
      };
    case 'unwatched':
      return { label: t('watchFleet.badge.unwatched'), tone: styles.toneMuted };
  }
}

export function WatchCompactRow(props: WatchCompactRowProps) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const openPrConsole = usePrConsoleOpener();
  const reactId = useId();
  const detailsId = `watch-compact-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}-details`;
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(
    props.defaultExpanded === true,
  );
  const isExpanded = props.expanded ?? uncontrolledExpanded;
  const toggle = () => {
    const next = !isExpanded;
    if (props.expanded === undefined) setUncontrolledExpanded(next);
    props.onExpandedChange?.(next);
  };

  let prKey: string;
  let prHref: string | undefined;
  let prConsoleTarget:
    | { number: number; url: string; workspaceCwd: string }
    | undefined;
  let chip: { label: string; tone: string } | undefined;
  let meta = '';
  let details: ReactNode = null;

  switch (props.kind) {
    case 'watch': {
      const { row } = props;
      const { watch } = row;
      const displayPhase = watchDisplayPhase(watch);
      prKey = watchPrUrlKey(watch) ?? row.key;
      prHref = watch.url || undefined;
      if (
        Number.isSafeInteger(watch.pr) &&
        watch.pr > 0 &&
        watch.url &&
        row.workspaceCwd
      ) {
        prConsoleTarget = {
          number: watch.pr,
          url: watch.url,
          workspaceCwd: row.workspaceCwd,
        };
      }
      chip = { label: phaseText(watch, t), tone: phaseTone(displayPhase) };

      const facts = [
        t('autofixPrWatches.pushes', {
          count: watch.pushes,
          max: watch.maxPushes,
        }),
        watch.lastCheck
          ? t('autofixPrWatches.lastCheck', {
              when: formatRelativeTime(watch.lastCheck, t),
            })
          : t('autofixPrWatches.neverChecked'),
      ];
      const watchFailingVerification = hasFailingVerificationForHead(
        row.activity,
        watch.headSha,
      );
      meta = [
        props.workspaceLabel ?? row.workspaceCwd,
        row.title,
        watchFailingVerification
          ? t('watchFleet.badge.verificationFailed')
          : undefined,
        watch.needsHuman.length > 0
          ? t('autofixPrWatches.needsHuman', {
              count: watch.needsHuman.length,
            })
          : undefined,
        ...facts,
      ]
        .filter((part): part is string => Boolean(part))
        .join(' · ');

      const workspace = props.workspaceLabel ?? row.workspaceCwd;
      const activityParts = row.activity
        ? [
            watchFailingVerification
              ? t('watchFleet.badge.verificationFailed')
              : undefined,
            activityLabel(checkLabels, row.activity.checks, t),
            activityLabel(reviewLabels, row.activity.reviewDecision, t),
            t('sidebar.sessionPrUpdatedAt', {
              time: formatRelativeTime(row.activity.observedAt, t),
            }),
          ].filter((part): part is string => Boolean(part))
        : [];

      details = (
        <>
          <div className={styles.workspace} title={row.workspaceCwd}>
            <span className={styles.kind}>{t('autofixPrWatches.rowKind')}</span>
            {workspace ? ` · ${workspace}` : ''}
          </div>
          {row.title && <div className={styles.title}>{row.title}</div>}
          {activityParts.length > 0 && (
            <div className={styles.activity}>{activityParts.join(' · ')}</div>
          )}
          <AutofixPrWatchSummary
            expanded
            watch={watch}
            stale={props.stale}
            onOpenSession={props.onOpenSession}
            primaryAction={props.primaryAction}
            onStop={props.onStop}
            stopLabel={props.stopLabel}
            stopHint={props.stopHint}
            stopping={props.stopping}
            actionsDisabled={props.actionsDisabled}
            outsideDaemon={props.outsideDaemon}
          />
          <WatchDiagnosticDetails entry={props.watchDiagnostic} />
          {props.note && <div className={styles.note}>{props.note}</div>}
        </>
      );
      break;
    }
    case 'link-only': {
      const { group } = props;
      const parsed = parseAutofixPrInput(group.url);
      prKey = group.key;
      prHref = parsed?.kind === 'url' ? parsed.url : undefined;
      const groupCwd = group.links.find((link) => link.cwd)?.cwd;
      if (parsed?.kind === 'url' && groupCwd) {
        prConsoleTarget = {
          number: parsed.number,
          url: parsed.url,
          workspaceCwd: groupCwd,
        };
      }
      const activity = props.activity ?? latestActivity(group.links);
      const linkFailingVerification = hasFailingVerificationForHead(activity);
      const unknown = t('prLinks.unknown');
      if (group.links.length > 0) {
        const label = activity?.checks
          ? (activityLabel(checkLabels, activity.checks, t) ?? activity.checks)
          : `CI: ${unknown}`;
        const tone =
          activity?.checks === 'passing'
            ? styles.toneReady
            : activity?.checks === 'failing'
              ? styles.toneDanger
              : activity?.checks === 'pending'
                ? styles.toneAttention
                : styles.toneMuted;
        chip = { label, tone };
      }
      const parts: string[] = [];
      if (linkFailingVerification) {
        parts.push(t('watchFleet.badge.verificationFailed'));
      }
      if (group.links.length > 0) {
        parts.push(
          `${t('prLinks.threads')}: ${activity?.unresolvedReviewThreads ?? unknown}${
            activity?.unresolvedReviewThreadsTruncated ? '+' : ''
          }`,
        );
        parts.push(
          `${t('prLinks.conflicts')}: ${
            activity?.mergeable
              ? t(mergeableLabels[activity.mergeable])
              : unknown
          }`,
        );
      }
      const channels = [...group.channels].join(', ');
      if (channels) parts.push(`${t('prLinks.history')}: ${channels}`);
      meta = parts.join(' · ');

      details = (
        <>
          <PrLinkGroup
            group={{
              key: group.key,
              url: group.url,
              rows: [],
              links: [...group.links],
              channels: new Set(group.channels),
            }}
            onOpenSession={props.onOpenSession}
          />
          {props.note && <div className={styles.note}>{props.note}</div>}
          {props.action && (
            <div className={styles.actionSlot}>{props.action}</div>
          )}
        </>
      );
      break;
    }
    case 'catalog-only': {
      const { item } = props;
      prKey = item.prKey;
      prHref = item.prUrl;
      if (
        Number.isSafeInteger(item.prNumber) &&
        item.prNumber > 0 &&
        item.prUrl &&
        item.workspaceCwd
      ) {
        prConsoleTarget = {
          number: item.prNumber,
          url: item.prUrl,
          workspaceCwd: item.workspaceCwd,
        };
      }
      const status = catalogStatus(item, t);
      chip = status;
      const activityParts = item.activity
        ? [
            item.hasFailingVerification &&
              t('watchFleet.badge.verificationFailed'),
            activityLabel(checkLabels, item.activity.checks, t),
            activityLabel(reviewLabels, item.activity.reviewDecision, t),
            item.activity.observedAt &&
              t('sidebar.sessionPrUpdatedAt', {
                time: formatRelativeTime(item.activity.observedAt, t),
              }),
          ].filter((part): part is string => Boolean(part))
        : [];
      meta = [item.title, ...activityParts]
        .filter((part): part is string => Boolean(part))
        .join(' · ');
      details = (
        <>
          {item.title && <div className={styles.title}>{item.title}</div>}
          {activityParts.length > 0 && (
            <div className={styles.activity}>{activityParts.join(' · ')}</div>
          )}
          {props.note && <div className={styles.note}>{props.note}</div>}
          {(props.onOpenSession || props.action) && (
            <div className={styles.actionSlot}>
              {props.onOpenSession && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-8 pointer-coarse:min-h-11"
                  aria-label={`${t('autofixPrWatches.openSession')} ${prKey}`}
                  onClick={props.onOpenSession}
                  data-testid="watch-catalog-open-session"
                >
                  {t('autofixPrWatches.openSession')}
                </Button>
              )}
              {props.action}
            </div>
          )}
        </>
      );
      break;
    }
  }

  const canOpenPrConsole = Boolean(openPrConsole && prConsoleTarget && prHref);
  const handleOpenInApp = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (
      !canOpenPrConsole ||
      !openPrConsole ||
      !prConsoleTarget ||
      !prHref ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    const handled = openPrConsole(prConsoleTarget);
    if (handled !== false) return;
    const openedByShell = openExternalLink(event, prHref);
    if (!openedByShell) {
      window.open(prHref, '_blank', 'noopener,noreferrer');
    }
  };
  const prLabel =
    props.kind === 'watch'
      ? `${props.row.watch.repo}#${props.row.watch.pr}`
      : prKey;
  const separator = prLabel.lastIndexOf('#');
  const prText = (
    <>
      <span className={styles.repo}>
        {separator < 0 ? prLabel : prLabel.slice(0, separator)}
      </span>
      {separator >= 0 && <span>{prLabel.slice(separator)}</span>}
    </>
  );
  const selection = props.selection;
  const badges =
    props.badges ??
    (props.kind === 'catalog-only' ? (
      <WatchFleetPrBadges item={props.item} />
    ) : null);
  const toggleLabel = isExpanded ? t('common.collapse') : t('common.expand');
  const toggleAriaLabel = `${toggleLabel} ${prLabel}`;

  return (
    <article
      className={`${styles.row}${props.className ? ` ${props.className}` : ''}`}
      data-testid={props.testId ?? 'watch-compact-row'}
      data-kind={props.kind}
      data-pr-key={prKey}
      data-pr-link={
        props.kind === 'link-only'
          ? props.group.key
          : props.kind === 'watch'
            ? (watchPrUrlKey(props.row.watch) ?? undefined)
            : undefined
      }
      data-pr-fleet-item={
        props.kind === 'catalog-only' ? props.item.prKey : undefined
      }
      data-expanded={isExpanded ? 'true' : 'false'}
      data-selected={
        selection ? (selection.checked ? 'true' : 'false') : undefined
      }
    >
      <div className={styles.main}>
        {selection && (
          <AutofixPrSelectionCheckbox
            className={styles.selection}
            checked={selection.checked}
            disabled={selection.disabled}
            ariaLabel={selection.label}
            onToggle={() => selection.onCheckedChange(!selection.checked)}
          />
        )}
        <div className={styles.content}>
          <div className={styles.lineOne}>
            {prHref ? (
              <span className="inline-flex min-w-0 items-center gap-1">
                <a
                  className={styles.prLink}
                  href={prHref}
                  aria-label={prLabel}
                  target="_blank"
                  rel="noreferrer noopener"
                  title={prHref}
                  data-web-shell-watch-open-console={
                    canOpenPrConsole ? '' : undefined
                  }
                  onClick={handleOpenInApp}
                >
                  {prText}
                </a>
                {canOpenPrConsole ? (
                  <a
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                    href={prHref}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label={t('sidebar.sessionPrOpenExternal', {
                      number: prConsoleTarget?.number ?? 0,
                    })}
                    title={t('sidebar.sessionPrOpenExternal', {
                      number: prConsoleTarget?.number ?? 0,
                    })}
                    data-web-shell-watch-open-external=""
                    onClick={(event) => openExternalLink(event, prHref)}
                  >
                    <ExternalLinkIcon size={12} aria-hidden="true" />
                  </a>
                ) : null}
              </span>
            ) : (
              <span className={styles.prLinkText}>{prText}</span>
            )}
            {chip && (
              <span
                className={`${styles.chip}${chip.tone ? ` ${chip.tone}` : ''}`}
                data-phase={
                  props.kind === 'watch'
                    ? watchDisplayPhase(props.row.watch)
                    : undefined
                }
              >
                {chip.label}
              </span>
            )}
            {props.kind === 'watch' && props.watchDiagnostic && (
              <WatchDiagnosticBadge entry={props.watchDiagnostic} />
            )}
          </div>
          {meta && <div className={styles.lineTwo}>{meta}</div>}
        </div>
        {props.quickAction}
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={isExpanded}
          aria-controls={isExpanded ? detailsId : undefined}
          aria-label={toggleAriaLabel}
          title={toggleAriaLabel}
          data-testid="watch-compact-toggle"
          onClick={toggle}
        >
          <ChevronDownIcon aria-hidden="true" />
        </button>
      </div>
      {props.auditBadge}
      {isExpanded && (
        <div
          id={detailsId}
          className={styles.details}
          data-testid="watch-compact-details"
        >
          {badges && <div className={styles.badgeSlot}>{badges}</div>}
          {details}
        </div>
      )}
    </article>
  );
}
