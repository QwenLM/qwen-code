// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { ScheduledTaskStatus } from './ScheduledTaskStatus';
import styles from './ScheduledTasksDialog.module.css';

afterEach(cleanup);

function status(
  runs: DaemonScheduledTask['runs'],
  lastOutcome?: NonNullable<DaemonScheduledTask['gateStatus']>['lastOutcome'],
  gate: string | null = lastOutcome ? 'probe' : null,
) {
  const task: DaemonScheduledTask = {
    id: 't',
    name: null,
    prompt: 'check',
    enabled: true,
    recurring: true,
    cron: '* * * * *',
    createdAt: 1,
    lastFiredAt: 120000,
    nextRunAt: null,
    sessionId: 'bound',
    gate,
    runs,
    gateStatus: lastOutcome && {
      lastOutcome,
      lastAt: 3,
      consecutiveFailures: 0,
      quietSinceDelivery: 0,
    },
  };
  return render(
    <I18nProvider language="en">
      <ScheduledTaskStatus task={task} />
    </I18nProvider>,
  ).container;
}

const failed = { at: 1, sessionDispatchFailed: true };

it.each(['failed', 'blocked'] as const)(
  'shows gate %s and failed dispatch independently of the bound session',
  (gate) => {
    const card = status([failed], gate);
    expect(
      Array.from(
        card.querySelectorAll(`.${styles.warning}`),
        (el) => el.textContent,
      ),
    ).toEqual([`Gate ${gate}`, 'Dispatch failed · no session']);
  },
);

it('keeps fallback and quiet informational despite a historical gate failure', () => {
  const card = status([{ ...failed, gate: 'failed', sessionId: 's' }], 'quiet');
  expect(card.textContent).toContain('Gate quiet');
  expect(card.textContent).toContain('Fell back to task session');
  expect(card.querySelector(`.${styles.warning}`)).toBeNull();
});

it('does not hide a failed dispatch after a quiet check', () => {
  expect(
    status([failed], 'quiet').querySelector(`.${styles.warning}`)?.textContent,
  ).toBe('Dispatch failed · no session');
});

it('reports only the latest trigger, not completion or a stale failure', () => {
  expect(status([failed, { at: 2 }]).textContent).toBe('Triggered');
  expect(status([{ at: 2 }, failed]).textContent).toBe('Triggered');
  expect(
    status([
      { at: 1 },
      { at: 3, sessionDispatchFailed: true },
      { at: 2 },
    ]).querySelector(`.${styles.warning}`)?.textContent,
  ).toBe('Dispatch failed · no session');
  expect(status([{ at: 1, withheld: true }]).textContent).toBe('Skipped');
  expect(status([]).textContent).toBe('No trigger recorded');
  expect(status([], 'delivered').textContent).toBe('Gate delivered');
});

it('keeps the gate result alongside dispatch at the same scheduled instant', () => {
  const run = { at: 3, gate: 'delivered' } as const;
  const triggered = status([run], 'delivered');
  expect(triggered.textContent).toContain('Gate delivered');
  expect(triggered.textContent).toContain('Triggered');
  const missed = status([{ ...run, sessionDispatchFailed: true }], 'delivered');
  expect(missed.textContent).toContain('Gate delivered');
  expect(missed.querySelector(`.${styles.warning}`)?.textContent).toBe(
    'Dispatch failed · no session',
  );
});

it('shows a newer manual run instead of an older informational gate status', () => {
  const card = status([{ at: 5 }], 'quiet');
  expect(card.textContent).toContain('Triggered');
  expect(card.textContent).not.toContain('Gate quiet');
  expect(card.querySelector(`.${styles.warning}`)).toBeNull();
});

it.each(['failed', 'blocked'] as const)(
  'distinguishes current and historical %s checks after replacing or clearing a gate',
  (gate) => {
    const runs = [{ at: 3, gate }];
    const current = status(runs, gate);
    expect(current.textContent).toBe(`Gate ${gate}`);
    expect(current.querySelectorAll(`.${styles.warning}`)).toHaveLength(1);

    for (const command of ['replacement', null]) {
      const history = status(runs, undefined, command);
      expect(history.textContent).toBe(`Previous check · Gate ${gate}`);
      expect(history.querySelector(`.${styles.warning}`)).toBeNull();
    }
  },
);

