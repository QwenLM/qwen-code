/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import styles from './ChannelEventsPage.module.css';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

const {
  eventsMock,
  eventsState,
  channelsState,
  workspaceState,
  writeClipboardTextMock,
} = vi.hoisted(() => ({
  eventsMock: vi.fn(),
  eventsState: {
    current: {
      data: undefined as
        | {
            events: Array<Record<string, unknown>>;
            truncated: boolean;
          }
        | undefined,
      loading: false,
      error: undefined as Error | undefined,
      reload: vi.fn(),
    },
  },
  channelsState: {
    current: {} as Record<string, { config?: Record<string, unknown> }>,
  },
  workspaceState: {
    current: {
      workspaceCwd: '/workspace/demo',
      capabilities: {
        features: ['channel_management'] as string[],
        workspaces: undefined as
          | Array<{
              id: string;
              cwd: string;
              primary: boolean;
              trusted: boolean;
            }>
          | undefined,
      },
    },
  },
  writeClipboardTextMock: vi.fn<(text: string) => Promise<void>>(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useChannelEvents: (options?: unknown) => {
    eventsMock(options);
    return eventsState.current;
  },
  useChannels: () => ({ channels: channelsState.current }),
  useWorkspace: () => workspaceState.current,
}));
vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: (text: string) => writeClipboardTextMock(text),
  warnClipboardWriteFailure: vi.fn(),
}));

const { ChannelEventsPage, CHANNEL_EVENTS_LIMIT, eventHint, eventResult } =
  await import('./ChannelEventsPage');
const { I18nProvider, useI18n } = await import('../../i18n');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  eventsMock.mockClear();
  eventsState.current = {
    data: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(),
  };
  channelsState.current = { bot: {} };
  writeClipboardTextMock.mockReset().mockResolvedValue(undefined);
  workspaceState.current.capabilities.features = ['channel_management'];
  workspaceState.current.capabilities.workspaces = undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function renderPage() {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ChannelEventsPage onClose={vi.fn()} />
      </I18nProvider>,
    );
  });
}

