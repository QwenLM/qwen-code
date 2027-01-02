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
import { InboxDecisionCard } from './InboxDecisionCard';
import { decisionMessages } from './inbox-decision-messages';

vi.mock('./event-inbox-messages', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./event-inbox-messages')>();
  const { decisionMessages } = await import('./inbox-decision-messages');
  return {
    ...original,
    EVENT_INBOX_MESSAGES_EN: {
      ...original.EVENT_INBOX_MESSAGES_EN,
      ...decisionMessages(0),
    },
  };
});

afterEach(cleanup);
const proposal = {
  id: 'proposal-1',
  caseRevision: 3,
  settingsRevision: 1,
  action: 'dispatch_playbook',
  playbookId: 'check-ci',
  targetSessionId: 'target-1',
  reason: 'A check failed',
  expectedOutcome: 'Identify the failing test',
} as const;
const detail: DaemonInboxCaseDetail = {
  case: {
    id: 'case-1',
    workspaceId: 'project',
    correlationKey: 'pr-1',
    sessionId: 'source-1',
    policyIds: ['ci-policy'],
    state: 'awaiting_user',
    title: 'Check PR',
    summary: 'CI is red',
    revision: 3,
    attempts: 1,
    createdAt: 1,
    updatedAt: 2,
    decision: proposal,
    eventRefs: [
      { id: 'event-a', version: 'v1' },
      { id: 'event-b', version: 'v2' },
    ],
  },
  history: [],
};
function setup(history: DaemonInboxCaseDetail['history'] = []) {
  const onDecide = vi.fn();
  const card = (changes: Partial<DaemonInboxCase>, busy = false) => (
    <I18nProvider language="en">
      <InboxDecisionCard
        detail={{ history, case: { ...detail.case, ...changes } }}
        busy={busy}
        settingsRevision={1}
        onDecide={onDecide}
      />
    </I18nProvider>
  );
  const { rerender } = render(card({}));
  return {
    onDecide,
    update: (changes: Partial<DaemonInboxCase>, busy = false) =>
      rerender(card(changes, busy)),
  };
}
function redirect(value: string) {
  fireEvent.change(screen.getByRole('textbox'), { target: { value } });
}

