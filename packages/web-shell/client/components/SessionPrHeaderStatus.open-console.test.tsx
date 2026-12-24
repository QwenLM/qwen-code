// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  derivePrAttention,
  ensurePrAttentionBaseline,
  resetPrAttentionAckForTests,
} from '../utils/prAttention';
import {
  PrConsoleOpenerContext,
  type OpenPrConsoleHandler,
} from './SessionPrBadge';
import { SessionPrHeaderStatus } from './SessionPrHeaderStatus';

const openerState = vi.hoisted(() => ({
  calls: [] as (string | undefined)[],
}));
vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener:
    () =>
    (
      event: { preventDefault?: () => void } | undefined,
      url: string | undefined,
    ) => {
      openerState.calls.push(url);
      event?.preventDefault?.();
      return true;
    },
}));

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
  true;

const nowIso = new Date().toISOString();
const pr: DaemonSessionPrInfo = {
  number: 42,
  url: 'https://github.com/example/repo/pull/42',
  state: 'open',
};
const session: DaemonSessionSummary = {
  sessionId: 'sess-pr-header-console',
  workspaceCwd: '/repo/demo',
  displayName: 'Open PR console from header',
  updatedAt: nowIso,
  clientCount: 1,
  prs: [pr],
};

const mountedRoots: Root[] = [];

function renderStatus(
  overrides: Partial<Parameters<typeof SessionPrHeaderStatus>[0]> = {},
  contextOpener?: OpenPrConsoleHandler,
) {
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  mountedRoots.push(root);
  const status = (
    <SessionPrHeaderStatus
      session={session}
      label="Open PR console from header"
      compact={false}
      onOpen={vi.fn()}
      {...overrides}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {contextOpener ? (
            <PrConsoleOpenerContext.Provider value={contextOpener}>
              {status}
            </PrConsoleOpenerContext.Provider>
          ) : (
            status
          )}
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return { container, portalRoot };
}

function summary(container: HTMLElement): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>(
    '[data-web-shell-session-pr-summary]',
  )!;
}

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  openerState.calls.length = 0;
  document.body.replaceChildren();
  resetPrAttentionAckForTests();
});

