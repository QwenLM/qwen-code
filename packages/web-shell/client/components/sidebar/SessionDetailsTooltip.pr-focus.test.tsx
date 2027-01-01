// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Keyboard focus in the unified sidebar PR preview.
 *
 * Kept in a sibling of `SessionDetailsTooltip.test.tsx` so the main suite
 * stays under the diff-scoped test-size ceiling. These cases pin that hover
 * from another sidebar row cannot cover a keyboard-focused preview, and that
 * a catalog refresh cannot unmount an initially visible terminal PR link.
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import {
  SessionDetailsContent,
  SessionDetailsTooltip,
} from './SessionDetailsTooltip';
import { SessionPrBadge } from '../SessionPrBadge';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';

vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('SessionDetailsTooltip sidebar keyboard focus', () => {
  it('keeps one sidebar preview when hovering another row while a link holds keyboard focus', async () => {
    vi.useFakeTimers();
    resetPrAttentionAckForTests();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const sessionPr = {
      number: 17417,
      url: 'https://github.com/QwenLM/qwen-code/pull/17417',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-01T10:05:00Z',
        commentsObservedAt: '2026-12-01T10:05:00Z',
        headSha: 'a'.repeat(40),
        mergeable: 'conflicting' as const,
        checks: 'failing' as const,
        failingChecks: ['CI / unit'],
      },
    };
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <div>
              <SessionDetailsTooltip
                sidebarRow
                session={{
                  sessionId: 'row-a',
                  workspaceCwd: '/workspace',
                  prs: [sessionPr],
                }}
                label="Row A"
                time=""
                completedUnread={false}
              >
                <div data-test-row="a">
                  <span data-test-title="a">Row A</span>
                  <SessionPrBadge sessionId="row-a" prs={[sessionPr]} compact />
                </div>
              </SessionDetailsTooltip>
              <SessionDetailsTooltip
                sidebarRow
                session={{
                  sessionId: 'row-b',
                  workspaceCwd: '/workspace',
                  prs: [],
                }}
                label="Row B"
                time=""
                completedUnread={false}
              >
                <div data-test-row="b">
                  <span data-test-title="b">Row B</span>
                </div>
              </SessionDetailsTooltip>
            </div>
          </I18nProvider>,
        ),
      );

      const titleA = container.querySelector('[data-test-title="a"]')!;
      const titleB = container.querySelector('[data-test-title="b"]')!;
      const badgeA = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      )!;
      act(() => {
        badgeA.focus();
      });
      const rowADialog = () =>
        document.querySelector('[role="dialog"][aria-label="Row A"]');
      expect(rowADialog()).not.toBeNull();
      expect(
        rowADialog()?.querySelector<HTMLElement>(
          '[data-web-shell-session-id-copy]',
        )?.tabIndex,
      ).toBe(0);
      act(() => {
        titleA.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
      });
      await act(async () => {
        vi.advanceTimersByTime(150);
      });
      expect(rowADialog()).not.toBeNull();
      expect(document.activeElement).toBe(badgeA);

      act(() => {
        badgeA.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      const focusedLink = rowADialog()?.querySelector<HTMLAnchorElement>(
        '[data-web-shell-session-pr-group] a',
      );
      expect(document.activeElement).toBe(focusedLink);
      expect(focusedLink?.matches(':focus-visible')).toBe(true);
      act(() => {
        focusedLink!.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(document.activeElement).toBe(badgeA);
      expect(rowADialog()).not.toBeNull();
      const modifiedBadgeTab = new KeyboardEvent('keydown', {
        key: 'Tab',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        badgeA.dispatchEvent(modifiedBadgeTab);
      });
      expect(modifiedBadgeTab.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(badgeA);
      act(() => {
        badgeA.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      const reenteredLink = rowADialog()?.querySelector<HTMLAnchorElement>(
        '[data-web-shell-session-pr-group] a',
      );
      expect(document.activeElement).toBe(reenteredLink);
      const modifiedPreviewTab = new KeyboardEvent('keydown', {
        key: 'Tab',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        reenteredLink!.dispatchEvent(modifiedPreviewTab);
      });
      expect(modifiedPreviewTab.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(reenteredLink);

      act(() => {
        titleA.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
        titleB.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      expect(rowADialog()).not.toBeNull();
      expect(document.activeElement).toBe(reenteredLink);

      act(() => {
        reenteredLink!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(badgeA);

      act(() => {
        titleA.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(rowADialog()).not.toBeNull();
      act(() => {
        titleA.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
        titleB.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(150);
      });
      expect(rowADialog()).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(250);
      });
      expect(
        document.querySelector('[role="dialog"][aria-label="Row B"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.useRealTimers();
    }
  });

  it('keeps a focused terminal PR link visible when an active PR arrives', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const mergedPr = {
      number: 101,
      url: 'https://github.com/QwenLM/qwen-code/pull/101',
      state: 'merged' as const,
    };
    const openPr = {
      number: 102,
      url: 'https://github.com/QwenLM/qwen-code/pull/102',
      state: 'open' as const,
    };
    const render = (prs: Array<typeof mergedPr | typeof openPr>) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              sidebarRow
              session={{
                sessionId: 'terminal-focus-refresh',
                workspaceCwd: '/workspace',
                prs,
              }}
              label="Refresh focus"
              time=""
              completedUnread={false}
            >
              <div>
                <span data-test-title="">Refresh focus</span>
                <SessionPrBadge
                  sessionId="terminal-focus-refresh"
                  prs={prs}
                  compact
                />
              </div>
            </SessionDetailsTooltip>
          </I18nProvider>,
        );
      });
    };
    try {
      render([mergedPr]);
      const badge = container.querySelector<HTMLAnchorElement>(
        '[data-web-shell-pr-badge]',
      )!;
      act(() => {
        badge.focus();
      });
      const link = document.querySelector<HTMLAnchorElement>(
        '[role="dialog"] [data-web-shell-session-pr-group="101"] a',
      )!;
      expect(link).not.toBeNull();
      act(() => {
        link.focus();
      });
      expect(document.activeElement).toBe(link);

      render([mergedPr, openPr]);
      expect(
        document.querySelector('[data-web-shell-session-pr-group="101"] a'),
      ).toBe(link);
      expect(
        document.querySelector('[data-web-shell-session-pr-group="102"] a'),
      ).not.toBeNull();
      expect(document.activeElement).toBe(link);

      const newLink = document.querySelector<HTMLAnchorElement>(
        '[role="dialog"] [data-web-shell-session-pr-group="102"] a',
      )!;
      act(() => {
        newLink.focus();
      });
      expect(document.activeElement).toBe(newLink);
      render([mergedPr, { ...openPr, state: 'merged' as const }]);
      expect(
        document.querySelector(
          '[role="dialog"] [data-web-shell-session-pr-group="102"] a',
        ),
      ).toBe(newLink);
      expect(document.activeElement).toBe(newLink);

      act(() => {
        newLink.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(badge);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('shows the newest terminal PR when one arrives after opening with no PRs', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const mergedPr = {
      number: 101,
      url: 'https://github.com/QwenLM/qwen-code/pull/101',
      state: 'merged' as const,
    };
    const render = (prs: Array<typeof mergedPr>) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 'empty-to-terminal',
                workspaceCwd: '/workspace',
                prs,
              }}
              variant="sidebar"
              label="Empty to terminal"
              time=""
              completedUnread={false}
            />
          </I18nProvider>,
        );
      });
    };
    try {
      render([]);
      expect(
        container.querySelector('[data-web-shell-session-pr-group]'),
      ).toBeNull();
      render([mergedPr]);
      expect(
        container.querySelector('[data-web-shell-session-pr-group="101"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-web-shell-session-pr-terminal-toggle]'),
      ).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps an expanded terminal history row mounted when the last active PR disappears', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const openPr = {
      number: 201,
      url: 'https://github.com/QwenLM/qwen-code/pull/201',
      state: 'open' as const,
    };
    const mergedPr = {
      number: 202,
      url: 'https://github.com/QwenLM/qwen-code/pull/202',
      state: 'merged' as const,
    };
    const render = (prs: Array<typeof openPr | typeof mergedPr>) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 'expanded-history-removal',
                workspaceCwd: '/workspace',
                prs,
              }}
              variant="sidebar"
              label="Expanded history"
              time=""
              completedUnread={false}
            />
          </I18nProvider>,
        );
      });
    };
    try {
      render([openPr, mergedPr]);
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-terminal-toggle]',
      )!;
      expect(toggle.textContent).toBe('Merged / closed PRs (1)');
      act(() => {
        toggle.click();
      });
      const link = container.querySelector<HTMLAnchorElement>(
        '[data-web-shell-session-pr-terminal-list] [data-web-shell-session-pr-group="202"] a',
      )!;
      expect(link).not.toBeNull();
      act(() => {
        link.focus();
      });
      expect(document.activeElement).toBe(link);

      render([mergedPr]);
      expect(
        container.querySelector(
          '[data-web-shell-session-pr-terminal-list] [data-web-shell-session-pr-group="202"] a',
        ),
      ).toBe(link);
      expect(document.activeElement).toBe(link);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('leaves focus on an outside control when the preview closes', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const pr = {
      number: 501,
      url: 'https://github.com/QwenLM/qwen-code/pull/501',
      state: 'open' as const,
    };
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <div>
              <SessionDetailsTooltip
                sidebarRow
                session={{
                  sessionId: 'focus-outside',
                  workspaceCwd: '/workspace',
                  prs: [pr],
                }}
                label="Focus outside"
                time=""
                completedUnread={false}
              >
                <div>
                  <span data-test-title="">Focus outside</span>
                  <SessionPrBadge
                    sessionId="focus-outside"
                    prs={[pr]}
                    compact
                  />
                </div>
              </SessionDetailsTooltip>
              <button type="button" data-outside="">
                Outside
              </button>
            </div>
          </I18nProvider>,
        ),
      );
      const badge = container.querySelector<HTMLAnchorElement>(
        '[data-web-shell-pr-badge]',
      )!;
      const outside =
        container.querySelector<HTMLButtonElement>('[data-outside]')!;
      act(() => {
        badge.focus();
      });
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      act(() => {
        badge.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(document.activeElement).toBe(
        document.querySelector(
          '[role="dialog"] [data-web-shell-session-pr-group] a',
        ),
      );
      act(() => {
        outside.focus();
      });
      await act(async () => {
        vi.advanceTimersByTime(50);
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(outside);
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.useRealTimers();
    }
  });

  it('keeps visible PR order and focus when the first active PR merges', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    type Pr = { number: number; url: string; state: 'open' | 'merged' };
    const olderOpenPr: Pr = {
      number: 301,
      url: 'https://github.com/QwenLM/qwen-code/pull/301',
      state: 'open',
    };
    const newerOpenPr: Pr = {
      number: 302,
      url: 'https://github.com/QwenLM/qwen-code/pull/302',
      state: 'open',
    };
    const render = (prs: Pr[]) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 'stable-visible-order',
                workspaceCwd: '/workspace',
                prs,
              }}
              variant="sidebar"
              label="Stable order"
              time=""
              completedUnread={false}
            />
          </I18nProvider>,
        );
      });
    };
    const groupNumbers = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-web-shell-session-pr-group]',
        ),
      ).map((element) =>
        element.getAttribute('data-web-shell-session-pr-group'),
      );
    try {
      render([olderOpenPr, newerOpenPr]);
      expect(groupNumbers()).toEqual(['302', '301']);
      const link = container.querySelector<HTMLAnchorElement>(
        '[data-web-shell-session-pr-group="302"] a',
      )!;
      act(() => {
        link.focus();
      });
      expect(document.activeElement).toBe(link);

      render([olderOpenPr, { ...newerOpenPr, state: 'merged' }]);
      expect(groupNumbers()).toEqual(['302', '301']);
      expect(
        container.querySelector('[data-web-shell-session-pr-group="302"] a'),
      ).toBe(link);
      expect(document.activeElement).toBe(link);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('returns focus to the badge on Escape after a hover-open preview', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const pr = {
      number: 401,
      url: 'https://github.com/QwenLM/qwen-code/pull/401',
      state: 'open' as const,
    };
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              sidebarRow
              session={{
                sessionId: 'hover-escape',
                workspaceCwd: '/workspace',
                prs: [pr],
              }}
              label="Hover escape"
              time=""
              completedUnread={false}
            >
              <div>
                <span data-test-title="">Hover escape</span>
                <SessionPrBadge sessionId="hover-escape" prs={[pr]} compact />
              </div>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      const title = container.querySelector('[data-test-title]')!;
      const badge = container.querySelector<HTMLAnchorElement>(
        '[data-web-shell-pr-badge]',
      )!;
      act(() => {
        title.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      const outside = document.createElement('button');
      document.body.appendChild(outside);
      act(() => {
        outside.focus();
      });
      expect(document.activeElement).toBe(outside);
      act(() => {
        outside.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(outside);

      outside.remove();
      act(() => {
        title.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(badge);

      act(() => {
        title.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      const reopened = document.querySelector('[role="dialog"]');
      expect(reopened).not.toBeNull();
      const link = reopened!.querySelector<HTMLAnchorElement>(
        '[data-web-shell-session-pr-group] a',
      )!;
      act(() => {
        link.focus();
      });
      expect(document.activeElement).toBe(link);
      act(() => {
        link.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(badge);
      outside.remove();
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.useRealTimers();
    }
  });

  it('closes the sidebar preview when the badge is activated by keyboard', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const pr = {
      number: 701,
      url: 'https://github.com/QwenLM/qwen-code/pull/701',
      state: 'open' as const,
    };
    const preventNavigation = (event: Event) => event.preventDefault();
    container.addEventListener('click', preventNavigation);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              sidebarRow
              session={{
                sessionId: 'badge-keyboard-activate',
                workspaceCwd: '/workspace',
                prs: [pr],
              }}
              label="Badge activation"
              time=""
              completedUnread={false}
            >
              <div>
                <span data-test-title="">Badge activation</span>
                <SessionPrBadge
                  sessionId="badge-keyboard-activate"
                  prs={[pr]}
                  compact
                />
              </div>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      const badge = container.querySelector<HTMLAnchorElement>(
        '[data-web-shell-pr-badge]',
      )!;
      act(() => {
        badge.focus();
      });
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      act(() => {
        badge.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      container.removeEventListener('click', preventNavigation);
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps focus on the PR link when refresh turns it terminal', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const url = 'https://github.com/QwenLM/qwen-code/pull/601';
    let resolveRefresh!: (pr: {
      number: number;
      url: string;
      state: 'merged';
    }) => void;
    const onRefreshPr = vi.fn(
      () =>
        new Promise<{ number: number; url: string; state: 'merged' }>(
          (resolve) => {
            resolveRefresh = resolve;
          },
        ),
    );
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 'refresh-focus',
                workspaceCwd: '/workspace',
                prs: [{ number: 601, url, state: 'open' }],
              }}
              variant="sidebar"
              label="Refresh focus"
              time=""
              completedUnread={false}
              onRefreshPr={onRefreshPr}
            />
          </I18nProvider>,
        ),
      );
      const refreshButton = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-refresh]',
      )!;
      expect(refreshButton).not.toBeNull();
      act(() => {
        refreshButton.focus();
      });
      expect(document.activeElement).toBe(refreshButton);
      await act(async () => {
        refreshButton.click();
        await Promise.resolve();
      });
      const pendingButton = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-refresh]',
      )!;
      expect(pendingButton).toBe(refreshButton);
      expect(pendingButton.hasAttribute('disabled')).toBe(false);
      expect(pendingButton.getAttribute('aria-disabled')).toBe('true');
      expect(document.activeElement).toBe(refreshButton);

      await act(async () => {
        resolveRefresh({ number: 601, url, state: 'merged' });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-web-shell-session-pr-refresh]'),
      ).toBeNull();
      const link = container.querySelector<HTMLAnchorElement>(
        '[data-web-shell-session-pr-group="601"] a',
      )!;
      expect(document.activeElement).toBe(link);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
