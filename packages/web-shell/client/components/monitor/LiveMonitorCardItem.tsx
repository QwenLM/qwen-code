/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo } from 'react';
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  CircleHelpIcon,
  Clock3Icon,
  CpuIcon,
  FolderClosedIcon,
  GitBranchIcon,
  GitForkIcon,
  LoaderCircleIcon,
  ShieldQuestionIcon,
  SquareStopIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useSharedNow } from '../../hooks/useSharedNow';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { PrQuickSignalBadge } from './PrQuickSignalBadge';
import type { LiveMonitorCard, LiveMonitorStatus } from './live-monitor-model';

interface LiveMonitorCardItemProps {
  card: LiveMonitorCard;
  selectedForSplit?: boolean;
  splitSelectionDisabled?: boolean;
  cancelling?: boolean;
  showWorkspaceLabel?: boolean;
  onToggleSplitSelect?: (sessionId: string) => void;
  onOpen: (card: LiveMonitorCard) => void;
  onStop?: (card: LiveMonitorCard) => void;
  onFocusLineage?: (card: LiveMonitorCard) => void;
}

function statusBorderClass(status: LiveMonitorStatus): string {
  switch (status) {
    case 'needsApproval':
    case 'askUserQuestion':
      return 'border-[color-mix(in_srgb,var(--warning-color)_55%,var(--border))]';
    case 'error':
      return 'border-[color-mix(in_srgb,var(--error-color)_55%,var(--border))]';
    case 'running':
      return 'border-[color-mix(in_srgb,var(--primary)_40%,var(--border))]';
    case 'background':
      return 'border-border';
    case 'idle':
      return 'border-border/80';
  }
}

function StatusBadge({ status }: { status: LiveMonitorStatus }) {
  const { t } = useI18n();
  switch (status) {
    case 'needsApproval':
      return (
        <span
          className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--warning-color)_16%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--warning-color)]"
          data-monitor-status="needsApproval"
        >
          <ShieldQuestionIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>{t('monitor.status.needsApproval')}</span>
        </span>
      );
    case 'askUserQuestion':
      return (
        <span
          className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--warning-color)_16%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--warning-color)]"
          data-monitor-status="askUserQuestion"
        >
          <CircleHelpIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>{t('monitor.status.askUserQuestion')}</span>
        </span>
      );
    case 'error':
      return (
        <span
          className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--error-color)_16%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--error-color)]"
          data-monitor-status="error"
        >
          <AlertTriangleIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>{t('monitor.status.error')}</span>
        </span>
      );
    case 'running':
      return (
        <span
          className="inline-flex items-center gap-1 rounded-full bg-primary/12 px-2 py-0.5 text-[11px] font-medium text-primary"
          data-monitor-status="running"
        >
          <LoaderCircleIcon
            className="size-3 shrink-0 animate-spin"
            aria-hidden="true"
          />
          <span>{t('monitor.status.running')}</span>
        </span>
      );
    case 'background':
      return (
        <span
          className="inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-secondary-foreground"
          data-monitor-status="background"
        >
          <CpuIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>{t('monitor.status.background')}</span>
        </span>
      );
    case 'idle':
      return (
        <span
          className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
          data-monitor-status="idle"
        >
          <Clock3Icon className="size-3 shrink-0" aria-hidden="true" />
          <span>{t('monitor.status.idle')}</span>
        </span>
      );
  }
}

