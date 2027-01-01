// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInboxCase,
  DaemonInboxCaseDetail,
} from '@qwen-code/sdk/daemon';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxCaseProgress } from './InboxCaseProgress';
import { progressMessages } from './inbox-progress-messages';

vi.mock('./event-inbox-messages.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./event-inbox-messages')>();
  const { progressMessages } = await import('./inbox-progress-messages');
  return {
    ...original,
    EVENT_INBOX_MESSAGES_EN: {
      ...original.EVENT_INBOX_MESSAGES_EN,
      ...progressMessages(0),
    },
  };
});

afterEach(cleanup);
const decision: NonNullable<DaemonInboxCase['decision']> = {
  id: 'plan-1',
  caseRevision: 3,
  settingsRevision: 1,
  action: 'resume_session',
  targetSessionId: 'worker',
  reason: 'Investigate',
  expectedOutcome: 'Fix',
};
const item: DaemonInboxCase = {
  id: 'one',
  workspaceId: 'alpha',
  correlationKey: 'pr:42',
  title: 'PR',
  summary: '',
  eventRefs: [{ id: 'event', version: 'v1' }],
  policyIds: [],
  revision: 3,
  attempts: 0,
  state: 'awaiting_user',
  sessionId: 'source',
  createdAt: 1000,
  updatedAt: 3000,
  decision,
};
const receipt: DaemonInboxCaseDetail['history'][number] = {
  at: 6000,
  state: 'running',
  reason: 'receipt',
  decisionId: decision.id,
};
function view(
  changes: Partial<DaemonInboxCase>,
  history?: DaemonInboxCaseDetail['history'],
) {
  return (
    <I18nProvider language="en">
      <InboxCaseProgress item={{ ...item, ...changes }} history={history} />
    </I18nProvider>
  );
}

