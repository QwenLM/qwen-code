/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CircleCheckIcon,
  CircleXIcon,
  Clock3Icon,
  GitPullRequestIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { isExternalOpenUrl } from '../../utils/externalOpen';
import type { LiveMonitorPrSignal } from './live-monitor-model';

interface PrQuickSignalBadgeProps {
  signal: LiveMonitorPrSignal;
  compact?: boolean;
}

export function PrQuickSignalBadge({
  signal,
  compact = false,
}: PrQuickSignalBadgeProps) {
  const { t } = useI18n();
  const openExternal = useExternalLinkOpener();
  const safeHref = isExternalOpenUrl(signal.url) ? signal.url : undefined;

  const toneClass =
    signal.severity === 'danger'
      ? 'border-[color-mix(in_srgb,var(--error-color)_45%,transparent)] bg-[color-mix(in_srgb,var(--error-color)_12%,transparent)] text-[var(--error-color)]'
      : signal.severity === 'warning'
        ? 'border-[color-mix(in_srgb,var(--warning-color)_45%,transparent)] bg-[color-mix(in_srgb,var(--warning-color)_12%,transparent)] text-[var(--warning-color)]'
        : signal.severity === 'success'
          ? 'border-[color-mix(in_srgb,var(--success-color)_45%,transparent)] bg-[color-mix(in_srgb,var(--success-color)_12%,transparent)] text-[var(--success-color)]'
          : 'border-border bg-muted/60 text-muted-foreground';

  const statusChips: Array<{
    key: string;
    label: string;
    icon: 'fail' | 'warn' | 'pending' | 'ok';
  }> = [];
  if (signal.hasFailingCi) {
    statusChips.push({
      key: 'ci-fail',
      label: t('monitor.card.prCiFailing', {
        count: signal.failingChecksCount,
      }),
      icon: 'fail',
    });
  }
  if (signal.hasConflict) {
    statusChips.push({
      key: 'conflict',
      label: t('monitor.card.prConflict'),
      icon: 'fail',
    });
  }
  if (signal.changesRequested) {
    statusChips.push({
      key: 'changes',
      label: t('monitor.card.prChangesRequested'),
      icon: 'fail',
    });
  }
  if (signal.hasPendingCi) {
    statusChips.push({
      key: 'ci-pending',
      label: t('monitor.card.prCiPending', {
        count: signal.pendingChecksCount,
      }),
      icon: 'pending',
    });
  }
  if (signal.unresolvedThreads > 0 && !compact) {
    statusChips.push({
      key: 'threads',
      label: t('monitor.card.prThreads', { count: signal.unresolvedThreads }),
      icon: 'warn',
    });
  }
  if (signal.approved && statusChips.length === 0) {
    statusChips.push({
      key: 'approved',
      label: t('monitor.card.prApproved'),
      icon: 'ok',
    });
  }

  const visibleChips = compact
    ? statusChips.slice(0, 2)
    : statusChips.slice(0, 3);

  const prPillClass = `inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] font-medium tabular-nums leading-tight transition-colors ${toneClass}`;

  return (
    <span
      className="inline-flex min-w-0 flex-wrap items-center gap-1"
      data-testid="pr-quick-signal"
      data-pr-severity={signal.severity}
    >
      {safeHref ? (
        <a
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          className={`${prPillClass} hover:opacity-85 focus-visible:outline-2 focus-visible:outline-ring`}
          onClick={(event) => {
            event.stopPropagation();
            openExternal(event, safeHref);
          }}
        >
          <GitPullRequestIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>#{signal.number}</span>
        </a>
      ) : (
        <span className={prPillClass}>
          <GitPullRequestIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>#{signal.number}</span>
        </span>
      )}
      {visibleChips.map((chip) => (
        <span
          key={chip.key}
          className={`inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-tight tabular-nums ${
            chip.icon === 'fail'
              ? 'bg-[color-mix(in_srgb,var(--error-color)_14%,transparent)] text-[var(--error-color)]'
              : chip.icon === 'warn' || chip.icon === 'pending'
                ? 'bg-[color-mix(in_srgb,var(--warning-color)_14%,transparent)] text-[var(--warning-color)]'
                : 'bg-[color-mix(in_srgb,var(--success-color)_14%,transparent)] text-[var(--success-color)]'
          }`}
        >
          {chip.icon === 'fail' ? (
            <CircleXIcon className="size-2.5 shrink-0" aria-hidden="true" />
          ) : chip.icon === 'warn' ? (
            <TriangleAlertIcon
              className="size-2.5 shrink-0"
              aria-hidden="true"
            />
          ) : chip.icon === 'pending' ? (
            <Clock3Icon className="size-2.5 shrink-0" aria-hidden="true" />
          ) : (
            <CircleCheckIcon className="size-2.5 shrink-0" aria-hidden="true" />
          )}
          <span>{chip.label}</span>
        </span>
      ))}
    </span>
  );
}
