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
import { I18nProvider, loadLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SessionActionSheet } from './SessionActionSheet';
import {
  SessionDetailsContent,
  SessionDetailsTooltip,
} from './SessionDetailsTooltip';
import type { SessionTreeChildStatusCounts } from './sessionTree';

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

const sampleCounts: SessionTreeChildStatusCounts = {
  total: 62,
  running: 5,
  approval: 1,
  input: 1,
  continuation: 0,
  error: 1,
  unread: 8,
  idle: 46,
};

function readBreakdownRows(scope: ParentNode) {
  return Array.from(
    scope.querySelectorAll<HTMLElement>('[data-web-shell-child-status-row]'),
  ).map((row) => ({
    kind: row.getAttribute('data-web-shell-child-status-row'),
    count: row
      .querySelector('[data-web-shell-child-status-count]')
      ?.getAttribute('data-web-shell-child-status-count'),
    text: row.textContent?.trim(),
  }));
}

describe('SessionDetailsTooltip sub-session status breakdown (S3)', () => {
  it('shows non-zero per-status breakdown including Idle on desktop hover and omits zero-count buckets', async () => {
    vi.useFakeTimers();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'parent-1',
              workspaceCwd: '/work/qwen-code',
              hasActivePrompt: true,
            }}
            label="Parent session"
            time="1m ago"
            completedUnread={false}
            childSessionCount={62}
            childStatusCounts={sampleCounts}
          >
            <button type="button">Parent session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openTooltip(container);
    const details = document.querySelector('[role="dialog"]');
    expect(details).not.toBeNull();
    expect(
      details?.querySelector('[data-web-shell-session-details-children]')
        ?.textContent,
    ).toContain('62 sub-sessions');

    const list = details?.querySelector(
      '[data-web-shell-session-details-child-statuses]',
    );
    expect(list?.getAttribute('aria-label')).toBe('62 sub-sessions');
    expect(readBreakdownRows(details!)).toEqual([
      { kind: 'running', count: '5', text: 'Running 5' },
      { kind: 'approval', count: '1', text: 'Waiting for approval 1' },
      { kind: 'input', count: '1', text: 'User input needed 1' },
      { kind: 'error', count: '1', text: 'Error 1' },
      { kind: 'unread', count: '8', text: 'Finished 8' },
      { kind: 'idle', count: '46', text: 'Idle 46' },
    ]);
    // Zero-count continuation row must not render.
    expect(
      details?.querySelector(
        '[data-web-shell-child-status-row="continuation"]',
      ),
    ).toBeNull();
  });

  it('keeps Idle explicit when all sub-sessions are idle and omits the breakdown list when childStatusCounts is absent', async () => {
    await loadLanguage('zh-CN');
    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <SessionDetailsContent
            session={{ sessionId: 'parent-idle', workspaceCwd: '/work/repo' }}
            label="全部空闲父会话"
            time=""
            completedUnread={false}
            childSessionCount={62}
            childStatusCounts={{
              total: 62,
              running: 0,
              approval: 0,
              input: 0,
              continuation: 0,
              error: 0,
              unread: 0,
              idle: 62,
            }}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-web-shell-session-details-children]')
        ?.textContent,
    ).toContain('62 个子会话');
    expect(readBreakdownRows(container)).toEqual([
      { kind: 'idle', count: '62', text: '空闲 62' },
    ]);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsContent
            session={{ sessionId: 'legacy-parent', workspaceCwd: '/work/repo' }}
            label="Legacy parent"
            time=""
            completedUnread={false}
            childSessionCount={3}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-web-shell-session-details-children]')
        ?.textContent,
    ).toContain('3 sub-sessions');
    expect(
      container.querySelector(
        '[data-web-shell-session-details-child-statuses]',
      ),
    ).toBeNull();
  });

  it('omits the breakdown list when childStatusCounts.total disagrees with childSessionCount', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsContent
            session={{ sessionId: 'mismatch', workspaceCwd: '/work/repo' }}
            label="Mismatched parent"
            time=""
            completedUnread={false}
            childSessionCount={10}
            childStatusCounts={{
              total: 6,
              running: 2,
              approval: 0,
              input: 0,
              continuation: 0,
              error: 0,
              unread: 0,
              idle: 4,
            }}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-web-shell-session-details-children]')
        ?.textContent,
    ).toContain('10 sub-sessions');
    expect(
      container.querySelector(
        '[data-web-shell-session-details-child-statuses]',
      ),
    ).toBeNull();
  });

  it('renders the identical child status breakdown in SessionActionSheet (touch) and details dialog content', () => {
    const session: DaemonSessionSummary = {
      sessionId: 'mobile-parent',
      workspaceCwd: '/repo/demo',
      displayName: 'Mobile parent',
      updatedAt: '2026-12-10T10:00:00Z',
    };
    const countsWithContinuation: SessionTreeChildStatusCounts = {
      total: 4,
      running: 1,
      approval: 0,
      input: 0,
      continuation: 2,
      error: 0,
      unread: 0,
      idle: 1,
    };
    const expected = [
      { kind: 'running', count: '1', text: 'Running 1' },
      {
        kind: 'continuation',
        count: '2',
        text: 'Continue execution needed 2',
      },
      { kind: 'idle', count: '1', text: 'Idle 1' },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionActionSheet
              open
              onOpenChange={vi.fn()}
              session={session}
              label="Mobile parent"
              time="1m ago"
              completedUnread={false}
              showDetails
              childSessionCount={4}
              childStatusCounts={countsWithContinuation}
              actions={[]}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    expect(readBreakdownRows(portalRoot)).toEqual(expected);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsContent
            session={session}
            label="Mobile parent"
            time="1m ago"
            completedUnread={false}
            childSessionCount={4}
            childStatusCounts={countsWithContinuation}
            variant="sheet"
          />
        </I18nProvider>,
      );
    });
    expect(readBreakdownRows(container)).toEqual(expected);
  });
});
