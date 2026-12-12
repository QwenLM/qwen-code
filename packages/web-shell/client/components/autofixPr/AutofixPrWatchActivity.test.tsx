// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { AutofixPrWatchActivity } from './AutofixPrWatchActivity';

it('hides absent records and shows the last outcome separately from the newest activity', () => {
  expect(renderToStaticMarkup(<AutofixPrWatchActivity />)).toBe('');
  const lastFix = { kind: 'lostSnapshot', at: '2026-11-01T01:02:03.000Z' };
  const events = [
    lastFix,
    { kind: 'review', at: '2026-11-02T01:02:03.000Z' },
    { kind: 'private', at: lastFix.at },
    { kind: 'failed', at: 'secret' },
  ];
  const node = document.createElement('div');
  node.innerHTML = renderToStaticMarkup(
    <I18nProvider language="en">
      <AutofixPrWatchActivity activity={{ events, lastFix }} />
    </I18nProvider>,
  );
  expect(node.querySelector('details')?.open).toBe(false);
  expect(node.querySelector('summary')?.textContent).toContain(
    'Last fix: Fix blocked: missing snapshot',
  );
  expect(node.querySelectorAll('li')).toHaveLength(2);
  expect(node.querySelector('time')?.dateTime).toBe(events[1].at);
  expect(node.innerHTML).not.toMatch(/private|secret/);
});
