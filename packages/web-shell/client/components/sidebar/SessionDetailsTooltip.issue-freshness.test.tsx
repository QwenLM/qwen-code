/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionIssueInfo,
  DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  SessionDetailsContent,
  SessionDetailsTooltip,
} from './SessionDetailsTooltip';
import styles from '../SessionPrStateIcon.module.css';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
  true;

async function openDetails(container: HTMLElement) {
  const trigger = container.querySelector('button');
  if (!trigger) throw new Error('trigger was not rendered');
  await act(async () => {
    trigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
}

function issue(number: number, state: DaemonSessionIssueInfo['state']) {
  return {
    number,
    url: `https://github.com/o/r/issues/${number}`,
    state,
  };
}

function binding(
  number: number,
  state: DaemonSessionPrInfo['state'],
  issues: DaemonSessionIssueInfo[],
): DaemonSessionPrInfo {
  return {
    number,
    url: `https://github.com/o/r/pull/${number}`,
    state,
    issues,
  };
}

function mountDetails(sessionId: string, initialPrs: DaemonSessionPrInfo[]) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const render = (prs: DaemonSessionPrInfo[]) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsContent
            session={{ sessionId, workspaceCwd: '/work/qwen-code', prs }}
            label="Issue freshness"
            time="1m ago"
            completedUnread={false}
          />
        </I18nProvider>,
      );
    });
  };
  render(initialPrs);
  return { container, render, root };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

/**
 * The refresh sweep keeps fetching closing issues for every non-merged
 * binding but freezes a merged binding's snapshot after one lookup. These
 * cases pin that issue dedupe prefers the refreshed copy, so a reopened
 * issue is never shadowed forever by a merged binding's frozen `completed`.
 */
describe('SessionDetailsTooltip issue snapshot freshness', () => {
  it('shows a reopened issue as open when only the merged binding froze it as completed', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'session-reopened',
              workspaceCwd: '/work/qwen-code',
              clientCount: 1,
              // The open PR was bound first (older); the merged PR was bound
              // last (newest). After the issue reopened only the open
              // binding's refreshed snapshot knows: binding recency must not
              // let the frozen `completed` shadow the refreshed `open`.
              prs: [
                {
                  number: 10,
                  url: 'https://github.com/o/r/pull/10',
                  state: 'open',
                  issues: [
                    {
                      number: 42,
                      url: 'https://github.com/o/r/issues/42',
                      state: 'open',
                    },
                  ],
                },
                {
                  number: 11,
                  url: 'https://github.com/o/r/pull/11',
                  state: 'merged',
                  issues: [
                    {
                      number: 42,
                      url: 'https://github.com/o/r/issues/42',
                      state: 'completed',
                    },
                  ],
                },
              ],
            }}
            label="Fix CI"
            time=""
            completedUnread={false}
          >
            <button type="button">Fix CI</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);

    const details = document.querySelector('[role="dialog"]');
    const link = details?.querySelector(
      'a[href="https://github.com/o/r/issues/42"]',
    );
    expect(link?.textContent).toBe('Issue #42');
    const icon = link?.parentElement?.querySelector('svg');
    expect(icon?.classList.contains('lucide-circle-dot')).toBe(true);
    expect(icon?.classList.contains(styles.sessionIssueStateOpen)).toBe(true);
    expect(
      details?.querySelectorAll('a[href="https://github.com/o/r/issues/42"]'),
    ).toHaveLength(1);

    act(() => root.unmount());
  });

  it('keeps a merged binding’s issue visible when no refreshing binding carries it', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'session-merged-only',
              workspaceCwd: '/work/qwen-code',
              clientCount: 1,
              prs: [
                {
                  number: 12,
                  url: 'https://github.com/o/r/pull/12',
                  state: 'merged',
                  issues: [
                    {
                      number: 43,
                      url: 'https://github.com/o/r/issues/43',
                      state: 'completed',
                    },
                  ],
                },
              ],
            }}
            label="Fix CI"
            time=""
            completedUnread={false}
          >
            <button type="button">Fix CI</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);

    const details = document.querySelector('[role="dialog"]');
    const link = details?.querySelector(
      'a[href="https://github.com/o/r/issues/43"]',
    );
    expect(link?.textContent).toBe('Issue #43 · Completed');

    act(() => root.unmount());
  });

  it('keeps newest-binding precedence within the refreshing group', () => {
    const { container, root } = mountDetails('session-refreshing-order', [
      binding(20, 'open', [issue(44, 'open')]),
      binding(21, 'open', [issue(44, 'completed')]),
    ]);
    try {
      const links = container.querySelectorAll(
        'a[href="https://github.com/o/r/issues/44"]',
      );
      expect(links).toHaveLength(1);
      expect(links[0]?.textContent).toBe('Issue #44 · Completed');
    } finally {
      act(() => root.unmount());
    }
  });

  it('keeps newest-binding precedence within the merged group', () => {
    const { container, root } = mountDetails('session-merged-order', [
      binding(22, 'merged', [issue(45, 'completed')]),
      binding(23, 'merged', [issue(45, 'open')]),
    ]);
    try {
      const links = container.querySelectorAll(
        'a[href="https://github.com/o/r/issues/45"]',
      );
      expect(links).toHaveLength(1);
      expect(links[0]?.textContent).toBe('Issue #45');
    } finally {
      act(() => root.unmount());
    }
  });

  it.each([
    { name: 'closed', state: 'closed' as const },
    { name: 'state-less', state: undefined },
  ])(
    'prefers a refreshed $name binding over a newer merged frozen copy',
    ({ state }) => {
      const refreshing: DaemonSessionPrInfo = {
        number: 30,
        url: 'https://github.com/o/r/pull/30',
        ...(state === undefined ? {} : { state }),
        issues: [issue(46, 'open')],
      };
      const { container, root } = mountDetails(
        `session-${state ?? 'stateless'}`,
        [refreshing, binding(31, 'merged', [issue(46, 'completed')])],
      );
      try {
        const links = container.querySelectorAll(
          'a[href="https://github.com/o/r/issues/46"]',
        );
        expect(links).toHaveLength(1);
        expect(links[0]?.textContent).toBe('Issue #46');
        expect(
          links[0]?.parentElement
            ?.querySelector('svg')
            ?.classList.contains('lucide-circle-dot'),
        ).toBe(true);
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it('keeps the focused issue link mounted when freshness reorders the rows', () => {
    const older = binding(40, 'open', [issue(50, 'open')]);
    const newer = binding(41, 'open', [issue(51, 'open')]);
    const { container, render, root } = mountDetails('session-issue-focus', [
      older,
      newer,
    ]);
    try {
      const linkBefore = container.querySelector<HTMLAnchorElement>(
        'a[href="https://github.com/o/r/issues/50"]',
      )!;
      act(() => linkBefore.focus());
      expect(document.activeElement).toBe(linkBefore);

      render([older, { ...newer, state: 'merged' }]);
      const linkAfter = container.querySelector<HTMLAnchorElement>(
        'a[href="https://github.com/o/r/issues/50"]',
      )!;
      expect(linkAfter).toBe(linkBefore);
      expect(document.activeElement).toBe(linkBefore);
    } finally {
      act(() => root.unmount());
    }
  });
});
