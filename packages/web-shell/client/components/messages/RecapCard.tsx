/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { HistoryIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Card } from '../ui/card';
import { ManualRecapDetails } from './ManualRecapDetails';
import type { ManualRecap } from './manual-recap';

export function RecapCard({
  recap,
  data,
}: {
  recap: string;
  data?: ManualRecap;
}) {
  const { language, t } = useI18n();

  const text = recap.replaceAll('；', '；\n');
  const lines =
    typeof Intl.Segmenter === 'function'
      ? Array.from(
          new Intl.Segmenter(language, { granularity: 'sentence' }).segment(
            text,
          ),
          ({ segment }) => segment,
        )
      : text.split('\n');
  const items = lines
    .map((line) => line.trim().replace(/^[-*•]\s+/, ''))
    .filter(Boolean);

  const summary = (
    <div role="status" className="flex flex-col gap-2">
      <div className="flex items-center gap-1 text-sm leading-[22px] font-medium">
        <HistoryIcon size={16} aria-hidden />
        {t('recap.title')}
      </div>
      <ul className="flex flex-col gap-1 text-xs leading-[18px]">
        {items.map((item, index) => {
          const prefix = item.match(/^(?:下一步|Next)[:：]/i)?.[0];
          return (
            <li
              key={index}
              className="relative ps-6 wrap-anywhere before:absolute before:start-1.5 before:top-[7px] before:size-1 before:rounded-full before:bg-current"
            >
              {prefix && <span className="font-medium">{prefix}</span>}
              {item.slice(prefix?.length)}
            </li>
          );
        })}
      </ul>
    </div>
  );
  if (import.meta.env.MODE !== 'transcript' && data) {
    return (
      <ManualRecapDetails
        recap={data}
        preview={items.join(' ')}
        summary={summary}
      />
    );
  }
  return (
    <Card className="mt-5 min-w-0 gap-2 rounded-[12px] bg-gray-50 p-3 text-secondary-foreground ring-0 dark:bg-muted dark:text-muted-foreground">
      {summary}
    </Card>
  );
}
