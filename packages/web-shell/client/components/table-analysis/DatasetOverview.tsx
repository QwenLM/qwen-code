/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo } from 'react';
import { useI18n } from '../../i18n';
import type { ChartSample } from './chart-data';
import { isNonblank } from './column-profile';
import { overviewMessages, profileMessages } from './profile-messages';

export const DatasetOverview = memo(function DatasetOverview({
  sample: { rows, columns },
}: {
  sample: ChartSample;
}) {
  const { language } = useI18n();
  const m = overviewMessages[language];
  let missing = 0;
  let numbers = 0;
  let other = 0;
  let empty = 0;
  let mixed = 0;
  for (const { values, count } of columns) {
    const nonblank = values.filter(isNonblank).length;
    missing += values.length - nonblank;
    if (!nonblank) empty++;
    else if (!count) other++;
    else if (count === nonblank) numbers++;
    else mixed++;
  }
  return (
    <section
      data-web-shell-dataset-overview=""
      aria-label={profileMessages[language].sample}
      className="grid gap-1 border-b pb-2"
    >
      <div className="flex flex-wrap justify-between gap-x-2">
        <span className="font-medium">
          {profileMessages[language].sample}{' '}
          <bdi dir="ltr">
            {rows.length} × {columns.length}
          </bdi>{' '}
          ({m.dimensions})
        </span>
        <span>
          {m.missing} + NULL{' '}
          <bdi dir="ltr">
            {missing} / {rows.length * columns.length}
          </bdi>
        </span>
      </div>
      <div className="text-muted-foreground">{m.types}</div>
      <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0">
        <li>
          {m.numbers} {numbers}
        </li>
        <li>
          {m.other} {other}
        </li>
        <li>
          {m.empty} {empty}
        </li>
        <li>
          {m.mixed} {mixed}
        </li>
      </ul>
      {mixed > 0 && <p className="m-0 text-muted-foreground">{m.hint}</p>}
    </section>
  );
});
