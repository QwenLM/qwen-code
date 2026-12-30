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
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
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
      act(() => {
        badgeA.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      const rowADialog = () =>
        document.querySelector('[role="dialog"][aria-label="Row A"]');
      const focusedLink = rowADialog()?.querySelector<HTMLAnchorElement>(
        '[data-web-shell-session-pr-group] a',
      );
      expect(document.activeElement).toBe(focusedLink);
      expect(focusedLink?.matches(':focus-visible')).toBe(true);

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
      expect(document.activeElement).toBe(focusedLink);

      act(() => {
        focusedLink!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(badgeA);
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

      act(() => {
        link.dispatchEvent(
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
});
