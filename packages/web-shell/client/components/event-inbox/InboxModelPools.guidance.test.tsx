// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import type { DaemonInboxAgentSettings } from '@qwen-code/sdk/daemon';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxModelPools } from './InboxModelPools';

type Pools = NonNullable<DaemonInboxAgentSettings['modelPools']>;
const flash: Pools[number] = {
  id: 'a',
  name: 'Review',
  purpose: 'maintenance',
  costTier: 'flash',
  members: [
    { modelServiceId: 'a', enabled: false },
    { modelServiceId: 'b', enabled: true },
    { modelServiceId: 'c', enabled: true },
  ],
};
const high: Pools[number] = { ...flash, id: 'b', costTier: 'high' };

afterEach(cleanup);

function setup(initial: Pools, errors = new Map<string, string>()) {
  function Editor() {
    const [pools, setPools] = useState(initial);
    return (
      <I18nProvider language="en">
        <InboxModelPools
          pools={pools}
          sessionModels={['a', 'b', 'c']}
          errors={errors}
          onChange={setPools}
        />
      </I18nProvider>
    );
  }
  const { container } = render(<Editor />);
  fireEvent.click(container.querySelector('summary')!);
}

it('updates the default as maintenance pools change, ignoring development tiers', () => {
  setup([flash, high]);
  const guidance = screen.getByText(/Matching confirmed preferences/);
  expect(guidance.textContent).toContain('Flash is the default');
  expect(guidance.textContent).toContain('Fallback stays in the same pool');
  expect(guidance.textContent).toContain('No automatic upgrade');
  const pool = within(screen.getByRole('group', { name: 'Pool 1' }));
  fireEvent.change(pool.getByLabelText('Purpose'), {
    target: { value: 'development' },
  });
  expect(guidance.textContent).toContain('High is the default');
  expect(guidance.textContent).not.toContain('Flash');
});

it('does not suggest maintenance routing for development alone', () => {
  setup([{ ...flash, purpose: 'development' }]);
  expect(screen.queryByText(/Matching confirmed preferences/)).toBeNull();
});

it('keeps the maintenance default visible when development pools conflict', () => {
  setup(
    [
      flash,
      { ...high, purpose: 'development' },
      { ...flash, id: 'c', purpose: 'development' },
    ],
    new Map([
      ['pool:1:routing', 'routingConflict'],
      ['pool:2:routing', 'routingConflict'],
    ]),
  );
  expect(screen.getByText(/Flash is the default/)).toBeTruthy();
});

it('explains pauses without advertising a default for conflicting maintenance pools', () => {
  setup(
    [flash, { ...flash, id: 'b' }],
    new Map([['pool:0:routing', 'routingConflict']]),
  );
  expect(
    screen.getByText(
      /Conflicting preferences or a missing or duplicate target pool pause routing/,
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/is the default/)).toBeNull();
});

it('does not promise a backup when the pool disables fallback', () => {
  setup([{ ...flash, allowFallback: false }]);
  expect(screen.getByText('First candidate')).toBeTruthy();
  expect(screen.queryByText('Backup candidate')).toBeNull();
  expect(screen.getByText('Fallback disabled')).toBeTruthy();
});

it('tracks candidate roles by enabled draft order, including when none remain', () => {
  setup([flash]);
  expect(screen.getByText(/Model health at runtime/)).toBeTruthy();
  const member = (n: number, description: string) =>
    screen.getByRole('group', { name: `Member ${n}`, description });
  member(1, 'Disabled');
  const first = member(2, 'First candidate');
  const backup = member(3, 'Backup candidate');
  fireEvent.click(within(backup).getByRole('button', { name: 'Move up' }));
  expect(member(2, 'First candidate')).toBe(backup);
  expect(member(3, 'Backup candidate')).toBe(first);
  fireEvent.click(within(backup).getByRole('checkbox'));
  expect(member(2, 'Disabled')).toBe(backup);
  expect(member(3, 'First candidate')).toBe(first);
  fireEvent.click(within(first).getByRole('checkbox'));
  expect(screen.queryByText('First candidate')).toBeNull();
  expect(screen.getAllByText('Disabled')).toHaveLength(3);
});