export const LiveMonitorCardItem = memo(function LiveMonitorCardItem({
  card,
  selectedForSplit = false,
  splitSelectionDisabled = false,
  cancelling = false,
  showWorkspaceLabel = true,
  onToggleSplitSelect,
  onOpen,
  onStop,
  onFocusLineage,
}: LiveMonitorCardItemProps) {
  const { t } = useI18n();
  const now = useSharedNow(card.status !== 'idle');
  const hasLineage = Boolean(card.parentSessionId) || card.childCount > 0;
  const relativeActivity = card.activityAt
    ? formatRelativeTime(card.activityAt, t, now)
    : '';

  return (
    <article
      data-testid="live-monitor-card"
      data-session-id={card.sessionId}
      data-status={card.status}
      data-selected={selectedForSplit ? 'true' : 'false'}
      className={`flex min-w-0 flex-col gap-2 rounded-xl border bg-card p-3 text-card-foreground shadow-xs transition-colors hover:bg-accent/25 ${statusBorderClass(card.status)} ${
        selectedForSplit ? 'ring-2 ring-primary/50' : ''
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        {onToggleSplitSelect && !card.isStandalone && (
          <Checkbox
            checked={selectedForSplit}
            disabled={!selectedForSplit && splitSelectionDisabled}
            aria-label={t('monitor.card.selectForSplit', { name: card.label })}
            onCheckedChange={() => onToggleSplitSelect(card.sessionId)}
          />
        )}
        <StatusBadge status={card.status} />
        {card.queuedCount > 0 && (
          <Badge
            variant="secondary"
            className="h-5 px-1.5 text-[10px] tabular-nums"
            data-testid="live-monitor-card-queued"
          >
            {t('monitor.card.queued', { count: card.queuedCount })}
          </Badge>
        )}
        {relativeActivity && (
          <span className="ms-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
            {relativeActivity}
          </span>
        )}
      </div>

      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            className="min-w-0 flex-1 truncate text-start text-sm font-semibold text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            title={card.label}
            onClick={() => onOpen(card)}
          >
            {card.label}
          </button>
          {card.isCurrent && (
            <Badge
              variant="outline"
              className="h-4 shrink-0 px-1.5 text-[10px]"
            >
              {t('monitor.card.current')}
            </Badge>
          )}
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
          {showWorkspaceLabel && (
            <span
              className="inline-flex min-w-0 max-w-full items-center gap-1"
              title={card.workspaceCwd || card.workspaceLabel}
            >
              <FolderClosedIcon
                className="size-3 shrink-0"
                aria-hidden="true"
              />
              <span className="truncate">{card.workspaceLabel}</span>
            </span>
          )}
          {card.gitBranch && (
            <span
              className="inline-flex min-w-0 max-w-full items-center gap-1 font-mono text-[10px]"
              title={card.gitBranch}
            >
              <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{card.gitBranch}</span>
            </span>
          )}
        </div>
      </div>

      {card.errorMessage && (
        <p
          className="truncate rounded-md bg-[color-mix(in_srgb,var(--error-color)_10%,transparent)] px-2 py-1 text-[11px] text-[var(--error-color)]"
          title={card.errorMessage}
          data-testid="live-monitor-card-error"
        >
          {card.errorMessage}
        </p>
      )}

      {card.prSignal && (
        <div className="min-w-0">
          <PrQuickSignalBadge signal={card.prSignal} />
        </div>
      )}

      {hasLineage && (
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          <GitForkIcon className="size-3 shrink-0" aria-hidden="true" />
          {card.parentLabel && (
            <span className="min-w-0 flex-1 truncate" title={card.parentLabel}>
              {t('monitor.card.parent', { name: card.parentLabel })}
            </span>
          )}
          {card.childCount > 0 && (
            <span className="shrink-0 tabular-nums">
              {t('monitor.card.children', { count: card.childCount })}
            </span>
          )}
        </div>
      )}

      <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="min-h-11 px-2.5 sm:min-h-7"
          data-testid="live-monitor-card-open"
          onClick={() => onOpen(card)}
        >
          <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
          <span>{t('monitor.card.open')}</span>
        </Button>

        {card.canCancel && onStop && (
          <Button
            type="button"
            size="xs"
            variant="destructive"
            disabled={cancelling}
            className="min-h-11 px-2.5 sm:min-h-7"
            data-testid="live-monitor-card-stop"
            aria-label={t('monitor.card.stopAction', { name: card.label })}
            onClick={() => onStop(card)}
          >
            {cancelling ? (
              <LoaderCircleIcon
                className="size-3.5 animate-spin"
                aria-hidden="true"
              />
            ) : (
              <SquareStopIcon className="size-3.5" aria-hidden="true" />
            )}
            <span>
              {cancelling ? t('monitor.card.stopping') : t('monitor.card.stop')}
            </span>
          </Button>
        )}

        {hasLineage && onFocusLineage && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="ms-auto min-h-11 px-2 sm:min-h-7"
            data-testid="live-monitor-card-lineage"
            onClick={() => onFocusLineage(card)}
          >
            <GitForkIcon className="size-3.5" aria-hidden="true" />
            <span>{t('monitor.card.lineage')}</span>
          </Button>
        )}
      </div>
    </article>
  );
});
