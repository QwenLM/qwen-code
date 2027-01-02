// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useState } from 'react';
import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { InboxCaseWakePicker } from './InboxCaseWakePicker';
import {
  MAX_CUSTOM_WAKE_HORIZON_MS,
  computeTomorrowMorning,
  getCaseEventVersions,
  type CaseWakeEntry,
} from './inbox-case-wake';
import { wakeMessages } from './inbox-wake-messages';

vi.mock('./event-inbox-messages', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./event-inbox-messages')>();
  const { wakeMessages } = await import('./inbox-wake-messages');
  return {
    ...original,
    EVENT_INBOX_MESSAGES_EN: {
      ...original.EVENT_INBOX_MESSAGES_EN,
      ...wakeMessages(0),
    },
    EVENT_INBOX_MESSAGES_ZH: {
      ...original.EVENT_INBOX_MESSAGES_ZH,
      ...wakeMessages(1),
    },
    EVENT_INBOX_MESSAGES_ZH_TW: {
      ...original.EVENT_INBOX_MESSAGES_ZH_TW,
      ...wakeMessages(2),
    },
    EVENT_INBOX_MESSAGES_RU: {
      ...original.EVENT_INBOX_MESSAGES_RU,
      ...wakeMessages(3),
    },
    EVENT_INBOX_MESSAGES_AR: {
      ...original.EVENT_INBOX_MESSAGES_AR,
      ...wakeMessages(4),
    },
    EVENT_INBOX_MESSAGES_JA: {
      ...original.EVENT_INBOX_MESSAGES_JA,
      ...wakeMessages(5),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const baseCase: DaemonInboxCase = {
  id: 'case-1',
  workspaceId: 'ws-project',
  correlationKey: 'pr-42',
  sessionId: 'session-busy-1',
  policyIds: ['ci-policy'],
  state: 'awaiting_user',
  title: 'Review failing check',
  summary: 'Tests failed on branch',
  revision: 5,
  attempts: 1,
  createdAt: 1_000,
  updatedAt: 2_500,
  eventRefs: [
    { id: 'event-a', version: 'v1' },
    { id: 'event-b', version: 'v2' },
  ],
};

function toLocalInputValue(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function setup(options?: {
  item?: Partial<DaemonInboxCase>;
  entry?: CaseWakeEntry;
  sessionBusy?: boolean;
}) {
  const onSet = vi.fn();
  const onClear = vi.fn();
  const makeElement = (overrides?: typeof options) => (
    <I18nProvider language="en">
      <InboxCaseWakePicker
        item={{ ...baseCase, ...overrides?.item }}
        entry={overrides?.entry}
        sessionBusy={overrides?.sessionBusy}
        onSet={onSet}
        onClear={onClear}
      />
    </I18nProvider>
  );
  const rendered = render(makeElement(options));
  return {
    onSet,
    onClear,
    update: (next?: typeof options) => rendered.rerender(makeElement(next)),
  };
}

describe('InboxCaseWakePicker', () => {
  it('starts collapsed and emits timed and update presets cleanly', () => {
    vi.useFakeTimers();
    const now = new Date(2026, 11, 22, 14, 15, 0, 0).getTime();
    vi.setSystemTime(now);

    const { onSet } = setup();
    const toggle = screen.getByTestId('inbox-case-wake-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('inbox-case-wake-panel')).toBeNull();

    // 30 minutes preset
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'In 30 min' }));
    expect(onSet).toHaveBeenLastCalledWith({
      kind: 'until',
      until: now + 30 * 60 * 1000,
    });
    expect(screen.queryByTestId('inbox-case-wake-panel')).toBeNull();

    // 2 hours preset
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'In 2 hours' }));
    expect(onSet).toHaveBeenLastCalledWith({
      kind: 'until',
      until: now + 2 * 60 * 60 * 1000,
    });

    // Tomorrow morning preset
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow morning' }));
    expect(onSet).toHaveBeenLastCalledWith({
      kind: 'until',
      until: computeTomorrowMorning(now),
    });

    // Next update preset
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'On next update' }));
    expect(onSet).toHaveBeenLastCalledWith({
      kind: 'case_updated',
      updatedAt: baseCase.updatedAt,
      eventVersions: getCaseEventVersions(baseCase),
    });
  });

  it('offers session_idle only when sessionBusy is true and item.sessionId exists', () => {
    const { onSet, update } = setup({ sessionBusy: false });
    fireEvent.click(screen.getByTestId('inbox-case-wake-toggle'));
    expect(
      screen.queryByRole('button', { name: 'When session is idle' }),
    ).toBeNull();

    update({ sessionBusy: true, item: { sessionId: undefined } });
    expect(
      screen.queryByRole('button', { name: 'When session is idle' }),
    ).toBeNull();

    update({ sessionBusy: true, item: { sessionId: 'session-busy-1' } });
    fireEvent.click(
      screen.getByRole('button', { name: 'When session is idle' }),
    );
    expect(onSet).toHaveBeenCalledWith({
      kind: 'session_idle',
      sessionId: 'session-busy-1',
      workspaceId: baseCase.workspaceId,
    });
  });

  it('validates custom future times within 30 days and rejects past or out-of-range values', () => {
    vi.useFakeTimers();
    const now = new Date(2026, 11, 22, 10, 0, 0, 0).getTime();
    vi.setSystemTime(now);

    const { onSet } = setup();
    fireEvent.click(screen.getByTestId('inbox-case-wake-toggle'));

    const input = screen.getByLabelText('Custom time (up to 30 days)');
    const submit = screen.getByRole('button', { name: 'Set reminder' });

    // Past time rejected
    fireEvent.change(input, {
      target: { value: toLocalInputValue(now - 60_000) },
    });
    expect(screen.getByRole('alert').textContent).toContain('30 days');
    expect(submit.hasAttribute('disabled')).toBe(true);
    fireEvent.submit(input.closest('form')!);
    expect(onSet).not.toHaveBeenCalled();

    // Current time rejected
    fireEvent.change(input, {
      target: { value: toLocalInputValue(now) },
    });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(submit.hasAttribute('disabled')).toBe(true);

    // Beyond 30 days rejected
    fireEvent.change(input, {
      target: {
        value: toLocalInputValue(now + MAX_CUSTOM_WAKE_HORIZON_MS + 60_000),
      },
    });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(submit.hasAttribute('disabled')).toBe(true);
    fireEvent.submit(input.closest('form')!);
    expect(onSet).not.toHaveBeenCalled();

    // Valid time that becomes past before submit is rejected at submit time
    const twoMinutesLater = now + 2 * 60_000;
    fireEvent.change(input, {
      target: { value: toLocalInputValue(twoMinutesLater) },
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(submit.hasAttribute('disabled')).toBe(false);
    vi.setSystemTime(twoMinutesLater + 1_000);
    fireEvent.click(submit);
    expect(onSet).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeTruthy();

    // Valid future time within 30 days succeeds
    const validTarget = now + 3 * 24 * 60 * 60 * 1000;
    fireEvent.change(input, {
      target: { value: toLocalInputValue(validTarget) },
    });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(submit);
    expect(onSet).toHaveBeenCalledWith({
      kind: 'until',
      until: validTarget,
    });
  });

  it('displays active wake reminders for all condition kinds and supports one-click wake', () => {
    const untilEntry: CaseWakeEntry = {
      workspaceId: baseCase.workspaceId,
      caseId: baseCase.id,
      revision: baseCase.revision,
      createdAt: 1_000,
      condition: {
        kind: 'until',
        until: new Date(2026, 11, 23, 9, 0, 0, 0).getTime(),
      },
    };
    const { onClear, onSet, update } = setup({ entry: untilEntry });
    expect(screen.getByTestId('inbox-case-wake-active').textContent).toContain(
      'Snoozed until',
    );
    expect(
      screen.getByTestId('inbox-case-wake-active').querySelector('time'),
    ).not.toBeNull();

    // Replacing an existing reminder directly via Change reminder
    fireEvent.click(screen.getByRole('button', { name: 'Change reminder' }));
    fireEvent.click(screen.getByRole('button', { name: 'On next update' }));
    expect(onSet).toHaveBeenCalledWith({
      kind: 'case_updated',
      updatedAt: baseCase.updatedAt,
      eventVersions: getCaseEventVersions(baseCase),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Wake now' }));
    expect(onClear).toHaveBeenCalledTimes(1);

    // session_idle active summary
    update({
      entry: {
        ...untilEntry,
        condition: {
          kind: 'session_idle',
          sessionId: 'session-busy-1',
          workspaceId: baseCase.workspaceId,
        },
      },
    });
    expect(screen.getByTestId('inbox-case-wake-active').textContent).toContain(
      'Waiting for session to become idle',
    );
    expect(screen.getByTestId('inbox-case-wake-active').textContent).toContain(
      'session-busy-1',
    );

    // case_updated active summary
    update({
      entry: {
        ...untilEntry,
        condition: {
          kind: 'case_updated',
          updatedAt: baseCase.updatedAt,
          eventVersions: getCaseEventVersions(baseCase),
        },
      },
    });
    expect(screen.getByTestId('inbox-case-wake-active').textContent).toContain(
      'Waiting for next update',
    );
  });

  it('closes the panel on Escape without propagating and resets local state across cases', () => {
    const parentKeyDown = vi.fn();
    const { rerender } = render(
      <div onKeyDown={parentKeyDown}>
        <I18nProvider language="en">
          <InboxCaseWakePicker
            item={baseCase}
            onSet={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>
      </div>,
    );

    const toggle = screen.getByTestId('inbox-case-wake-toggle');
    // When closed, Escape propagates normally to parent.
    fireEvent.keyDown(toggle, { key: 'Escape' });
    expect(parentKeyDown).toHaveBeenCalledTimes(1);

    // When open with focus still on toggle, Escape closes panel without propagating.
    fireEvent.click(toggle);
    fireEvent.keyDown(toggle, { key: 'Escape' });
    expect(screen.queryByTestId('inbox-case-wake-panel')).toBeNull();
    expect(parentKeyDown).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(toggle);

    // When open with focus inside panel, Escape closes panel without propagating.
    fireEvent.click(toggle);
    const panel = screen.getByTestId('inbox-case-wake-panel');
    fireEvent.keyDown(panel, { key: 'Escape' });
    expect(screen.queryByTestId('inbox-case-wake-panel')).toBeNull();
    expect(parentKeyDown).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(toggle);

    // Open and enter text, then switch to another case: panel resets cleanly.
    fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText('Custom time (up to 30 days)'), {
      target: { value: '2026-12-25T10:00' },
    });
    rerender(
      <div onKeyDown={parentKeyDown}>
        <I18nProvider language="en">
          <InboxCaseWakePicker
            item={{ ...baseCase, id: 'case-2' }}
            onSet={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>
      </div>,
    );
    expect(screen.queryByTestId('inbox-case-wake-panel')).toBeNull();
  });

  it('returns focus to the reminder toggle after setting and clearing', () => {
    const onSet = vi.fn();
    const onClear = vi.fn();
    function Controlled() {
      const [entry, setEntry] = useState<CaseWakeEntry>();
      return (
        <I18nProvider language="en">
          <InboxCaseWakePicker
            item={baseCase}
            entry={entry}
            onSet={(condition) => {
              onSet(condition);
              setEntry({
                workspaceId: baseCase.workspaceId,
                caseId: baseCase.id,
                revision: baseCase.revision,
                createdAt: Date.now(),
                condition,
              });
            }}
            onClear={() => {
              onClear();
              setEntry(undefined);
            }}
          />
        </I18nProvider>
      );
    }
    render(<Controlled />);

    fireEvent.click(screen.getByTestId('inbox-case-wake-toggle'));
    const preset = screen.getByRole('button', {
      name: 'In 30 min',
    }) as HTMLButtonElement;
    preset.focus();
    expect(document.activeElement).toBe(preset);
    fireEvent.click(preset);
    expect(onSet).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('inbox-case-wake-panel')).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByTestId('inbox-case-wake-toggle'),
    );

    const clear = screen.getByTestId(
      'inbox-case-wake-clear',
    ) as HTMLButtonElement;
    clear.focus();
    expect(document.activeElement).toBe(clear);
    fireEvent.click(clear);
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(
      screen.getByTestId('inbox-case-wake-toggle'),
    );
  });

  it('renders nothing for non-awaiting cases (including backend deferred)', () => {
    for (const state of [
      'deferred',
      'pending',
      'running',
      'completed',
      'cancelled',
    ] as const) {
      const { container } = render(
        <I18nProvider language="en">
          <InboxCaseWakePicker
            item={{ ...baseCase, state }}
            onSet={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>,
      );
      expect(container.innerHTML).toBe('');
      cleanup();
    }
  });

  it('provides complete six-locale wakeMessages with distinct translations and valid zh-TW glyphs', () => {
    const en = wakeMessages(0);
    const keys = Object.keys(en).sort();
    expect(keys.length).toBeGreaterThanOrEqual(15);

    for (const index of [0, 1, 2, 3, 4, 5]) {
      const catalog = wakeMessages(index);
      expect(Object.keys(catalog).sort()).toEqual(keys);
      for (const [key, value] of Object.entries(catalog)) {
        expect(value.trim(), `${index}:${key}`).not.toBe('');
        if (index > 0) {
          expect(value, `${index}:${key}`).not.toBe(en[key]);
        }
        if (index === 2) {
          expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('keeps CSS font sizes scaled by --web-shell-font-scale with zero raw px font-size declarations', () => {
    const css = readFileSync(
      resolve(__dirname, 'InboxCaseWakePicker.module.css'),
      'utf8',
    );
    const fontSizeLines = [...css.matchAll(/font-size\s*:\s*([^;]+);/gi)].map(
      (match) => match[1]!.trim(),
    );
    expect(fontSizeLines.length).toBeGreaterThan(0);
    for (const value of fontSizeLines) {
      expect(value).toContain('--web-shell-font-scale');
    }
  });
});
