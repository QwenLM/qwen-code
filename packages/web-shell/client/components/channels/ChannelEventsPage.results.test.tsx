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

const { eventsState, channelsState, workspaceState, writeClipboardTextMock } =
  vi.hoisted(() => ({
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
  useChannelEvents: () => eventsState.current,
  useChannels: () => ({ channels: channelsState.current }),
  useWorkspace: () => workspaceState.current,
}));
vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: (text: string) => writeClipboardTextMock(text),
  warnClipboardWriteFailure: vi.fn(),
}));

const { ChannelEventsPage, eventHint, eventResult } = await import(
  './ChannelEventsPage'
);
const { I18nProvider } = await import('../../i18n');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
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
    ['retired', undefined, undefined],
    ['retired', 'private_only_no_target', undefined],
    ['cancelled', undefined, undefined],
    ['future', 'unknown', undefined],
  ] as const)('classifies %s (%s) as %s', (outcome, reason, expected) => {
    expect(eventResult(outcome, reason)).toBe(expected);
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
    ['skipped', 'mention_required', 'mention'],
    ['skipped', 'group_mention_required', 'mention'],
    ['skipped', 'message_route', 'route'],
    ['skipped', 'github_api_error', 'github'],
    ['failed', 'dead_letter_write_failed', 'github'],
    ['degraded', 'bindings_cold_empty', 'bindings'],
    ['degraded', 'bindings_partial', 'bindings'],
    ['degraded', 'bindings_unreachable', 'bindings'],
    ['degraded', 'watch_budget_low', 'budget'],
    ['failed_ambiguous', undefined, 'ambiguous'],
    ['failed_ambiguous', 'sender_denied', 'ambiguous'],
    ['failed', undefined, undefined],
    ['failed', 'unknown_reason', undefined],
  ] as const)('maps %s (%s) to %s', (outcome, reason, expected) => {
    expect(eventHint(outcome, reason)).toBe(expected);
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

    eventsState.current.error = new Error('offline');
    await renderPage();
    expect(container.textContent).toContain('No events in this loaded window.');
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
        'bindings_unreachable',
        'Check the daemon’s PR bindings, session access, and worker credentials.',
      ],
      [
        'dead_letter_write_failed',
        'Check GitHub API limits, repository permissions, and the channel’s local state files.',
      ],
    ] as const;
    for (const [reason, hint] of expected) {
      const row = rows.find(
        (item) => item.querySelector('code')?.textContent?.trim() === reason,
      );
      expect(row?.textContent).toContain(hint);
    }
  });
});