describe('SessionPrHeaderStatus in-app console entry', () => {
  it('still refreshes on hover-open and reports the open state while the console owns plain clicks', async () => {
    const onOpen = vi.fn();
    const { container } = renderStatus(
      { onOpen },
      vi.fn(() => true),
    );

    const trigger = summary(container);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
    });

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();
  });

  it('opens the decision console on a plain click and keeps the external link icon and modified clicks external', () => {
    const contextOpener = vi.fn(() => true);
    const onOpen = vi.fn();
    const { container } = renderStatus({ onOpen }, contextOpener);

    const trigger = summary(container);
    expect(trigger.getAttribute('data-web-shell-pr-open-console')).toBe('');
    const external = container.querySelector<HTMLAnchorElement>(
      '[data-web-shell-pr-open-external="42"]',
    );
    expect(external?.href).toBe(pr.url);
    expect(external?.target).toBe('_blank');

    act(() => trigger.click());
    expect(contextOpener).toHaveBeenCalledTimes(1);
    expect(contextOpener).toHaveBeenCalledWith({
      number: 42,
      url: pr.url,
      workspaceCwd: '/repo/demo',
    });
    expect(openerState.calls).toHaveLength(0);
    expect(onOpen).not.toHaveBeenCalled();

    act(() => {
      trigger.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
        }),
      );
    });
    expect(contextOpener).toHaveBeenCalledTimes(1);
    expect(openerState.calls).toEqual([pr.url]);

    act(() => {
      external!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(contextOpener).toHaveBeenCalledTimes(1);
    expect(openerState.calls).toEqual([pr.url, pr.url]);
  });

  it('opens GitHub on middle click across desktop pill, compact pill, and external icon while acknowledging attention', () => {
    const contextOpener = vi.fn(() => true);
    const prWithNewComment: DaemonSessionPrInfo = {
      ...pr,
      activity: {
        observedAt: nowIso,
        latestComment: {
          id: 'IC_new_comment_1',
          createdAt: nowIso,
          author: 'reviewer',
          excerpt: 'Please check',
        },
      },
    };
    const commentedSession: DaemonSessionSummary = {
      ...session,
      sessionId: 'sess-pr-header-auxclick',
      prs: [prWithNewComment],
    };

    // 1. Desktop pill middle-click opens externally without invoking the console.
    const desktop = renderStatus({ session: commentedSession }, contextOpener);
    const desktopTrigger = summary(desktop.container);
    act(() => {
      desktopTrigger.dispatchEvent(
        new MouseEvent('auxclick', {
          bubbles: true,
          cancelable: true,
          button: 2,
        }),
      );
    });
    expect(openerState.calls).toHaveLength(0);
    act(() => {
      desktopTrigger.dispatchEvent(
        new MouseEvent('auxclick', {
          bubbles: true,
          cancelable: true,
          button: 1,
        }),
      );
    });
    expect(openerState.calls).toEqual([pr.url]);
    expect(contextOpener).not.toHaveBeenCalled();

    // 2. External link icon middle-click acknowledges PR attention and skips console.
    const olderIso = new Date(Date.now() - 60_000).toISOString();
    const prWithOlderComment: DaemonSessionPrInfo = {
      ...pr,
      activity: {
        observedAt: olderIso,
        latestComment: {
          id: 'IC_old_comment_0',
          createdAt: olderIso,
          author: 'reviewer',
          excerpt: 'Initial note',
        },
      },
    };
    const iconSession: DaemonSessionSummary = {
      ...commentedSession,
      sessionId: 'sess-pr-header-auxclick-icon',
    };
    ensurePrAttentionBaseline(iconSession.sessionId, prWithOlderComment);
    const iconView = renderStatus({ session: iconSession }, contextOpener);
    const external = iconView.container.querySelector<HTMLAnchorElement>(
      '[data-web-shell-pr-open-external="42"]',
    )!;
    expect(
      derivePrAttention(iconSession.sessionId, prWithNewComment).hasNewComment,
    ).toBe(true);
    act(() => {
      external.dispatchEvent(
        new MouseEvent('auxclick', {
          bubbles: true,
          cancelable: true,
          button: 0,
        }),
      );
    });
    expect(
      derivePrAttention(iconSession.sessionId, prWithNewComment).hasNewComment,
    ).toBe(true);
    act(() => {
      external.dispatchEvent(
        new MouseEvent('auxclick', {
          bubbles: true,
          cancelable: true,
          button: 1,
        }),
      );
    });
    expect(
      derivePrAttention(iconSession.sessionId, prWithNewComment).hasNewComment,
    ).toBe(false);
    expect(contextOpener).not.toHaveBeenCalled();

    // 3. Compact pill middle-click opens externally when a console opener exists,
    //    and stays a no-op without an opener or on non-middle auxclick.
    openerState.calls.length = 0;
    const compactWithOpener = renderStatus({ compact: true }, contextOpener);
    const compactTrigger = summary(compactWithOpener.container);
    act(() => {
      compactTrigger.dispatchEvent(
        new MouseEvent('auxclick', {
          bubbles: true,
          cancelable: true,
          button: 1,
        }),
      );
    });
    expect(openerState.calls).toEqual([pr.url]);
    expect(contextOpener).not.toHaveBeenCalled();
    expect(compactTrigger.getAttribute('aria-expanded')).toBe('false');

    openerState.calls.length = 0;
    const compactWithoutOpener = renderStatus({ compact: true });
    act(() => {
      summary(compactWithoutOpener.container).dispatchEvent(
        new MouseEvent('auxclick', {
          bubbles: true,
          cancelable: true,
          button: 1,
        }),
      );
    });
    expect(openerState.calls).toHaveLength(0);
  });

  it('keeps the compact ActionSheet entry and opens the console from its PR row without stealing focus back', async () => {
    const dialogFocusTarget = document.createElement('button');
    dialogFocusTarget.textContent = 'Dialog focus target';
    document.body.appendChild(dialogFocusTarget);
    const contextOpener = vi.fn(() => {
      // Real React dialogs mount and claim focus on the post-commit render
      // after the sheet transitions to closed; FocusScope blocks synchronous
      // focus outside the sheet inside the click handler itself.
      queueMicrotask(() => dialogFocusTarget.focus());
      return true;
    });
    const { container, portalRoot } = renderStatus(
      { compact: true },
      contextOpener,
    );

    const trigger = summary(container);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    act(() => trigger.click());
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    const rowLink = sheet!.querySelector<HTMLAnchorElement>(
      '[data-web-shell-session-pr-open-console="42"]',
    );
    expect(rowLink).not.toBeNull();
    expect(rowLink?.href).toBe(pr.url);
    expect(
      sheet!.querySelector('a[data-web-shell-session-pr-open-external="42"]'),
    ).not.toBeNull();

    act(() => rowLink!.click());
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    expect(contextOpener).toHaveBeenCalledTimes(1);
    expect(contextOpener).toHaveBeenCalledWith({
      number: 42,
      url: pr.url,
      workspaceCwd: '/repo/demo',
    });
    expect(openerState.calls).toHaveLength(0);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(dialogFocusTarget);
  });

  it('omits worktree gitCwd when opening the PR console from a worktree session header', () => {
    const contextOpener = vi.fn(() => true);
    const worktreeSession = {
      ...session,
      worktree: { path: '/repo/demo/.qwen/worktrees/bold-pine-e7c34d' },
    } as DaemonSessionSummary;
    const { container } = renderStatus(
      { session: worktreeSession },
      contextOpener,
    );

    act(() => summary(container).click());
    expect(contextOpener).toHaveBeenCalledWith({
      number: 42,
      url: pr.url,
      workspaceCwd: '/repo/demo',
    });
  });
});
