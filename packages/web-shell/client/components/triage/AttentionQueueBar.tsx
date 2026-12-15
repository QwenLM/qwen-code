/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AlertTriangleIcon,
  BellRingIcon,
  ChevronRightIcon,
  GitPullRequestIcon,
  HelpCircleIcon,
  ShieldAlertIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  ATTENTION_ITEM_KINDS,
  summarizeAttentionKinds,
  type AttentionItem,
  type AttentionItemKind,
} from './triage-model';

export interface AttentionQueueBarProps {
  items: readonly AttentionItem[];
  onOpenQueue: (preferredKind?: AttentionItemKind) => void;
  onOpenPrTriage?: () => void;
}

const KIND_ICONS: Record<AttentionItemKind, typeof ShieldAlertIcon> = {
  permission: ShieldAlertIcon,
  question: HelpCircleIcon,
  turn_error: AlertTriangleIcon,
  pr_decision: GitPullRequestIcon,
};

const KIND_CHIP_CLASSES: Record<AttentionItemKind, string> = {
  permission:
    'border-amber-500/40 bg-amber-500/12 text-amber-800 hover:bg-amber-500/20 dark:text-amber-200',
  question:
    'border-sky-500/40 bg-sky-500/12 text-sky-800 hover:bg-sky-500/20 dark:text-sky-200',
  turn_error:
    'border-destructive/40 bg-destructive/12 text-destructive hover:bg-destructive/20',
  pr_decision:
    'border-violet-500/40 bg-violet-500/12 text-violet-800 hover:bg-violet-500/20 dark:text-violet-200',
};

/**
 * Sticky global Attention Queue bar. Renders nothing (0 DOM nodes, 0 px)
 * when there are no blocking items across loaded workspaces.
 */
export function AttentionQueueBar({
  items,
  onOpenQueue,
  onOpenPrTriage,
}: AttentionQueueBarProps) {
  const { t } = useI18n();
  if (items.length === 0) return null;

  const counts = summarizeAttentionKinds(items);

  return (
    <div
      role="region"
      aria-label={t('triage.attention.barRegion')}
      data-testid="attention-queue-bar"
      className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-muted/50 px-3 py-1.5 text-sm text-foreground sm:flex-row sm:items-center sm:gap-2"
    >
      <div className="flex items-center justify-between gap-2 sm:contents">
        <button
          type="button"
          data-testid="attention-queue-open-btn"
          onClick={() => onOpenQueue()}
          className="inline-flex min-h-[44px] shrink-0 items-center gap-2 whitespace-nowrap rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <BellRingIcon className="size-4 shrink-0" aria-hidden="true" />
          <span>
            {t('triage.attention.totalLabel', { count: counts.total })}
          </span>
          <ChevronRightIcon
            className="size-4 shrink-0 rtl:-scale-x-100"
            aria-hidden="true"
          />
        </button>

        {counts.pr_decision > 0 && onOpenPrTriage && (
          <Button
            type="button"
            variant="outline"
            data-testid="attention-open-pr-triage-btn"
            onClick={onOpenPrTriage}
            className="min-h-[44px] h-auto shrink-0 gap-1.5 whitespace-nowrap px-3 py-2 text-xs sm:order-last"
          >
            <GitPullRequestIcon
              className="size-3.5 shrink-0"
              aria-hidden="true"
            />
            <span>{t('triage.attention.openPrTriage')}</span>
          </Button>
        )}
      </div>

      <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto sm:flex-1 sm:flex-wrap sm:overflow-visible">
        {ATTENTION_ITEM_KINDS.map((kind) => {
          const count = counts[kind];
          if (count === 0) return null;
          const Icon = KIND_ICONS[kind];
          const label = t(`triage.attention.kind.${kind}`);
          return (
            <button
              key={kind}
              type="button"
              data-testid={`attention-chip-${kind}`}
              onClick={() => onOpenQueue(kind)}
              className={`inline-flex min-h-[44px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${KIND_CHIP_CLASSES[kind]}`}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t('triage.attention.chipCount', { label, count })}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
