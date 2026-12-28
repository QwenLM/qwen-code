/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import { CopyIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import {
  formatSelectionStatistic,
  selectionStatistics,
  type SelectionStatistics,
} from '../messages/table-value-format';
import { Button } from '../ui/button';
import { selectionMessages } from './messages';
import type { TableSelection } from './selection';

export function DelimitedSelectionBar({
  selection,
}: {
  selection: TableSelection;
}) {
  const { source, rowCount, columns, value } = selection;
  const stats = useMemo(
    () => selectionStatistics({ source, rowCount, columns, value }),
    [source, rowCount, columns, value],
  );
  return (
    <SelectionBar
      stats={stats}
      count={rowCount * columns.length}
      filtered={!!selection.search}
      preview={selection.previewTruncated}
    />
  );
}

export function SelectionBar({
  stats,
  count,
  filtered,
  preview,
}: {
  stats: SelectionStatistics | null;
  count: number;
  filtered: boolean;
  preview?: boolean;
}) {
  const { language, t } = useI18n();
  const messages = selectionMessages[language];
  const scope = [preview && messages.previewOnly, filtered && messages.subset]
    .filter(Boolean)
    .join(' · ');
  const metrics: [string, string | number][] = [
    [t('markdownTable.selection.selected'), count],
  ];
  if (stats) {
    metrics.push(
      [t('markdownTable.selection.nonEmpty'), stats.nonEmptyCount],
      [t('markdownTable.selection.numeric'), stats.numericCount],
      [messages.blank, count - stats.nonEmptyCount],
    );
    if (stats.canAggregate) {
      for (const key of ['sum', 'average', 'min', 'max'] as const) {
        let value: string;
        if (stats.format !== 'number')
          value = formatSelectionStatistic(stats[key], stats, language);
        else if (key === 'sum' || key === 'average')
          value = stats.total.format(
            language,
            key === 'sum' ? 1 : stats.numericCount,
          );
        else
          value = new Intl.NumberFormat(language, {
            maximumSignificantDigits: 17,
          }).format(stats[key] || 0);
        metrics.push([t(`markdownTable.selection.${key}`), value]);
      }
    }
  }
  const summary = [scope, ...metrics.map(([name, value]) => `${name} ${value}`)]
    .filter(Boolean)
    .join('\t');
  return (
    <div
      data-table-statistics=""
      data-selection-copy-ignore
      className="sticky bottom-0 flex w-full min-w-0 shrink-0 items-center gap-2 rounded-b-xl border-t border-border bg-card px-2 py-1 text-xs text-muted-foreground tabular-nums"
    >
      <div
        className="flex min-w-0 items-center gap-3 overflow-x-auto whitespace-nowrap focus-visible:outline-ring focus-visible:-outline-offset-2"
        role="group"
        tabIndex={0}
        aria-label={t('markdownTable.selection.statistics')}
      >
        {scope && <span>{scope}</span>}
        {!stats && <span>{messages.limit}</span>}
        {metrics.map(([name, value]) => (
          <span key={name}>
            {name} <bdi className="font-medium text-foreground">{value}</bdi>
          </span>
        ))}
      </div>
      {stats && <CopyStatistics key={summary} summary={summary} />}
    </div>
  );
}

function CopyStatistics({ summary }: { summary: string }) {
  const { language, t } = useI18n();
  const [status, setStatus] = useState<{ text: string; nonce: number }>();
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(undefined), 1800);
    return () => clearTimeout(timer);
  }, [status]);
  const label = selectionMessages[language].copyStats;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-7 max-w-[50%] shrink-0 gap-1 px-2 text-xs text-foreground [@media(any-pointer:coarse)]:h-9"
      aria-label={label}
      onClick={async () => {
        let text: string;
        try {
          await writeClipboardText(summary);
          text = t('code.copied');
        } catch {
          text = t('trajectory.inspector.copyFailed');
        }
        setStatus((current) => ({ text, nonce: (current?.nonce ?? 0) + 1 }));
      }}
    >
      <CopyIcon aria-hidden="true" className="size-3.5" />
      <span aria-live="polite" className="truncate">
        {status?.text || label}
      </span>
    </Button>
  );
}
