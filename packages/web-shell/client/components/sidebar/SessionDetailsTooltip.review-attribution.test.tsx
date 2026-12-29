// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SessionActionSheet } from './SessionActionSheet';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';

let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  portalRoot.remove();
  vi.useRealTimers();
});

async function openTooltip(anchorHost: HTMLElement) {
  const trigger = anchorHost.querySelector('button');
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
}

describe('SessionDetailsTooltip review attribution', () => {
  const botBlockedSession: DaemonSessionSummary = {
    sessionId: 'e8e3e0b5-fe1c-4050-9c83-9b6fc5c0a53b',
    workspaceCwd: '/work/qwen-code',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-21T00:00:00Z',
    prs: [
      {
        number: 20556,
        url: 'https://github.com/QwenLM/qwen-code/pull/20556',
        state: 'open',
        activity: {
          observedAt: '2026-12-21T00:00:00Z',
          commentsObservedAt: '2026-12-21T00:00:00Z',
          checks: 'passing',
          reviewDecision: 'changes_requested',
          changesRequestedBy: ['qwen-code-review-bot'],
          unresolvedReviewThreads: 13,
          unresolvedReviewThreadAuthors: [
            { author: 'qwen-code-review-bot', count: 13 },
          ],
        },
      },
    ],
  };

  it('shows changes-requested reviewer and unresolved thread author in desktop SessionDetailsTooltip', async () => {
    vi.useFakeTimers();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={botBlockedSession}
            label="PR #20556 session"
            time="5m ago"
            completedUnread={false}
          >
            <button type="button">PR #20556 session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openTooltip(container);
    const details = document.querySelector('[role="dialog"]');
    expect(details).not.toBeNull();

    const changesRow = details?.querySelector(
      '[data-pr-signal="changes_requested"]',
    );
    expect(changesRow?.textContent).toContain('Changes requested');
    expect(changesRow?.textContent).toContain('@qwen-code-review-bot');

    const threadsRow = details?.querySelector(
      '[data-pr-signal="unresolved_threads"]',
    );
    expect(threadsRow?.textContent).toContain('13 unresolved review threads');
    expect(threadsRow?.textContent).toContain('@qwen-code-review-bot');
    expect(threadsRow?.textContent).not.toContain('(13)');
  });

  it('shows multi-reviewer and multi-author counts in mobile SessionActionSheet', () => {
    const multiSession: DaemonSessionSummary = {
      ...botBlockedSession,
      sessionId: 's-multi-mobile',
      prs: [
        {
          number: 20556,
          url: 'https://github.com/QwenLM/qwen-code/pull/20556',
          state: 'open',
          activity: {
            observedAt: '2026-12-21T00:00:00Z',
            commentsObservedAt: '2026-12-21T00:00:00Z',
            checks: 'passing',
            reviewDecision: 'changes_requested',
            changesRequestedBy: ['alice', 'qwen-code-review-bot'],
            changesRequestedByTotal: 3,
            unresolvedReviewThreads: 13,
            unresolvedReviewThreadAuthors: [
              { author: 'qwen-code-review-bot', count: 11 },
              { author: 'alice', count: 2 },
            ],
          },
        },
      ],
    };

    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionActionSheet
              open
              onOpenChange={vi.fn()}
              session={multiSession}
              label="PR #20556"
              time="5 分钟前"
              completedUnread={false}
              showDetails
              actions={[]}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const changesRow = portalRoot.querySelector(
      '[data-pr-signal="changes_requested"]',
    );
    expect(changesRow?.textContent).toContain('需要修改（3）');
    expect(changesRow?.textContent).toContain(
      '@alice, @qwen-code-review-bot (另有 1 人)',
    );

    const threadsRow = portalRoot.querySelector(
      '[data-pr-signal="unresolved_threads"]',
    );
    expect(threadsRow?.textContent).toContain('13 条未解决行内评论');
    expect(threadsRow?.textContent).toContain(
      '@qwen-code-review-bot (11), @alice (2)',
    );
  });
});
