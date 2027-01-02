// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonInboxAnalysis } from '@qwen-code/sdk/daemon';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { askMessages } from './inbox-ask-messages';
import {
  makeAnalysis,
  makeClient,
  makeInitial,
  renderDrawer,
  T0,
  TARGET_WITH_SELECTION,
} from './InboxAskDrawer.test-helpers';

vi.mock('./event-inbox-messages', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./event-inbox-messages')>();
  const { askMessages: loadAskMessages } = await import('./inbox-ask-messages');
  return {
    ...original,
    EVENT_INBOX_MESSAGES_EN: {
      ...original.EVENT_INBOX_MESSAGES_EN,
      ...loadAskMessages(0),
    },
    EVENT_INBOX_MESSAGES_ZH: {
      ...original.EVENT_INBOX_MESSAGES_ZH,
      ...loadAskMessages(1),
    },
    EVENT_INBOX_MESSAGES_ZH_TW: {
      ...original.EVENT_INBOX_MESSAGES_ZH_TW,
      ...loadAskMessages(2),
    },
    EVENT_INBOX_MESSAGES_RU: {
      ...original.EVENT_INBOX_MESSAGES_RU,
      ...loadAskMessages(3),
    },
    EVENT_INBOX_MESSAGES_AR: {
      ...original.EVENT_INBOX_MESSAGES_AR,
      ...loadAskMessages(4),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('InboxAskDrawer handoff and lifecycle', () => {
  it('clears a result when the selected model changes so handoff cannot attribute it to another model', async () => {
    const client = makeClient({
      analyzeInbox: vi
        .fn()
        .mockResolvedValue(makeAnalysis({ answer: 'Model B answer' })),
    });
    renderDrawer({
      client: client as unknown as DaemonClient,
      onOpenManual: vi.fn(),
    });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Archive recommendation?' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(screen.getByText('Model B answer')).toBeTruthy(),
    );
    expect(screen.getByTestId('inbox-ask-open-manual')).toBeTruthy();

    fireEvent.change(screen.getByTestId('inbox-ask-model'), {
      target: { value: 'model-a' },
    });
    expect(screen.queryByText('Model B answer')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-answer')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-open-manual')).toBeNull();
    expect(client.executeInboxActions).not.toHaveBeenCalled();
    expect(client.analyzeInbox).toHaveBeenCalledTimes(1);
  });

  it('renders inert static events without trusted workspaces and paginates large groups/actions', async () => {
    const manyEvents = Array.from({ length: 12 }, (_, i) => ({
      id: `evt-${i}`,
      version: 'v1',
      kind: 'pr_attention',
      workspaceId: 'ws-alpha',
      sessionId: `sess-${i}`,
      summary: `Event summary ${i}`,
      occurredAt: T0 + i * 1000,
    }));
    const manyActions = Array.from({ length: 10 }, (_, i) => ({
      actionId: `act-${i}`,
      kind: 'archive_session' as const,
      risk: 'low' as const,
      title: `Action ${i}`,
      reason: `Reason ${i}`,
      eventId: `evt-${i}`,
      eventVersion: 'v1',
      executable: true,
    }));
    const client = makeClient({
      analyzeInbox: vi.fn().mockResolvedValue({
        answer: 'Large response',
        events: manyEvents,
        groups: [
          {
            title: 'Many items',
            reason: 'Grouped',
            disposition: 'watch',
            eventIds: manyEvents.map((e) => e.id),
          },
        ],
        actions: manyActions,
      }),
    });

    renderDrawer({ client: client as unknown as DaemonClient });
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Show everything' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-answer')).toBeTruthy(),
    );

    const firstEvent = screen.getByTestId('inbox-ask-event-evt-0');
    expect(firstEvent.tagName).toBe('DIV');
    expect(screen.queryByTestId('inbox-ask-event-evt-11')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-action-act-9')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-action-inspect-act-0')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-open-manual')).toBeNull();

    const showMoreButtons = screen.getAllByRole('button', {
      name: /Show 2 more/,
    });
    expect(showMoreButtons).toHaveLength(2);
    for (const button of showMoreButtons) {
      fireEvent.click(button);
    }
    expect(screen.getByTestId('inbox-ask-event-evt-11')).toBeTruthy();
    expect(screen.getByTestId('inbox-ask-action-act-9')).toBeTruthy();
  });

  it('clears a stale answer when the selection target changes while keeping it across visible count updates', async () => {
    const client = makeClient({
      analyzeInbox: vi
        .fn()
        .mockResolvedValue(makeAnalysis({ answer: 'Answer for case-7' })),
    });
    const { rerenderDrawer } = renderDrawer({
      client: client as unknown as DaemonClient,
      scopeDefault: 'selected',
      target: TARGET_WITH_SELECTION,
    });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'What is waiting?' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(screen.getByText('Answer for case-7')).toBeTruthy(),
    );

    rerenderDrawer({
      target: { ...TARGET_WITH_SELECTION, visibleCount: 9 },
    });
    expect(screen.getByText('Answer for case-7')).toBeTruthy();

    rerenderDrawer({ open: false });
    rerenderDrawer({
      open: true,
      target: {
        ...TARGET_WITH_SELECTION,
        selected: { ...TARGET_WITH_SELECTION.selected, id: 'case-8' },
      },
    });
    await waitFor(() =>
      expect(screen.queryByText('Answer for case-7')).toBeNull(),
    );
    expect(screen.queryByText('What is waiting?')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-answer')).toBeNull();
  });

  it('preserves a draft typed while the submitted question is in flight', async () => {
    let resolveReply: ((value: DaemonInboxAnalysis) => void) | undefined;
    const client = makeClient({
      analyzeInbox: vi.fn(
        () =>
          new Promise<DaemonInboxAnalysis>((resolve) => {
            resolveReply = resolve;
          }),
      ),
    });
    renderDrawer({ client: client as unknown as DaemonClient });

    const input = screen.getByTestId('inbox-ask-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'First question' } });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    expect(screen.getByTestId('inbox-ask-loading')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'Second question draft' } });
    await act(async () => {
      resolveReply?.(makeAnalysis({ answer: 'First answer' }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText('First answer')).toBeTruthy());
    expect(input.value).toBe('Second question draft');
  });

  it('syncs completed turns into manual history with append or reset', async () => {
    const append = vi.fn();
    const replace = vi.fn();
    const client = makeClient({
      analyzeInbox: vi
        .fn()
        .mockResolvedValueOnce(makeAnalysis({ answer: 'First answer' }))
        .mockResolvedValueOnce(
          makeAnalysis({ answer: 'Fresh answer', reset: true }),
        ),
    });
    renderDrawer({
      client: client as unknown as DaemonClient,
      initial: { ...makeInitial(), append, replace },
    });

    const input = screen.getByTestId('inbox-ask-input');
    fireEvent.change(input, { target: { value: 'First question' } });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() => expect(screen.getByText('First answer')).toBeTruthy());
    expect(append).toHaveBeenCalledWith([
      { role: 'user', text: 'First question' },
      { role: 'assistant', text: 'First answer' },
    ]);
    expect(replace).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'Fresh question' } });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() => expect(screen.getByText('Fresh answer')).toBeTruthy());
    expect(replace).toHaveBeenCalledWith([
      { role: 'user', text: 'Fresh question' },
      { role: 'assistant', text: 'Fresh answer' },
    ]);
  });

  it('shows an error alert on failed submit, keeps the question for retry, and clears stale errors on reopen', async () => {
    const client = makeClient({
      analyzeInbox: vi.fn().mockRejectedValue(new Error('network down')),
    });
    const { rerenderDrawer } = renderDrawer({
      client: client as unknown as DaemonClient,
    });

    const input = screen.getByTestId('inbox-ask-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Retry me' } });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(input.value).toBe('Retry me');

    rerenderDrawer({ open: false });
    rerenderDrawer({ open: true });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('portals into WebShellPortalRootContext, supports narrow/RTL/StrictMode, and passes five-locale parity checks', () => {
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    try {
      renderDrawer(
        { narrow: true },
        { language: 'ar', portalRoot, strict: true },
      );
      const drawer = portalRoot.querySelector(
        '[data-testid="inbox-ask-drawer"]',
      );
      expect(drawer).not.toBeNull();
      expect(drawer?.getAttribute('data-narrow')).toBe('true');
      expect(drawer?.getAttribute('data-vaul-drawer-direction')).toBe('left');
    } finally {
      portalRoot.remove();
    }

    const en = askMessages(0);
    const keys = Object.keys(en).sort();
    expect(keys.length).toBeGreaterThan(15);
    for (const index of [1, 2, 3, 4, 5] as const) {
      const locale = askMessages(index);
      expect(Object.keys(locale).sort()).toEqual(keys);
      for (const key of keys) {
        const value = locale[key]!;
        expect(value.trim(), `${index}:${key}`).not.toBe('');
        expect(value, `${index}:${key}`).not.toBe(en[key]);
        if (index === 2) {
          expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