function pointerClick(element: HTMLElement): void {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

async function selectResult(label: string) {
  const trigger = container.querySelector<HTMLElement>(
    'button[aria-label="Result"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => pointerClick(trigger!));
  const option = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((item) => item.textContent?.trim() === label);
  expect(option).toBeDefined();
  await act(async () => pointerClick(option!));
}

function event(overrides: Record<string, unknown>) {
  return {
    at: '2026-11-02T02:00:00.000Z',
    channel: 'bot',
    type: 'inbound',
    ...overrides,
  };
}

describe('event result classification', () => {
  it.each([
    ['failed', undefined, 'failed'],
    ['failed_ambiguous', undefined, 'failed'],
    ['repo_failed', undefined, 'failed'],
    ['cursor_aged_out', undefined, 'failed'],
    ['degraded', 'watch_budget_low', 'failed'],
    ['degraded', 'watch_budget_recovered', 'success'],
    ['degraded', 'watch_reconcile_recovered', 'success'],
    ['failed', 'watch_budget_recovered', 'failed'],
    ['future', 'watch_budget_recovered', undefined],
    ['skipped', 'github_api_error', 'failed'],
    ['skipped', 'sender_denied', 'filtered'],
    ['skipped', 'sender_pairing_required', 'filtered'],
    ['skipped', 'mention_required', 'filtered'],
    ['suppressed', undefined, 'filtered'],
    ['posting', undefined, 'pending'],
    ['running', undefined, 'pending'],
    ['reply_pending', undefined, 'pending'],
    ['accepted', undefined, 'success'],
    ['posted', undefined, 'success'],
    ['ok', undefined, 'success'],
    ['delivered', undefined, 'success'],
    ['retired', 'dead_letter', 'failed'],
    ['retired', 'preflight_rejected', 'filtered'],
    ['retired', 'ci_notice_pairing_rejected', 'filtered'],
    ['retired', 'bound_no_candidate', 'filtered'],
    ['retired', 'siblings_still_follow', 'filtered'],
    ['retired', 'already_delivered_other_role', 'filtered'],
    ['retired', 'private_only_no_target', 'filtered'],
    ['retired', undefined, undefined],
    ['cancelled', undefined, undefined],
    ['future', 'unknown', undefined],
  ] as const)('classifies %s (%s) as %s', (outcome, reason, expected) => {
    expect(eventResult(outcome, reason)).toBe(expected);
  });

  it.each([
    [
      'event already delivered privately to another role; suppressing public duplicate',
      'filtered',
    ],
    [
      'the adapter PR state watch was retired; the transition is not replayed',
      'filtered',
    ],
    ['all resolved bound fan-out slots are already settled', 'filtered'],
    [
      'all matching bound sessions authored this comment (authorExclude)',
      'filtered',
    ],
    ['no watch-eligible bound session (requireBoundWatch)', 'filtered'],
    ['no role matched the event class (operator subscription)', 'filtered'],
    [
      'binding snapshot never completed after 240 deferrals; absence never established',
      'failed',
    ],
    ['backpressure horizon reached after 240 deferrals: busy', 'failed'],
    ['delivery failed after 3 attempts: boom', 'failed'],
    ['crash loop exhausted 3 attempts', 'failed'],
    [
      'gone fallback deferred 240 times; binding snapshot never completed',
      'failed',
    ],
  ] as const)('classifies dead_letter with %s as %s', (error, expected) => {
    expect(eventResult('retired', 'dead_letter', error)).toBe(expected);
  });
});

describe('event guidance mapping', () => {
  it.each([
    ['skipped', 'sender_denied', 'sender'],
    ['skipped', 'group_sender_denied', 'groupSender'],
    ['skipped', 'document_sender_denied', 'senderPolicy'],
    ['skipped', 'todo_sender_denied', 'senderPolicy'],
    ['skipped', 'group_not_allowlisted', 'group'],
    ['skipped', 'group_disabled', 'policy'],
    ['skipped', 'dm_disabled', 'policy'],
    ['skipped', 'sender_pairing_required', 'pairing'],
    ['skipped', 'group_pairing_required', 'pairing'],
    ['skipped', 'document_sender_pairing_required', 'pairing'],
    ['skipped', 'todo_sender_pairing_required', 'pairing'],
    ['retired', 'ci_notice_pairing_rejected', 'pairingPolicy'],
    ['retired', 'preflight_rejected', 'preflight'],
    ['skipped', 'mention_required', 'mention'],
    ['skipped', 'group_mention_required', 'mention'],
    ['skipped', 'bound_watch_required', 'boundWatch'],
    ['skipped', 'no_role_matched', 'boundTargets'],
    ['retired', 'bound_no_candidate', 'boundTargets'],
    ['retired', 'private_only_no_target', 'boundTargets'],
    ['skipped', 'comment_watch_no_target', 'commentWatch'],
    ['skipped', 'comment_digest_retired', 'preflight'],
    ['skipped', 'message_route', 'route'],
    ['skipped', 'github_api_error', 'github'],
    ['failed', 'dead_letter_write_failed', 'localState'],
    ['degraded', 'bindings_cold_empty', 'bindings'],
    ['degraded', 'bindings_partial', 'bindings'],
    ['degraded', 'bindings_unreachable', 'bindings'],
    ['degraded', 'watch_budget_low', 'budget'],
    ['repo_failed', undefined, 'repoFailed'],
    ['cursor_aged_out', undefined, 'cursorAgedOut'],
    ['failed_ambiguous', undefined, 'ambiguous'],
    ['failed_ambiguous', 'sender_denied', 'ambiguous'],
    ['failed', undefined, undefined],
    ['failed', 'unknown_reason', undefined],
  ] as const)('maps %s (%s) to %s', (outcome, reason, expected) => {
    expect(eventHint(outcome, reason)).toBe(expected);
  });

  it.each([
    ['delivery failed after 3 attempts: boom', 'deadLetter'],
    ['crash loop exhausted 3 attempts', 'deadLetter'],
    [
      'binding snapshot never completed after 240 deferrals; absence never established',
      'bindings',
    ],
    [
      'gone fallback deferred 240 times; binding snapshot never completed',
      'bindings',
    ],
    [
      'all matching bound sessions authored this comment (authorExclude)',
      'commentWatch',
    ],
    ['no watch-eligible bound session (requireBoundWatch)', 'boundWatch'],
    ['no role matched the event class (operator subscription)', 'boundTargets'],
    [
      'event already delivered privately to another role; suppressing public duplicate',
      undefined,
    ],
    [
      'the adapter PR state watch was retired; the transition is not replayed',
      undefined,
    ],
    ['all resolved bound fan-out slots are already settled', undefined],
  ] as const)('maps dead_letter (%s) to %s', (error, expected) => {
    expect(eventHint('retired', 'dead_letter', error)).toBe(expected);
  });

  it('guides an unexplained dead_letter as a failure', () => {
    expect(eventHint('retired', 'dead_letter')).toBe('deadLetter');
  });
});

describe('channel event window states', () => {
  it('omits the loaded-window caption on a genuinely empty journal', async () => {
    eventsState.current.data = { events: [], truncated: false };
    await renderPage();
    const text = container.textContent ?? '';
    expect(text).toContain('No events yet');
    expect(text).not.toContain(
      'Result filters apply only to loaded events (up to 200).',
    );

    await selectResult('Failed');
    expect(container.textContent).toContain('No events yet');
    expect(container.textContent).toContain(
      'Result filters apply only to loaded events (up to 200).',
    );
    expect(container.textContent).not.toContain('Older events are not shown.');
    expect(container.textContent).not.toContain(
      'No matching results in the loaded events.',
    );
  });

  it('keeps all loaded channel choices after result filtering', async () => {
    eventsState.current.data = {
      events: [
        event({
          channel: 'failed-channel',
          type: 'poll',
          outcome: 'failed',
        }),
        event({
          channel: 'ok-channel',
          type: 'poll',
          outcome: 'ok',
        }),
      ],
      truncated: false,
    };
    await renderPage();
    await selectResult('Failed');
    expect(container.querySelectorAll('li')).toHaveLength(1);

    const trigger = container.querySelector<HTMLElement>(
      'button[aria-label="Channel"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => pointerClick(trigger!));
    const optionLabels = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).map((item) => item.textContent?.trim());
    expect(optionLabels).toContain('failed-channel');
    expect(optionLabels).toContain('ok-channel');
  });

  it('shows the loaded-window caption for a result filter over non-truncated data', async () => {
    eventsState.current.data = {
      events: [event({ outcome: 'ok', type: 'poll' })],
      truncated: false,
    };
    await renderPage();
    expect(container.textContent).not.toContain(
      'Result filters apply only to loaded events (up to 200).',
    );

    await selectResult('Failed');
    const text = container.textContent ?? '';
    expect(text).toContain(
      'Result filters apply only to loaded events (up to 200).',
    );
    expect(text).not.toContain('Older events are not shown.');
  });

  it('caps actor width only when the row has a target', async () => {
    eventsState.current.data = {
      events: [
        event({
          outcome: 'skipped',
          reason: 'sender_denied',
          actor: 'with-target',
          repository: 'owner/repo',
          at: '2026-11-02T02:00:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'sender_denied',
          actor: 'without-target',
          at: '2026-11-02T02:01:00.000Z',
        }),
      ],
      truncated: false,
    };
    await renderPage();
    const actors = Array.from(container.querySelectorAll('li span')).filter(
      (span) => span.classList.contains(styles.actor),
    );
    const withTarget = actors.find(
      (span) => span.textContent === '@with-target',
    );
    const withoutTarget = actors.find(
      (span) => span.textContent === '@without-target',
    );
    expect(withTarget).toBeDefined();
    expect(withoutTarget).toBeDefined();
    expect(withTarget?.classList.contains(styles.actorWithTarget)).toBe(true);
    expect(withoutTarget?.classList.contains(styles.actorWithTarget)).toBe(
      false,
    );
  });

  it('labels a non-degraded outcome with a recovery reason as failed', async () => {
    eventsState.current.data = {
      events: [
        event({
          type: 'poll',
          outcome: 'failed',
          reason: 'watch_budget_recovered',
        }),
      ],
      truncated: false,
    };
    await renderPage();
    const row = container.querySelector('li');
    expect(row?.textContent).toContain('Failed');
    expect(row?.textContent).not.toContain('Recovered');
  });

  it('stamps each outcome chip with its result bucket', async () => {
    eventsState.current.data = {
      events: [
        event({ outcome: 'failed', at: '2026-11-02T02:00:00.000Z' }),
        event({ outcome: 'failed_ambiguous', at: '2026-11-02T02:01:00.000Z' }),
        event({ outcome: 'repo_failed', at: '2026-11-02T02:02:00.000Z' }),
        event({ outcome: 'cursor_aged_out', at: '2026-11-02T02:03:00.000Z' }),
        event({
          type: 'poll',
          outcome: 'degraded',
          reason: 'watch_budget_low',
          at: '2026-11-02T02:04:00.000Z',
        }),
        event({
          type: 'poll',
          outcome: 'degraded',
          reason: 'watch_budget_recovered',
          at: '2026-11-02T02:05:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'github_api_error',
          at: '2026-11-02T02:06:00.000Z',
        }),
        event({
          type: 'task',
          outcome: 'retired',
          reason: 'dead_letter',
          error: 'delivery failed after 3 attempts: boom',
          at: '2026-11-02T02:07:00.000Z',
        }),
        event({
          type: 'task',
          outcome: 'retired',
          reason: 'dead_letter',
          error:
            'all matching bound sessions authored this comment (authorExclude)',
          at: '2026-11-02T02:08:00.000Z',
        }),
      ],
      truncated: false,
    };
    await renderPage();
    const failedChips = Array.from(
      container.querySelectorAll('[data-outcome][data-result="failed"]'),
    );
    expect(failedChips).toHaveLength(7);
    expect(
      new Set(failedChips.map((chip) => chip.getAttribute('data-outcome'))),
    ).toEqual(
      new Set([
        'failed',
        'failed_ambiguous',
        'repo_failed',
        'cursor_aged_out',
        'degraded',
        'skipped',
        'retired',
      ]),
    );
    expect(
      container.querySelector(
        '[data-outcome="degraded"][data-result="success"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-outcome="retired"][data-result="filtered"]',
      ),
    ).not.toBeNull();
  });

  it('uses the dead-letter cause when filtering and advising', async () => {
    eventsState.current.data = {
      events: [
        event({
          type: 'task',
          outcome: 'retired',
          reason: 'dead_letter',
          error:
            'event already delivered privately to another role; suppressing public duplicate',
          at: '2026-11-02T02:00:00.000Z',
        }),
        event({
          type: 'task',
          outcome: 'retired',
          reason: 'dead_letter',
          error: 'delivery failed after 3 attempts: boom',
          at: '2026-11-02T02:01:00.000Z',
        }),
      ],
      truncated: false,
    };
    await renderPage();
    await selectResult('Failed');
    const failedRows = container.querySelectorAll('li');
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]?.textContent).toContain(
      'delivery failed after 3 attempts',
    );
    expect(failedRows[0]?.textContent).toContain('dead-letter log');
    const failedCause = Array.from(
      failedRows[0]?.querySelectorAll('span') ?? [],
    ).find((span) =>
      span.textContent?.includes('delivery failed after 3 attempts'),
    );
    expect(failedCause?.classList.contains(styles.error)).toBe(true);
    expect(failedCause?.classList.contains(styles.errorMuted)).toBe(false);

    await selectResult('Filtered');
    const filteredRows = container.querySelectorAll('li');
    expect(filteredRows).toHaveLength(1);
    expect(filteredRows[0]?.textContent).toContain(
      'suppressing public duplicate',
    );
    expect(filteredRows[0]?.textContent).not.toContain('dead-letter log');
    const filteredCause = Array.from(
      filteredRows[0]?.querySelectorAll('span') ?? [],
    ).find((span) =>
      span.textContent?.includes('suppressing public duplicate'),
    );
    expect(filteredCause?.classList.contains(styles.errorMuted)).toBe(true);
    expect(filteredCause?.classList.contains(styles.error)).toBe(false);
  });

  it('filters results locally without changing the query or reloading', async () => {
    eventsState.current.data = {
      events: [
        event({ type: 'poll', outcome: 'ok', at: '2026-11-02T02:00:00.000Z' }),
        event({
          type: 'poll',
          outcome: 'failed',
          at: '2026-11-02T02:01:00.000Z',
        }),
      ],
      truncated: false,
    };
    await renderPage();
    const queryBefore = eventsMock.mock.calls.at(-1)?.[0];
    expect(container.querySelectorAll('li')).toHaveLength(2);
    await selectResult('Failed');
    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('Failed');
    expect(eventsMock.mock.calls.at(-1)?.[0]).toEqual(queryBefore);
    expect(eventsMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('result');
    expect(eventsState.current.reload).not.toHaveBeenCalled();
  });

  it('uses one loaded-window limit for the request and caption', async () => {
    // Mirrors the daemon route's CHANNEL_EVENT_MAX_READ clamp.
    expect(CHANNEL_EVENTS_LIMIT).toBeLessThanOrEqual(500);
    eventsState.current.data = { events: [], truncated: true };
    await renderPage();
    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: CHANNEL_EVENTS_LIMIT }),
    );
    expect(container.textContent).toContain(
      `Result filters apply only to loaded events (up to ${CHANNEL_EVENTS_LIMIT}).`,
    );

    function LimitProbe() {
      const { t } = useI18n();
      return <p>{t('channelEvents.window', { limit: 321 })}</p>;
    }
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <LimitProbe />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toContain(
      'Result filters apply only to loaded events (up to 321).',
    );
  });

  it('distinguishes a truncated empty window from an empty journal', async () => {
    eventsState.current.data = { events: [], truncated: true };
    await renderPage();
    const text = container.textContent ?? '';
    expect(text).toContain('No events in this loaded window.');
    expect(text).toContain(
      'Result filters apply only to loaded events (up to 200).',
    );
    expect(text).toContain('Older events are not shown.');
    expect(text).not.toContain('No events yet');
    const status = container.querySelector('p[role="status"]');
    expect(status?.textContent).toBe('No events in this loaded window.');
    expect(status?.classList.contains(styles.truncated)).toBe(true);

    await selectResult('Failed');
    expect(container.textContent).toContain('No events in this loaded window.');
    expect(container.textContent).not.toContain(
      'No matching results in the loaded events.',
    );

    eventsState.current.error = new Error('offline');
    await renderPage();
    expect(container.textContent).toContain('No events in this loaded window.');
    expect(container.textContent).toContain(
      'Result filters apply only to loaded events (up to 200).',
    );
    expect(container.textContent).toContain('Older events are not shown.');
    expect(container.textContent).not.toContain(
      'No matching results in the loaded events.',
    );
  });

  it('keeps one status while a truncated empty window refreshes', async () => {
    eventsState.current.data = { events: [], truncated: true };
    eventsState.current.loading = true;
    await renderPage();
    const statuses = Array.from(
      container.querySelectorAll('[role="status"]'),
    ).filter((status) => status.getAttribute('data-slot') !== 'spinner');
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.textContent).toBe('No events in this loaded window.');
    expect(
      container.querySelector('[aria-label="Loading events…"]'),
    ).toBeNull();
    expect(container.textContent).toContain(
      'Result filters apply only to loaded events (up to 200).',
    );
  });

  it('keeps the no-match state visible while a refresh is loading', async () => {
    eventsState.current.data = {
      events: [event({ outcome: 'ok', type: 'poll' })],
      truncated: false,
    };
    await renderPage();
    const trigger = container.querySelector<HTMLElement>(
      'button[aria-label="Result"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => pointerClick(trigger!));
    const option = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Failed');
    expect(option).toBeDefined();
    await act(async () => pointerClick(option!));
    expect(container.textContent).toContain(
      'No matching results in the loaded events.',
    );
    const noMatchStatus = container.querySelector('p[role="status"]');
    expect(noMatchStatus?.textContent).toBe(
      'No matching results in the loaded events.',
    );
    expect(noMatchStatus?.classList.contains(styles.truncated)).toBe(true);

    eventsState.current.loading = true;
    await renderPage();
    expect(container.textContent).toContain(
      'No matching results in the loaded events.',
    );
    expect(container.textContent).not.toContain('No events yet');

    eventsState.current.loading = false;
    eventsState.current.error = new Error('offline');
    await renderPage();
    expect(container.textContent).toContain(
      'No matching results in the loaded events.',
    );
    expect(container.textContent).toContain(
      'Result filters apply only to loaded events (up to 200).',
    );
  });

  it('clears sender copy feedback when the result filter changes', async () => {
    eventsState.current.data = {
      events: [
        event({
          type: 'inbound',
          outcome: 'skipped',
          reason: 'sender_denied',
          actor: 'guest',
          at: '2026-11-02T02:00:00.000Z',
        }),
        event({
          type: 'task',
          outcome: 'reply_pending',
          sessionId: 'session-1',
          at: '2026-11-02T02:01:00.000Z',
        }),
      ],
      truncated: false,
    };
    await renderPage();
    await selectResult('Filtered');
    const copyButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy sender ID"]',
    );
    expect(copyButton).not.toBeNull();
    await act(async () => {
      copyButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(writeClipboardTextMock).toHaveBeenCalledWith('guest');
    expect(
      container.querySelector('button[data-copy-state="copied"]'),
    ).not.toBeNull();

    await selectResult('Pending');
    await selectResult('Filtered');
    expect(
      container.querySelector('button[data-copy-state="copied"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Copy sender ID"]'),
    ).not.toBeNull();
  });

  it('renders guidance for real channel rejection reasons', async () => {
    eventsState.current.data = {
      events: [
        event({
          outcome: 'skipped',
          reason: 'group_mention_required',
          at: '2026-11-02T02:00:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'group_pairing_required',
          at: '2026-11-02T02:01:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'document_sender_denied',
          at: '2026-11-02T02:02:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'message_route',
          at: '2026-11-02T02:03:00.000Z',
        }),
        event({
          outcome: 'failed',
          reason: 'github_api_error',
          at: '2026-11-02T02:04:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'sender_denied',
          at: '2026-11-02T02:05:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'group_sender_denied',
          at: '2026-11-02T02:06:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'todo_sender_denied',
          at: '2026-11-02T02:07:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'group_disabled',
          at: '2026-11-02T02:08:00.000Z',
        }),
        event({
          outcome: 'degraded',
          reason: 'bindings_unreachable',
          at: '2026-11-02T02:09:00.000Z',
        }),
        event({
          outcome: 'failed',
          reason: 'dead_letter_write_failed',
          at: '2026-11-02T02:10:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'bound_watch_required',
          at: '2026-11-02T02:11:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'comment_watch_no_target',
          at: '2026-11-02T02:12:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'no_role_matched',
          at: '2026-11-02T02:13:00.000Z',
        }),
        event({
          outcome: 'retired',
          reason: 'bound_no_candidate',
          at: '2026-11-02T02:14:00.000Z',
        }),
        event({
          outcome: 'retired',
          reason: 'ci_notice_pairing_rejected',
          at: '2026-11-02T02:15:00.000Z',
        }),
        event({
          outcome: 'retired',
          reason: 'preflight_rejected',
          at: '2026-11-02T02:16:00.000Z',
        }),
        event({
          outcome: 'retired',
          reason: 'dead_letter',
          error: 'delivery failed after 3 attempts: boom',
          at: '2026-11-02T02:17:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'group_not_allowlisted',
          at: '2026-11-02T02:18:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'dm_disabled',
          at: '2026-11-02T02:19:00.000Z',
        }),
        event({
          outcome: 'retired',
          reason: 'private_only_no_target',
          at: '2026-11-02T02:20:00.000Z',
        }),
        event({
          outcome: 'skipped',
          reason: 'comment_digest_retired',
          at: '2026-11-02T02:21:00.000Z',
        }),
      ],
      truncated: false,
    };
    await renderPage();
    const rows = Array.from(container.querySelectorAll('li'));
    const expected = [
      ['group_mention_required', 'Mention the bot to trigger a reply.'],
      [
        'group_pairing_required',
        'Review the pairing request in channel settings.',
      ],
      [
        'document_sender_denied',
        'Check the channel’s sender policy and allowlist.',
      ],
      [
        'todo_sender_denied',
        'Check the channel’s sender policy and allowlist.',
      ],
      ['message_route', 'Check the channel’s configured message routes.'],
      [
        'github_api_error',
        'Check GitHub API limits, repository permissions, and the channel’s local state files.',
      ],
      [
        'sender_denied',
        'Compare the sender ID with the channel’s sender allowlist.',
      ],
      [
        'group_sender_denied',
        'Compare the sender ID with the group or repository member allowlist.',
      ],
      [
        'group_disabled',
        'Check the channel’s group and direct-message policies.',
      ],
      [
        'group_not_allowlisted',
        'Check whether the group is on the channel’s allowlist.',
      ],
      ['dm_disabled', 'Check the channel’s group and direct-message policies.'],
      [
        'bindings_unreachable',
        'Check the daemon’s PR bindings, session access, and worker credentials.',
      ],
      [
        'dead_letter_write_failed',
        'Check the daemon’s disk space and the channel’s local state files.',
      ],
      [
        'bound_watch_required',
        'Make sure the bound review/verify session holds an active watch on this PR.',
      ],
      [
        'comment_watch_no_target',
        'If a bound session authored this comment, this skip is expected; otherwise check the PR’s bound sessions and PR comment watch settings.',
      ],
      [
        'no_role_matched',
        'Check the PR’s bound sessions, roles, action templates, active watches, and author exclusions.',
      ],
      [
        'bound_no_candidate',
        'Check the PR’s bound sessions, roles, action templates, active watches, and author exclusions.',
      ],
      [
        'private_only_no_target',
        'Check the PR’s bound sessions, roles, action templates, active watches, and author exclusions.',
      ],
      [
        'comment_digest_retired',
        'Check the channel’s sender allowlist, group policy, and message routes.',
      ],
      [
        'ci_notice_pairing_rejected',
        'Check the channel’s group pairing policy; approve the group in channel settings or mention the bot to start pairing.',
      ],
      [
        'preflight_rejected',
        'Check the channel’s sender allowlist, group policy, and message routes.',
      ],
      [
        'dead_letter',
        'Check the bound session, recent delivery errors, and the channel’s dead-letter log.',
      ],
    ] as const;
    for (const [reason, hint] of expected) {
      const row = rows.find(
        (item) => item.querySelector('code')?.textContent?.trim() === reason,
      );
      expect(row?.textContent).toContain(hint);
    }
  });

  it('renders guidance for repository poll and cursor failures', async () => {
    eventsState.current.data = {
      events: [
        event({
          type: 'poll',
          outcome: 'repo_failed',
          error: 'upstream 503',
          at: '2026-11-02T02:00:00.000Z',
        }),
        event({
          type: 'poll',
          outcome: 'cursor_aged_out',
          at: '2026-11-02T02:01:00.000Z',
        }),
      ],
      truncated: false,
    };
    await renderPage();
    const rows = Array.from(container.querySelectorAll('li'));
    expect(rows).toHaveLength(2);
    expect(
      rows.some((row) =>
        row.textContent?.includes(
          'Check the repository’s access, configuration, and error details.',
        ),
      ),
    ).toBe(true);
    expect(
      rows.some((row) =>
        row.textContent?.includes(
          'Poll this repository more frequently or reduce its backlog so events are drained before the cursor ages out.',
        ),
      ),
    ).toBe(true);
  });
});