describe('InboxDecisionCard', () => {
  it('separates the proposed target from the related session and shows the supporting evidence', () => {
    const { onDecide } = setup();
    for (const text of [
      'Check PR · Needs decision',
      'CI is red',
      'project',
      'source-1',
      'ci-policy',
      'Dispatch playbook',
      'check-ci',
      proposal.reason,
      proposal.expectedOutcome,
      'event-a @ v1',
      'event-b @ v2',
    ]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(
      screen.getByText('Target session ID').nextElementSibling?.textContent,
    ).toBe('target-1');
    expect(onDecide).not.toHaveBeenCalled();
  });

  it.each([
    ['Approve', 'accept'],
    ['Reject', 'reject'],
    ['Defer', 'defer'],
    ['Cancel case', 'cancel'],
  ])('sends only the choice for %s', (name, choice) => {
    const { onDecide } = setup();
    redirect('other');
    fireEvent.click(screen.getByRole('button', { name }));
    expect(onDecide.mock.calls).toEqual([[choice]]);
  });

  it('withholds approval until the current settings revision is known', () => {
    const onDecide = vi.fn();
    const card = (settingsRevision?: number) => (
      <I18nProvider language="en">
        <InboxDecisionCard
          detail={detail}
          busy={false}
          settingsRevision={settingsRevision}
          onDecide={onDecide}
        />
      </I18nProvider>
    );
    const { rerender } = render(card());
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
    rerender(card(0));
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    rerender(card(proposal.settingsRevision));
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
  });

  it('withholds approval while delivery is unconfirmed', () => {
    const onDecide = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxDecisionCard
          detail={detail}
          busy={false}
          settingsRevision={proposal.settingsRevision}
          unconfirmed
          onDecide={onDecide}
        />
      </I18nProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
    expect(screen.getByRole('textbox').hasAttribute('disabled')).toBe(true);
    expect(
      screen
        .getByRole('button', { name: 'Redirect and replan' })
        .hasAttribute('disabled'),
    ).toBe(true);
  });

  it('only redirects to a nonblank trimmed session and locks all controls when busy', () => {
    const { update, onDecide } = setup();
    const button = screen.getByRole('button', { name: 'Redirect and replan' });
    redirect('   ');
    fireEvent.click(button);
    redirect('  session-2  ');
    update({}, true);
    expect(screen.getByRole('textbox').hasAttribute('disabled')).toBe(true);
    expect(screen.getAllByRole('button')).toHaveLength(5);
    for (const control of screen.getAllByRole('button')) {
      expect(control.hasAttribute('disabled')).toBe(true);
      fireEvent.click(control);
    }
    expect(onDecide).not.toHaveBeenCalled();
    update({});
    fireEvent.click(
      screen.getByRole('button', { name: 'Redirect and replan' }),
    );
    expect(onDecide.mock.calls).toEqual([['redirect', 'session-2']]);
  });

  it.each([
    { workspaceId: 'another' },
    { id: 'case-2' },
    { revision: 4, decision: { ...proposal, caseRevision: 4 } },
    { decision: { ...proposal, id: 'proposal-2' } },
  ])('does not carry a redirect across %j', (changes) => {
    const { update } = setup();
    redirect('old-target');
    update(changes);
    expect(screen.getByDisplayValue('')).toBeTruthy();
    expect(
      screen
        .getByRole('button', { name: 'Redirect and replan' })
        .hasAttribute('disabled'),
    ).toBe(true);
  });

  it('does not approve a human escalation or an incomplete dispatch', () => {
    const { update } = setup();
    for (const decision of [
      { ...proposal, action: 'escalate_human' as const },
      { ...proposal, targetSessionId: undefined },
      { ...proposal, playbookId: undefined },
    ]) {
      update({ decision });
      expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Cancel case' })).toBeTruthy();
    }
  });

  it('allows only correction or cancellation after rejection of this proposal', () => {
    const { update, onDecide } = setup([
      {
        at: 3,
        state: 'awaiting_user',
        decisionId: proposal.id,
        reason: 'reject',
      },
    ]);
    update({ revision: 4 });
    expect(
      screen.getAllByRole('button').map((button) => button.textContent),
    ).toEqual(['Cancel case', 'Redirect and replan']);
    redirect('corrected');
    fireEvent.click(
      screen.getByRole('button', { name: 'Redirect and replan' }),
    );
    expect(onDecide.mock.calls).toEqual([['redirect', 'corrected']]);
    update({ revision: 4, decision: { ...proposal, id: 'another' } });
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('never offers redelivery for an unconfirmed dispatch', () => {
    const { update } = setup([
      {
        at: 4,
        state: 'awaiting_user',
        decisionId: proposal.id,
        reason: 'receipt_unknown',
      },
    ]);
    update({ revision: 6 });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('shows the latest read-only diagnosis as plain text without offering another dispatch', () => {
    const { update, onDecide } = setup([
      { at: 4, state: 'running', reason: 'accepted' },
      {
        at: 5,
        state: 'awaiting_user',
        reason: 'readonly_diagnosis_ready',
        decisionId: proposal.id,
      },
    ]);
    const summary =
      'CI failed\n<strong>Missing fixture</strong> [retry](https://example.org)';
    update({ decision: undefined, revision: 6, summary });
    expect(
      screen.getByText('Read-only diagnosis complete. No fix was applied.'),
    ).toBeTruthy();
    expect(screen.getByText(/CI failed/).textContent).toBe(summary);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('No current proposal to decide on.')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(onDecide).not.toHaveBeenCalled();
    update({ decision: undefined, state: 'pending' });
    expect(screen.queryByText(/Read-only diagnosis/)).toBeNull();
  });

  it('does not label a later hold as a diagnosis result', () => {
    const { update } = setup([
      { at: 5, state: 'awaiting_user', reason: 'readonly_diagnosis_ready' },
      { at: 6, state: 'awaiting_user', reason: 'hold' },
    ]);
    update({ decision: undefined });
    expect(screen.queryByText(/Read-only diagnosis/)).toBeNull();
    expect(screen.getByText('No current proposal to decide on.')).toBeTruthy();
  });

  it('marks only the read-only PR dispatch proposal as diagnostic and still allows approval', () => {
    const { update, onDecide } = setup();
    const decision = { ...proposal, playbookId: 'diagnose_pr_readonly' };
    const notice = 'Read-only PR diagnosis. This will not apply a fix.';
    expect(screen.queryByText(notice)).toBeNull();
    update({ decision });
    expect(screen.getByText(notice)).toBeTruthy();
    expect(screen.getByText(decision.playbookId)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onDecide.mock.calls).toEqual([['accept']]);
    update({ decision: { ...decision, action: 'resume_session' } });
    expect(screen.queryByText(notice)).toBeNull();
  });

  it('keeps evidence but offers no actions without a proposal or outside awaiting_user', () => {
    const { update } = setup();
    for (const changes of [
      { decision: undefined },
      { revision: 4 },
      ...(
        [
          'pending',
          'analyzing',
          'ready',
          'dispatching',
          'running',
          'verifying',
          'completed',
          'deferred',
          'cancelled',
        ] as const
      ).map((state) => ({ state })),
    ]) {
      update(changes);
      expect(screen.getByText('event-a @ v1')).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.queryByRole('textbox')).toBeNull();
    }
  });

  it('has nonempty translations for each new label in all five languages', () => {
    for (const index of [0, 1, 2, 3, 4]) {
      for (const value of Object.values(decisionMessages(index)))
        expect(value.trim()).not.toBe('');
    }
  });
});
