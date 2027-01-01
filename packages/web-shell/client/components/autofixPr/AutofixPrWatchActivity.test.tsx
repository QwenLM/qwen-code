// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { DaemonAutofixPrWatch } from '../../daemon/workspace/types';
import { I18nProvider } from '../../i18n';
import { AutofixPrWatchActivity } from './AutofixPrWatchActivity';
import { AutofixPrWatchSummary } from './AutofixPrWatchSummary';

const watch = (
  activity?: DaemonAutofixPrWatch['activity'],
): DaemonAutofixPrWatch => ({
  pr: 12,
  repo: 'o/r',
  host: 'github.com',
  url: 'https://github.com/o/r/pull/12',
  headRefName: 'feat',
  headSha: 'a'.repeat(40),
  pushes: 1,
  maxPushes: 10,
  session: 's1',
  preparedAt: null,
  lastCheck: null,
  checkedRecently: true,
  lastRound: null,
  stopped: null,
  watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
  ended: null,
  needsHuman: [],
  worktreeExists: true,
  fix: null,
  ...(activity ? { activity } : {}),
});

const renderNode = (element: React.ReactElement) => {
  const node = document.createElement('div');
  node.innerHTML = renderToStaticMarkup(
    <I18nProvider language="en">{element}</I18nProvider>,
  );
  return node;
};

it('hides absent or all-invalid records and shows the last outcome separately from the newest activity', () => {
  expect(renderToStaticMarkup(<AutofixPrWatchActivity />)).toBe('');
  const lastFix = { kind: 'lostSnapshot', at: '2026-11-01T01:02:03.000Z' };
  const events = [
    lastFix,
    { kind: 'review', at: '2026-11-02T01:02:03.000Z' },
    { kind: 'private', at: lastFix.at },
    { kind: 'failed', at: 'secret' },
  ];
  const node = renderNode(
    <AutofixPrWatchActivity activity={{ events, lastFix }} />,
  );
  expect(node.querySelector('details')?.open).toBe(false);
  expect(node.querySelector('summary')?.textContent).toContain(
    'Last fix: Fix blocked: missing snapshot',
  );
  expect(node.querySelectorAll('li')).toHaveLength(2);
  expect(node.querySelector('time')?.dateTime).toBe(events[1].at);
  expect(node.innerHTML).not.toMatch(/private|secret/);

  // All-invalid events with no valid lastFix render nothing.
  expect(
    renderNode(
      <AutofixPrWatchActivity
        activity={{
          events: [{ kind: 'private', at: lastFix.at }],
          lastFix: { kind: 'private', at: lastFix.at },
        }}
      />,
    ).innerHTML,
  ).toBe('');

  // Unlabelable lastFix is omitted while valid events still render, capped at 12 rows.
  const many = Array.from({ length: 15 }, (_, index) => ({
    kind: 'pushed',
    at: `2026-11-${String(index + 1).padStart(2, '0')}T01:02:03.000Z`,
  }));
  const bounded = renderNode(
    <AutofixPrWatchActivity
      activity={{ events: many, lastFix: { kind: 'private', at: lastFix.at } }}
    />,
  );
  expect(bounded.querySelectorAll('li')).toHaveLength(12);
  expect(bounded.querySelector('summary')?.textContent).not.toContain(
    'Last fix:',
  );

  // Empty valid events with a surviving lastFix still display the compact summary without an empty list.
  const onlyFix = renderNode(
    <AutofixPrWatchActivity activity={{ events: [], lastFix }} />,
  );
  expect(onlyFix.textContent).toContain(
    'Last fix: Fix blocked: missing snapshot',
  );
  expect(onlyFix.querySelector('ol')).toBeNull();
});

it('wires AutofixPrWatchActivity into AutofixPrWatchSummary only when activity is present', () => {
  const legacy = renderNode(<AutofixPrWatchSummary watch={watch()} />);
  expect(legacy.querySelector('details')).toBeNull();
  expect(legacy.textContent).not.toContain('Recent activity');

  const active = renderNode(
    <AutofixPrWatchSummary
      watch={watch({
        events: [{ kind: 'pushed', at: '2026-12-12T01:02:03.000Z' }],
      })}
    />,
  );
  expect(active.querySelector('details')).not.toBeNull();
  expect(active.textContent).toContain('Recent activity');
  expect(active.textContent).toContain('Changes pushed');
});
