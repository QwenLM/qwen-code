// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * PR row identity in the session details popover / mobile sheet.
 *
 * Split out of `SessionDetailsTooltip.test.tsx` so that file stays under the
 * diff-scoped test-size ceiling. These cases pin that a row's React identity is
 * its binding URL rather than its display group or position, which is what lets
 * a background state flip keep the row (and the keyboard focus on it) mounted.
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { SessionDetailsContent } from './SessionDetailsTooltip';
import { SessionPrBadge } from '../SessionPrBadge';

vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('SessionDetailsContent PR row identity', () => {
  it('keeps the badge overflow count and the details row count on the same deduped set', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const duplicate = {
      number: 901,
      url: 'https://github.com/o/r/pull/901',
      state: 'open' as const,
    };
    const other = {
      number: 902,
      url: 'https://github.com/o/r/pull/902',
      state: 'open' as const,
    };
    const prs = [duplicate, { ...duplicate }, other];
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={prs} sessionId="s-cross-surface" />
            <SessionDetailsContent
              session={{
                sessionId: 's-cross-surface',
                workspaceCwd: '/work/qwen-code',
                prs,
              }}
              label="Cross surface"
              time="1m ago"
              completedUnread={false}
            />
          </I18nProvider>,
        );
      });
      const rows = container.querySelectorAll(
        '[data-web-shell-session-pr-group]',
      );
      const badge = container.querySelector('a[data-web-shell-pr-badge]');
      expect(rows).toHaveLength(2);
      // Collapsing the row on one surface only would leave the badge counting
      // a binding the details list no longer renders.
      expect(badge?.textContent).toContain('#902 +1');
      expect(badge?.getAttribute('aria-label')).toContain('(2 total)');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps all terminal PRs inline on the mobile sheet', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 's-all-terminal-shape',
                workspaceCwd: '/work/qwen-code',
                prs: [
                  {
                    number: 701,
                    url: 'https://github.com/o/r/pull/701',
                    state: 'merged',
                  },
                  {
                    number: 702,
                    url: 'https://github.com/o/r/pull/702',
                    state: 'closed',
                  },
                ],
              }}
              variant="sheet"
              label="All terminal"
              time="1m ago"
              completedUnread={false}
            />
          </I18nProvider>,
        );
      });
      // The collapse list wrapper only ever existed inside the expanded
      // collapse branch, never in the non-collapse branch, so an all-terminal
      // session renders its rows directly — same as before the identity change.
      expect(
        container.querySelectorAll('[data-web-shell-session-pr-group]'),
      ).toHaveLength(2);
      expect(
        container.querySelector('[data-web-shell-session-pr-terminal-toggle]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-web-shell-session-pr-terminal-list]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-web-shell-session-pr-terminal-section]'),
      ).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('renders one row per binding URL when a hand-edited sidecar repeats a binding', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const duplicate = {
      number: 601,
      url: 'https://github.com/o/r/pull/601',
      state: 'open' as const,
    };
    const prs = [
      { ...duplicate, url: duplicate.url + '/' },
      { ...duplicate, state: 'merged' } as typeof duplicate,
    ];
    const keyWarnings: unknown[][] = [];
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => {
        keyWarnings.push(args);
      });
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={prs} sessionId="s-duplicate-url" />
            <SessionDetailsContent
              session={{
                sessionId: 's-duplicate-url',
                workspaceCwd: '/work/qwen-code',
                prs,
              }}
              label="Duplicate binding"
              time="1m ago"
              completedUnread={false}
            />
          </I18nProvider>,
        );
      });
      const groups = container.querySelectorAll(
        '[data-web-shell-session-pr-group]',
      );
      expect(groups).toHaveLength(1);
      expect(
        container.querySelector('a[data-web-shell-pr-badge]')?.textContent,
      ).toBe('#601');
      expect(
        container
          .querySelector('a[data-web-shell-pr-badge]')
          ?.getAttribute('aria-label'),
      ).not.toContain('total');
      expect(
        container.querySelector(
          '[data-web-shell-session-pr-group="601"] svg.lucide-git-merge',
        ),
      ).not.toBeNull();
      expect(
        keyWarnings.filter((args) =>
          String(args[0] ?? '').includes('same key'),
        ),
      ).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps two same-numbered bindings from different repositories as two rows', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const older = {
      number: 601,
      url: 'https://github.com/o/r/pull/601',
      state: 'open' as const,
    };
    const newer = {
      number: 601,
      url: 'https://github.com/other/repo/pull/601',
      state: 'open' as const,
    };
    const renderCatalog = (prs: Array<typeof older>) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 's-same-number',
                workspaceCwd: '/work/qwen-code',
                prs,
              }}
              label="Same number"
              time="1m ago"
              completedUnread={false}
            />
          </I18nProvider>,
        );
      });
    };
    const groupShowing = (url: string) =>
      [
        ...container.querySelectorAll<HTMLElement>(
          '[data-web-shell-session-pr-group]',
        ),
      ].find((group) => group.querySelector('a')?.getAttribute('href') === url);
    const errors: unknown[][] = [];
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => {
        errors.push(args);
      });
    try {
      renderCatalog([older, newer]);
      const groups = [
        ...container.querySelectorAll<HTMLElement>(
          '[data-web-shell-session-pr-group]',
        ),
      ];
      // Both groups carry the number 601; only the binding URL tells the two
      // repositories apart. Rows list the newest binding first.
      expect(
        groups.map((group) => group.dataset.webShellSessionPrGroup),
      ).toEqual(['601', '601']);
      expect(
        groups.map((group) => group.querySelector('a')?.getAttribute('href')),
      ).toEqual([newer.url, older.url]);
      const newerLink = groups[0]!.querySelector('a')!;

      // A background catalog update merges the newer binding, which moves its
      // row behind the still-open one. Keyed by number, each updated row would
      // take over whichever row sat at its position: the link that showed the
      // newer PR has to keep showing it and take the merged glyph along.
      renderCatalog([older, { ...newer, state: 'merged' } as typeof newer]);
      expect(newerLink.getAttribute('href')).toBe(newer.url);
      // A remount would leave that captured link detached with its old href,
      // so it also has to still be the connected node rendering the PR.
      expect(newerLink.isConnected).toBe(true);
      expect(groupShowing(newer.url)?.querySelector('a')).toBe(newerLink);
      expect(
        groupShowing(newer.url)?.querySelector('svg.lucide-git-merge'),
      ).not.toBeNull();
      expect(
        groupShowing(older.url)?.querySelector('svg.lucide-git-pull-request'),
      ).not.toBeNull();
      // The spy only keeps React's own output out of the log while the rows
      // reconcile; a reconciliation that needs a warning to explain itself is
      // a failure, so nothing may be reported.
      expect(errors).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps active and expanded historical PRs ahead of parent and child lineage', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 's-lineage-and-prs',
                workspaceCwd: '/work/qwen-code',
                parentSessionId: 's-parent',
                prs: [
                  {
                    number: 601,
                    url: 'https://github.com/o/r/pull/601',
                    state: 'open',
                  },
                  {
                    number: 602,
                    url: 'https://github.com/o/r/pull/602',
                    state: 'merged',
                  },
                ],
              }}
              variant="sidebar"
              label="Lineage and PRs"
              time="1m ago"
              completedUnread={false}
              parentSession={{
                label: 'Parent task',
                hasResolvedName: true,
                onOpen: vi.fn(),
              }}
              childSessionCount={2}
            />
          </I18nProvider>,
        );
      });
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-session-pr-terminal-toggle]',
          )!
          .click(),
      );
      const order = Array.from(
        container.querySelectorAll(
          '[data-web-shell-session-details-parent], [data-web-shell-session-details-children], [data-web-shell-session-pr-group]',
        ),
      ).map((node) =>
        node.hasAttribute('data-web-shell-session-details-parent')
          ? 'parent'
          : node.hasAttribute('data-web-shell-session-details-children')
            ? 'children'
            : node.getAttribute('data-web-shell-session-pr-group'),
      );
      expect(order).toEqual(['601', '602', 'parent', 'children']);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps the focused PR link mounted when a catalog update flips its state between groups', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const openPr = {
      number: 501,
      url: 'https://github.com/o/r/pull/501',
      state: 'open' as const,
    };
    const otherOpenPr = {
      number: 502,
      url: 'https://github.com/o/r/pull/502',
      state: 'open' as const,
    };
    const renderCatalog = (prs: Array<typeof openPr>) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 's-focus-flip',
                workspaceCwd: '/work/qwen-code',
                prs,
              }}
              variant="sidebar"
              label="Focus flip"
              time="1m ago"
              completedUnread={false}
            />
          </I18nProvider>,
        );
      });
    };

    try {
      renderCatalog([openPr, otherOpenPr]);
      const linkBefore = container.querySelector<HTMLAnchorElement>(
        'a[href="https://github.com/o/r/pull/501"]',
      )!;
      act(() => {
        linkBefore.focus();
      });
      expect(document.activeElement).toBe(linkBefore);

      // A background catalog update (not the refresh button) merges #501 while
      // #502 stays open. With a single terminal PR the row stays inline, so the
      // focused node must survive the group change rather than remount.
      renderCatalog([
        { ...openPr, state: 'merged' } as typeof openPr,
        otherOpenPr,
      ]);
      const linkAfter = container.querySelector<HTMLAnchorElement>(
        'a[href="https://github.com/o/r/pull/501"]',
      )!;
      expect(linkAfter).toBe(linkBefore);
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(linkBefore);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
