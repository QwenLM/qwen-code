/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { useI18n } from '../../i18n';
import { selectionMessages } from '../table-selection/messages';
import {
  selectionTag,
  type TableSelection,
} from '../table-selection/selection';
import { Button } from '../ui/button';
import { analysisQuickActions } from './analysis-quick-actions';
import type { ChartSample } from './chart-data';
import { quickActionMessages } from './quick-action-messages';

export type AnalysisDraft = {
  text: string;
  tag: ReturnType<typeof selectionTag>;
};

export function AnalysisQuickActions({
  selection,
  sample,
  onDraft,
}: {
  selection: TableSelection;
  sample: ChartSample;
  onDraft: (draft: AnalysisDraft) => boolean;
}) {
  const { language } = useI18n();
  const [blocked, setBlocked] = useState<TableSelection>();
  const m = quickActionMessages[language];
  const actions = analysisQuickActions(sample);
  if (!actions.length) return null;
  return (
    <div
      role="group"
      aria-label={m.title}
      className="grid min-w-0 gap-2 text-xs"
    >
      <span className="text-muted-foreground">
        {m.title} · {m.limits}
      </span>
      <div className="flex min-w-0 flex-wrap gap-2">
        {actions.map(({ kind, columns }) => {
          const letters = columns.map((c) => c.letter).join(', ');
          const [label, question] = m[kind];
          return (
            <Button
              key={kind}
              type="button"
              variant="outline"
              size="sm"
              className="h-auto min-h-9 max-w-full whitespace-normal [overflow-wrap:anywhere]"
              onBlur={() => setBlocked(undefined)}
              onClick={() => {
                const tag = selectionTag(
                  {
                    ...selection,
                    columns: columns.map((c) => c.index),
                    address: undefined,
                    sourceRow: (i) => sample.rows[i]!,
                    heading: (id) => columns.find((c) => c.index === id)!.name,
                    value: (i, id) =>
                      columns.find((c) => c.index === id)!.values[i]!,
                  },
                  language,
                );
                const added = onDraft({
                  text: `${m.scope} (${letters}): ${question}`,
                  tag,
                });
                setBlocked(added ? undefined : selection);
              }}
            >
              {label} <bdi dir="ltr">{letters}</bdi>
            </Button>
          );
        })}
      </div>
      {blocked === selection && (
        <span role="status">{selectionMessages[language].blocked}</span>
      )}
    </div>
  );
}