describe('InboxCaseProgress', () => {
  it('distinguishes a current proposal from a retained decision and never assigns its source or target', () => {
    const { container, rerender } = render(view({}));
    expect(screen.getByText('Proposal awaiting decision')).toBeTruthy();
    expect(container.textContent).not.toMatch(/worker|source/);
    expect(container.querySelector('details')).toBeNull();
    expect(container.querySelector('time')?.dateTime).toBe(
      new Date(item.updatedAt).toISOString(),
    );
    rerender(view({ revision: 4 }));
    expect(screen.getByText('Needs decision')).toBeTruthy();
    rerender(view({ state: 'dispatching', sessionId: 'worker', attempts: 1 }));
    expect(screen.getByText('Dispatching')).toBeTruthy();
    expect(container.textContent).not.toContain('worker');
  });

  it.each(['running', 'verifying'] as const)(
    'shows the accepted session at %s but not completion',
    (state) => {
      const { container, rerender } = render(
        view({ state, sessionId: 'worker' }),
      );
      expect(
        screen.getByText(state === 'running' ? 'Running' : 'Verifying'),
      ).toBeTruthy();
      expect(screen.getByText('worker')).toBeTruthy();
      expect(container.textContent).not.toContain('Completed');
      rerender(view({ state }));
      expect(container.textContent).not.toContain('source');
      rerender(
        view({
          state,
          sessionId: 'worker',
          decision: { ...decision, action: 'archive_session' },
        }),
      );
      expect(container.textContent).not.toContain('worker');
    },
  );

  it('keeps uncertain delivery visible through evidence updates without replay or stale warnings', () => {
    const history: DaemonInboxCaseDetail['history'] = [
      { ...receipt, state: 'awaiting_user', reason: 'receipt_unknown' },
      {
        ...receipt,
        state: 'awaiting_user',
        reason: 'review_required',
        at: 7000,
      },
    ];
    const { container, rerender } = render(
      view({ revision: 7, sessionId: 'worker' }, history),
    );
    expect(container.querySelector('strong')?.textContent).toMatch(
      /Delivery uncertain/,
    );
    expect(container.textContent).not.toMatch(/worker|Proposal/);
    fireEvent.click(screen.getByText('History'));
    expect(container.querySelector('button,a,input')).toBeNull();
    rerender(
      view({ revision: 8 }, [
        ...history,
        {
          ...receipt,
          state: 'awaiting_user',
          reason: 'not_delivered',
          at: 8000,
        },
      ]),
    );
    expect(container.querySelector('strong')?.textContent).toBe(
      'Needs decision',
    );
    expect(screen.getByText('Not delivered')).toBeTruthy();
    const failed = {
      ...receipt,
      state: 'awaiting_user' as const,
      reason: 'dispatch_failed',
      at: 9000,
    };
    rerender(
      view({ revision: 9 }, [
        { ...receipt, state: 'awaiting_user', reason: 'receipt_unknown' },
        failed,
      ]),
    );
    expect(container.querySelector('strong')?.textContent).toBe(
      'Needs decision',
    );
    expect(screen.getByText('Dispatch failed')).toBeTruthy();
  });

  it.each(['intent', 'receipt_unknown'])(
    'keeps cancellation distinct from unresolved %s until a late receipt',
    (reason) => {
      const history: DaemonInboxCaseDetail['history'] = [
        {
          ...receipt,
          state: reason === 'intent' ? 'dispatching' : 'awaiting_user',
          reason,
        },
        { ...receipt, state: 'cancelled', reason: 'cancel', at: 7000 },
      ];
      const cancelled = { ...item, state: 'cancelled' as const, revision: 7 };
      const { container, rerender } = render(view(cancelled, history));
      expect(container.querySelector('strong')?.textContent).toMatch(
        /Cancelled.*Delivery uncertain/,
      );
      rerender(
        view({ ...cancelled, revision: 8 }, [
          ...history,
          { ...receipt, state: 'cancelled', reason: 'late_receipt', at: 8000 },
        ]),
      );
      expect(container.querySelector('strong')?.textContent).toBe('Cancelled');
    },
  );

  it('clears prior intent uncertainty at a redirect boundary without a current decision', () => {
    const history: DaemonInboxCaseDetail['history'] = [
      {
        at: 5000,
        state: 'dispatching',
        reason: 'intent',
      },
      { at: 7000, state: 'pending', reason: 'redirect' },
    ];
    const cancelled = { ...item, state: 'cancelled' as const, revision: 7 };
    const { container, rerender } = render(
      view({ ...cancelled, decision: undefined }, history),
    );
    expect(container.querySelector('strong')?.textContent).toBe('Cancelled');
    expect(container.textContent).not.toContain('Delivery uncertain');
    rerender(view({ state: 'awaiting_user', decision: undefined }, history));
    expect(container.querySelector('strong')?.textContent).toBe(
      'Needs decision',
    );
    expect(container.textContent).not.toContain('Delivery uncertain');
  });

  it('keeps unresolved receipt_unknown uncertainty across non-retry boundaries', () => {
    const history: DaemonInboxCaseDetail['history'] = [
      { at: 5000, state: 'awaiting_user', reason: 'receipt_unknown' },
      { at: 6000, state: 'awaiting_user', reason: 'redirect' },
    ];
    const { container, rerender } = render(
      view({ state: 'awaiting_user', decision: undefined }, history),
    );
    const summary = () => container.querySelector('strong')?.textContent;
    expect(summary()).toMatch(/Delivery uncertain/);
    rerender(
      view(
        { ...item, state: 'cancelled', decision: undefined, revision: 7 },
        history,
      ),
    );
    expect(summary()).toMatch(/Cancelled.*Delivery uncertain/);
    rerender(
      view({ state: 'awaiting_user', decision: undefined }, [
        ...history,
        { at: 7000, state: 'awaiting_user', reason: 'retry' },
      ]),
    );
    expect(summary()).toBe('Needs decision');
  });

  it('clears uncertain delivery when the same decision records dispatch_failed', () => {
    const awaitingHistory: DaemonInboxCaseDetail['history'] = [
      {
        ...receipt,
        state: 'awaiting_user',
        reason: 'receipt_unknown',
        decisionId: decision.id,
      },
      {
        ...receipt,
        state: 'awaiting_user',
        reason: 'dispatch_failed',
        decisionId: decision.id,
        at: 7000,
      },
    ];
    const { container, rerender } = render(
      view({ revision: 7 }, awaitingHistory),
    );
    const summary = () => container.querySelector('strong')?.textContent;
    expect(summary()).toBe('Needs decision');
    expect(summary()).not.toMatch(/Delivery uncertain/);
    fireEvent.click(screen.getByText('History'));
    expect(container.querySelectorAll('details li')).toHaveLength(2);
    expect(container.textContent).toContain('Dispatch failed');

    const cancelled = { ...item, state: 'cancelled' as const, revision: 7 };
    rerender(
      view(cancelled, [
        { ...receipt, state: 'dispatching', reason: 'intent' },
        { ...receipt, state: 'cancelled', reason: 'cancel', at: 7000 },
        { ...receipt, state: 'cancelled', reason: 'dispatch_failed', at: 8000 },
      ]),
    );
    expect(summary()).toBe('Cancelled');
    expect(summary()).not.toMatch(/Delivery uncertain/);
    expect(container.querySelectorAll('details li')).toHaveLength(3);
    expect(container.textContent).toContain('intent');
    expect(container.textContent).toContain('cancel');
    expect(container.textContent).toContain('Dispatch failed');
  });

  it('ties past acceptance to the same decision and resets the disclosure on case change', () => {
    const completed: DaemonInboxCase = {
      ...item,
      state: 'completed',
      sessionId: 'worker',
      revision: 8,
      updatedAt: 8000,
    };
    const history: DaemonInboxCaseDetail['history'] = [
      receipt,
      { ...receipt, state: 'verifying', reason: 'verify', at: 7000 },
    ];
    const { container, rerender } = render(view(completed, history));
    expect(screen.getByText('Completed')).toBeTruthy();
    expect(screen.getByText('worker')).toBeTruthy();
    expect(container.querySelector('details')?.open).toBe(false);
    fireEvent.click(screen.getByText('History'));
    expect(container.querySelector('details')?.open).toBe(true);
    expect(screen.getByText('Delivery confirmed')).toBeTruthy();
    expect(screen.getAllByText(decision.id)).toHaveLength(2);
    expect(
      Array.from(
        container.querySelectorAll<HTMLTimeElement>('details time'),
        (node) => node.dateTime,
      ),
    ).toEqual([1000, 6000, 7000].map((at) => new Date(at).toISOString()));
    rerender(
      view(
        {
          ...completed,
          workspaceId: 'beta',
          decision: { ...decision, id: 'other' },
        },
        history,
      ),
    );
    expect(container.querySelector('details')?.open).toBe(false);
    expect(container.textContent).not.toContain('worker');
  });

  it('supplies nonempty messages for all five catalogs', () => {
    for (let index = 0; index < 5; index++) {
      for (const text of Object.values(progressMessages(index)))
        expect(text.trim()).not.toBe('');
    }
  });
});