it('lets a newer quiet gate check supersede an older failed or blocked run', () => {
  const quietAfterFailure = status([{ at: 1, gate: 'failed' }], 'quiet');
  expect(quietAfterFailure.textContent).toContain('Gate quiet');
  expect(quietAfterFailure.textContent).not.toContain('Gate failed');
  expect(quietAfterFailure.querySelector(`.${styles.warning}`)).toBeNull();

  const quietAfterBlocked = status([{ at: 1, gate: 'blocked' }], 'quiet');
  expect(quietAfterBlocked.textContent).toContain('Gate quiet');
  expect(quietAfterBlocked.textContent).not.toContain('Gate blocked');
  expect(quietAfterBlocked.querySelector(`.${styles.warning}`)).toBeNull();
});

it('lets a newer run supersede an older informational gate status', () => {
  for (const outcome of ['quiet', 'delivered'] as const) {
    const failed = status([{ at: 5, sessionDispatchFailed: true }], outcome);
    expect(failed.textContent).toContain('Dispatch failed · no session');
    expect(failed.textContent).not.toContain('Gate ');

    const withheld = status([{ at: 1, withheld: true }], outcome);
    expect(withheld.textContent).toContain('Gate ');
    expect(withheld.textContent).not.toContain('Skipped');
  }
  const deliveredAfterFailure = status(
    [{ at: 1, gate: 'failed' }],
    'delivered',
  );
  expect(deliveredAfterFailure.textContent).toBe('Gate delivered');
  expect(deliveredAfterFailure.querySelector(`.${styles.warning}`)).toBeNull();
});

it('ignores leftover gateStatus when no gate is configured', () => {
  const card = status([], 'failed', null);
  expect(card.textContent).toBe('No trigger recorded');
  expect(card.querySelector(`.${styles.warning}`)).toBeNull();
});

it('falls back to legacy lastFiredAt when runs is absent but keeps [] as no trigger', () => {
  const baseTask: DaemonScheduledTask = {
    id: 'legacy',
    name: null,
    prompt: 'check',
    enabled: true,
    recurring: true,
    cron: '* * * * *',
    createdAt: 1,
    lastFiredAt: 120000,
    nextRunAt: null,
    sessionId: 'bound',
    runs: [],
  };
  const legacy = render(
    <I18nProvider language="en">
      <ScheduledTaskStatus
        task={
          { ...baseTask, runs: undefined } as unknown as DaemonScheduledTask
        }
      />
    </I18nProvider>,
  );
  expect(legacy.container.textContent).toBe('Triggered');
  legacy.unmount();
  const normalized = render(
    <I18nProvider language="en">
      <ScheduledTaskStatus task={baseTask} />
    </I18nProvider>,
  );
  expect(normalized.container.textContent).toBe('No trigger recorded');
  normalized.unmount();
  const nullRuns = render(
    <I18nProvider language="en">
      <ScheduledTaskStatus
        task={{ ...baseTask, runs: null } as unknown as DaemonScheduledTask}
      />
    </I18nProvider>,
  );
  expect(nullRuns.container.textContent).toBe('No trigger recorded');
});

it('shows gate unsupported warning when daemon runtime pauses gated triggers', () => {
  const task: DaemonScheduledTask = {
    id: 'gated',
    name: null,
    prompt: 'check',
    enabled: true,
    recurring: true,
    cron: '* * * * *',
    createdAt: 1,
    lastFiredAt: 120000,
    nextRunAt: null,
    sessionId: 'bound',
    gate: 'echo ok',
    gateSchedulingUnsupported: {
      code: 'gate_not_supported',
      message: 'Gate unsupported',
    },
    runs: [],
  };
  const { container } = render(
    <I18nProvider language="en">
      <ScheduledTaskStatus task={task} />
    </I18nProvider>,
  );
  expect(container.querySelector(`.${styles.caution}`)?.textContent).toBe(
    'Gate auto-trigger unsupported',
  );
});
