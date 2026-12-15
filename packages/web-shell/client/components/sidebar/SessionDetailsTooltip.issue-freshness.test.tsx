// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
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
});
