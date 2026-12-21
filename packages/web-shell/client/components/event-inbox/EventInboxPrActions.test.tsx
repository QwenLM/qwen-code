// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { deriveSessionCards } from '../overview/overview-model';
import {
  createInitialEventInboxEngineState,
  reconcileEventInbox,
} from './event-inbox-model';
import {
  EventInboxPrActions,
  inboxPrFresh,
  inboxPrTarget,
} from './EventInboxPrActions';

const sessionId = 'worker';
const workspaceCwd = '/secondary';
const connection = {
  sessionId,
  workspaceCwd,
  status: 'connected',
  capabilities: {
    features: ['session_pr_refresh', 'session_pr_actions', 'session_pr_merge'],
    workspaces: [
      { cwd: '/primary', trusted: true, primary: true },
      { cwd: workspaceCwd, trusted: true },
    ],
  },
};
const sendPrompt = vi.fn();
const workspaceByCwd = vi.fn();
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useSession: () => ({
    connection,
    actions: { sendPrompt },
    promptStatus: 'idle',
  }),
  useWorkspace: () => ({ client: { workspaceByCwd } }),
}));

const now = Date.now();
const pr: DaemonSessionPrInfo = {
  url: 'https://github.com/acme/tools/pull/42',
  number: 42,
  state: 'open',
  activity: {
    observedAt: new Date(now).toISOString(),
    headSha: 'b'.repeat(40),
    checks: 'failing',
    failingChecksTotal: 2,
  },
};
const other = { ...pr, url: 'https://github.com/acme/other/pull/42' };
function scenario(
  prs: DaemonSessionPrInfo[],
  overrides: Partial<DaemonSessionSummary> = {},
) {
  const owner: DaemonSessionSummary = {
    workspaceCwd,
    sessionId,
    prs,
    ...overrides,
  };
  const cards = deriveSessionCards([owner], undefined);
  const item = reconcileEventInbox(createInitialEventInboxEngineState(), {
    cards,
    ackMap: {},
    now,
  }).activeItems.find((i) => i.kind === 'pr_attention')!;
  return {
    item,
    card: cards[0]!,
    prOwner: owner,
    narrow: false,
    onPrChange: vi.fn(),
  };
}

describe('inbox PR owner and freshness', () => {
  it('locks the signal URL even across same-number repositories and separates acknowledgements', () => {
    const { card, prOwner, item } = scenario([pr, other]);
    expect(inboxPrTarget(card, prOwner)).toEqual({ pr, owned: false });
    expect(item.fingerprint).not.toBe(scenario([other]).item.fingerprint);
    expect(inboxPrTarget(card, { ...prOwner, prs: [other] })?.owned).toBe(
      false,
    );
    expect(inboxPrTarget({ ...card, prs: [other] }, prOwner)).toBeUndefined();
  });
  it('rejects inconsistent numbers and stale, missing or archived ownership', () => {
    const { card, prOwner } = scenario([pr]);
    expect(inboxPrTarget(card, structuredClone(prOwner))?.owned).toBe(true);
    for (const owner of [
      undefined,
      { ...prOwner, workspaceCwd: '/primary' },
      { ...prOwner, sessionId: 'another' },
      { ...prOwner, isArchived: true },
      { ...prOwner, prsUnreadable: true },
    ])
      expect(inboxPrTarget(card, owner)?.owned).toBe(false);
    const bad = scenario([{ ...pr, number: 3 }]);
    expect(inboxPrTarget(bad.card, bad.prOwner)?.owned).toBe(false);
  });
  it('requires fresh head and independent thread evidence', () => {
    expect(inboxPrFresh(pr, now - 1, false)).toBe(false);
    expect(inboxPrFresh(pr, now + 299999, false)).toBe(true);
    expect(inboxPrFresh(pr, now + 300000, false)).toBe(false);
    expect(inboxPrFresh(pr, now, true)).toBe(false);
    expect(
      inboxPrFresh(
        {
          ...pr,
          activity: {
            ...pr.activity!,
            commentsObservedAt: new Date(now).toISOString(),
          },
        },
        now,
        true,
      ),
    ).toBe(true);
  });
  it('drops an open confirmation on role, busy, trust or owner changes without submission', () => {
    const view = (props: ReturnType<typeof scenario>) => (
      <I18nProvider language="en">
        <EventInboxPrActions {...props} />
      </I18nProvider>
    );
    const { rerender, unmount } = render(view(scenario([pr])));
    fireEvent.click(screen.getByTestId('event-inbox-pr-fix'));
    expect(screen.getByRole('alertdialog').textContent).toContain(pr.url);
    for (const props of [
      scenario([{ ...pr, role: 'verify' }]),
      scenario([{ ...pr, role: 'review' }]),
      scenario([{ ...pr, source: 'review' }]),
      scenario([pr], { hasActivePrompt: true }),
      scenario([pr], { pendingPromptCount: 1 }),
      scenario([pr], { hasRunningBackgroundTasks: true }),
      scenario([pr], { workspaceCwd: '/other' }),
    ]) {
      rerender(view(props));
      expect(screen.queryByTestId('event-inbox-pr-fix')).toBeNull();
      expect(screen.queryByRole('alertdialog')).toBeNull();
    }
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(workspaceByCwd).not.toHaveBeenCalled();
    const secondary = connection.capabilities.workspaces[1]!;
    secondary.trusted = false;
    try {
      rerender(view(scenario([pr])));
      expect(screen.queryByTestId('event-inbox-pr-fix')).toBeNull();
    } finally {
      secondary.trusted = true;
      unmount();
    }
  });

  it('submits a confirmed conflict prompt once and suppresses another action until settlement', async () => {
    const conflict = {
      ...pr,
      activity: { ...pr.activity!, mergeable: 'conflicting' as const },
    };
    const request = Promise.withResolvers<void>();
    sendPrompt.mockReturnValueOnce(request.promise);
    const { unmount } = render(
      <I18nProvider language="en">
        <EventInboxPrActions {...scenario([conflict])} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('event-inbox-pr-fix'));
    const send = screen.getByTestId('event-inbox-pr-send');
    act(() => {
      send.click();
      send.click();
    });
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(sendPrompt).toHaveBeenCalledWith(
      expect.stringMatching(/acme\/tools\/pull\/42.*conflict/i),
    );
    expect(screen.queryByTestId('event-inbox-pr-fix')).toBeNull();
    await act(async () => {
      request.resolve();
      await request.promise;
    });
    unmount();
  });
});
