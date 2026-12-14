/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  GitForkIcon,
  LoaderCircleIcon,
  PanelRightIcon,
  SquareStopIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { PrQuickSignalBadge } from '../monitor/PrQuickSignalBadge';
import { Button } from '../ui/button';
import {
  buildSubSessionFleetEntries,
  summarizeSubSessionFleet,
} from './sub-session-fleet-model';

export interface SubSessionFleetBannerProps {
  sessionKey?: string;
  subSessions: readonly DaemonSessionSubSessionTaskStatus[];
  baseWorkspaceCwd?: string;
  catalogSummaries?: ReadonlyMap<string, DaemonSessionSummary>;
  onOpenSubSession?: (task: DaemonSessionSubSessionTaskStatus) => void;
  onCancelSubSession?: (
    task: DaemonSessionSubSessionTaskStatus,
  ) => Promise<void> | void;
  cancellingSubSessionIds?: ReadonlySet<string>;
  onOpenPanel?: () => void;
}

export function SubSessionFleetBanner({
  sessionKey,
  subSessions,
  baseWorkspaceCwd,
  catalogSummaries,
  onOpenSubSession,
  onCancelSubSession,
  cancellingSubSessionIds,
  onOpenPanel,
}: SubSessionFleetBannerProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [sessionKey]);

  const entries = useMemo(
    () =>
      buildSubSessionFleetEntries(subSessions, {
        baseWorkspaceCwd,
        catalogSummaries,
      }),
    [baseWorkspaceCwd, catalogSummaries, subSessions],
  );
  const summary = useMemo(() => summarizeSubSessionFleet(entries), [entries]);

  useEffect(() => {
    if (!summary.shouldShowBanner && expanded) setExpanded(false);
  }, [expanded, summary.shouldShowBanner]);

  if (!summary.shouldShowBanner) return null;

  const totalSafe = Math.max(summary.total, 1);

  return (
    <div
      className="border-b border-border bg-muted/35 px-3 py-1.5 text-xs text-foreground sm:px-4"
      data-testid="sub-session-fleet-banner"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`${
            expanded
              ? t('subSessionFleet.banner.collapse')
              : t('subSessionFleet.banner.expand')
          } — ${t('subSessionFleet.progressLabel', {
            completed: summary.completed,
            running: summary.running,
            waiting: summary.waiting,
            failed: summary.failed,
            total: summary.total,
          })}`}
          data-testid="sub-session-fleet-banner-toggle"
          className="inline-flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 rounded-md py-1 text-start hover:text-primary focus-visible:outline-2 focus-visible:outline-ring sm:min-h-7 sm:py-0"
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <GitForkIcon
              className="size-3.5 shrink-0 text-primary"
              aria-hidden="true"
            />
            <span className="font-medium whitespace-nowrap tabular-nums">
              {t('subSessionFleet.banner.title', {
                completed: summary.completed,
                total: summary.total,
              })}
            </span>
          </span>

          <span
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={summary.total}
            aria-valuenow={summary.completed}
            aria-label={t('subSessionFleet.progressLabel', {
              completed: summary.completed,
              running: summary.running,
              waiting: summary.waiting,
              failed: summary.failed,
              total: summary.total,
            })}
            className="flex h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-muted sm:w-20"
          >
            {summary.completed > 0 && (
              <span
                className="h-full bg-[var(--success-color)]"
                style={{ width: `${(summary.completed / totalSafe) * 100}%` }}
              />
            )}
            {summary.running > 0 && (
              <span
                className="h-full bg-primary"
                style={{ width: `${(summary.running / totalSafe) * 100}%` }}
              />
            )}
            {summary.waiting > 0 && (
              <span
                className="h-full bg-[var(--warning-color)]"
                style={{ width: `${(summary.waiting / totalSafe) * 100}%` }}
              />
            )}
            {summary.failed > 0 && (
              <span
                className="h-full bg-[var(--error-color)]"
                style={{ width: `${(summary.failed / totalSafe) * 100}%` }}
              />
            )}
          </span>

          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums">
            {summary.running > 0 && (
              <span className="whitespace-nowrap text-primary">
                {t('subSessionFleet.count.running', { count: summary.running })}
              </span>
            )}
            {summary.waiting > 0 && (
              <span className="font-medium whitespace-nowrap text-[var(--warning-color)]">
                {t('subSessionFleet.count.waiting', { count: summary.waiting })}
              </span>
            )}
            {summary.failed > 0 && (
              <span className="font-medium whitespace-nowrap text-[var(--error-color)]">
                {t('subSessionFleet.count.failed', { count: summary.failed })}
              </span>
            )}
          </span>

          {expanded ? (
            <ChevronUpIcon
              className="ms-auto size-3.5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          ) : (
            <ChevronDownIcon
              className="ms-auto size-3.5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          )}
        </button>

        {onOpenPanel && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="min-h-11 shrink-0 px-2 sm:min-h-7"
            data-testid="sub-session-fleet-banner-open-panel"
            onClick={onOpenPanel}
          >
            <PanelRightIcon className="size-3.5" aria-hidden="true" />
            <span>{t('subSessionFleet.banner.openPanel')}</span>
          </Button>
        )}
      </div>

      {expanded && (
        <ul
          className="mt-2 max-h-52 space-y-1.5 overflow-y-auto border-t border-border/70 pt-2"
          data-testid="sub-session-fleet-banner-list"
        >
          {entries.map((entry) => {
            const cancelling =
              cancellingSubSessionIds?.has(entry.task.sessionId) ?? false;
            return (
              <li
                key={entry.task.id}
                data-session-id={entry.task.sessionId}
                className="flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md px-1.5 py-1 hover:bg-accent/40 sm:flex-nowrap"
              >
                <button
                  type="button"
                  disabled={!onOpenSubSession}
                  className="order-1 inline-flex min-h-11 min-w-0 flex-1 items-center gap-1.5 text-start hover:underline sm:min-h-7"
                  onClick={() => onOpenSubSession?.(entry.task)}
                >
                  <ArrowUpRightIcon
                    className="size-3 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="truncate font-medium">
                    {entry.displayLabel}
                  </span>
                  {entry.location && (
                    <span className="shrink-0 rounded-full border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {entry.location}
                    </span>
                  )}
                </button>
                {entry.prSignal && (
                  <span className="order-3 w-full ps-4 sm:order-2 sm:w-auto sm:shrink-0 sm:ps-0">
                    <PrQuickSignalBadge signal={entry.prSignal} />
                  </span>
                )}
                {entry.canCancel && onCancelSubSession && (
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    disabled={cancelling}
                    aria-label={t('subSessionFleet.stopAction', {
                      name: entry.displayLabel,
                    })}
                    className="order-2 min-h-11 shrink-0 px-2 sm:order-3 sm:min-h-6"
                    onClick={() => void onCancelSubSession(entry.task)}
                  >
                    {cancelling ? (
                      <LoaderCircleIcon
                        className="size-3 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <SquareStopIcon className="size-3" aria-hidden="true" />
                    )}
                    <span>{t('subSessionFleet.stopShort')}</span>
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
