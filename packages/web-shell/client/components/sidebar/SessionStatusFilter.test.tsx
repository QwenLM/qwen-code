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
import {
  SIDEBAR_STATUS_FILTER_ORDER,
  countSidebarSessionStatuses,
  matchesSidebarSessionStatusFilter,
  type SessionStatusFilter,
} from './SessionStatusIcon';
import { SessionSortMenu } from './SessionSortMenu';
import { SessionTreeToggleButton } from './SessionTreeControls';
import { buildSessionTree } from './sessionTree';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.PointerEvent)
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
if (!Element.prototype.hasPointerCapture)
  Element.prototype.hasPointerCapture = () => false;
if (!Element.prototype.setPointerCapture)
  Element.prototype.setPointerCapture = () => {};
if (!Element.prototype.releasePointerCapture)
  Element.prototype.releasePointerCapture = () => {};
if (!Element.prototype.scrollIntoView)
  Element.prototype.scrollIntoView = () => {};

function makeSession(
  sessionId: string,
  patch: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/tmp/project',
    displayName: sessionId,
    createdAt: '2026-12-18T10:00:00Z',
    updatedAt: '2026-12-18T10:00:00Z',
    ...patch,
  };
}

describe('countSidebarSessionStatuses & matchesSidebarSessionStatusFilter', () => {
  it('tallies each canonical sidebar status and filters accurately', () => {
    const unreadIds = new Set(['s-unread', 's-error']);
    const sessions = [
      makeSession('s-approval', { isWaitingForPermission: true }),
      makeSession('s-question', { isWaitingForUserQuestion: true }),
      makeSession('s-error', { hasTurnError: true }),
      makeSession('s-retrying', {
        hasActivePrompt: true,
        retryStatus: { attempt: 2, maxRetries: 5, delayMs: 1000, retryAt: 0 },
      }),
      makeSession('s-running', { hasActivePrompt: true }),
      makeSession('s-bg', { hasRunningBackgroundTasks: true }),
      makeSession('s-unread'),
      makeSession('s-idle'),
    ];
    const isUnread = (s: DaemonSessionSummary) => unreadIds.has(s.sessionId);

    const counts = countSidebarSessionStatuses(sessions, isUnread);
    expect(counts).toEqual({
      approval: 1,
      question: 1,
      error: 1,
      retrying: 1,
      running: 1,
      background: 1,
      unread: 1,
    });

    expect(
      sessions
        .filter((s) =>
          matchesSidebarSessionStatusFilter(s, isUnread(s), 'error'),
        )
        .map((s) => s.sessionId),
    ).toEqual(['s-error']);
    expect(
      sessions
        .filter((s) =>
          matchesSidebarSessionStatusFilter(s, isUnread(s), 'unread'),
        )
        .map((s) => s.sessionId),
    ).toEqual(['s-unread']);
    expect(
      sessions.filter((s) =>
        matchesSidebarSessionStatusFilter(s, isUnread(s), 'all'),
      ),
    ).toHaveLength(sessions.length);
  });
});

describe('SessionSortMenu status filter living legend', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.innerHTML = '';
  });

  it('renders all status icons with counts inside the Status submenu and resets on Restore defaults', async () => {
    const onStatusFilterChange = vi.fn();
    let currentFilter: SessionStatusFilter = 'error';

    const render = async () => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <SessionSortMenu
              detailed={false}
              onDetailedChange={vi.fn()}
              value="updatedAt"
              onChange={vi.fn()}
              workspaceValue="all"
              onWorkspaceChange={vi.fn()}
              groupValue="workspace"
              onGroupChange={vi.fn()}
              groupEnabled={false}
              workspaces={[]}
              statusFilter={currentFilter}
              onStatusFilterChange={(next) => {
                currentFilter = next;
                onStatusFilterChange(next);
              }}
              statusCounts={{ approval: 2, error: 1, running: 3, unread: 4 }}
            />
          </I18nProvider>,
        );
      });
    };

    await render();
    const trigger = host.querySelector<HTMLButtonElement>(
      'button[data-status-filter-active="error"]',
    );
    expect(trigger).not.toBeNull();

    // Open display menu
    await act(async () => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true }),
      );
      trigger!.click();
    });

    const statusSubTrigger = document.querySelector<HTMLElement>(
      '[data-web-shell-status-filter-trigger]',
    );
    expect(statusSubTrigger).not.toBeNull();
    expect(statusSubTrigger!.textContent).toContain('Status');
    expect(statusSubTrigger!.textContent).toContain('Error');

    // Open Status submenu via pointer move + click
    await act(async () => {
      statusSubTrigger!.focus();
      statusSubTrigger!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });

    const menu = document.querySelector<HTMLElement>(
      '[data-web-shell-status-filter-menu]',
    );
    expect(menu).not.toBeNull();
    for (const kind of SIDEBAR_STATUS_FILTER_ORDER) {
      const option = menu!.querySelector<HTMLElement>(
        `[data-web-shell-status-filter-option="${kind}"]`,
      );
      expect(option).not.toBeNull();
      expect(
        option!.querySelector(`[data-web-shell-session-status-icon="${kind}"]`),
      ).not.toBeNull();
    }
    expect(
      menu!.querySelector('[data-web-shell-status-filter-option="running"]')
        ?.textContent,
    ).toContain('3');

    // Select 'running'
    const runningOption = menu!.querySelector<HTMLElement>(
      '[data-web-shell-status-filter-option="running"]',
    )!;
    await act(async () => {
      runningOption.click();
    });
    expect(onStatusFilterChange).toHaveBeenCalledWith('running');

    // Re-render and click Restore defaults -> resets statusFilter to 'all'
    await render();
    await act(async () => {
      const btn = host.querySelector<HTMLButtonElement>('button')!;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      btn.click();
    });
    const restoreItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Restore defaults'));
    expect(restoreItem).not.toBeNull();
    await act(async () => {
      restoreItem!.click();
    });
    expect(onStatusFilterChange).toHaveBeenLastCalledWith('all');
  });

  it('exposes the Status living legend and Restore defaults inside the touch bottom sheet', async () => {
    const onStatusFilterChange = vi.fn();
    let currentFilter: SessionStatusFilter = 'all';

    const render = async () => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <SessionSortMenu
              detailed={false}
              onDetailedChange={vi.fn()}
              value="updatedAt"
              onChange={vi.fn()}
              workspaceValue="all"
              onWorkspaceChange={vi.fn()}
              groupValue="workspace"
              onGroupChange={vi.fn()}
              groupEnabled={false}
              workspaces={[]}
              touchFriendly
              statusFilter={currentFilter}
              onStatusFilterChange={(next) => {
                currentFilter = next;
                onStatusFilterChange(next);
              }}
              statusCounts={{ error: 2, running: 1 }}
            />
          </I18nProvider>,
        );
      });
    };

    await render();
    const trigger = host.querySelector<HTMLButtonElement>('button')!;
    await act(async () => trigger.click());

    const statusTrigger = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-status-filter-trigger]',
    );
    expect(statusTrigger).not.toBeNull();
    await act(async () => statusTrigger!.click());

    const sheetMenu = document.querySelector<HTMLElement>(
      '[data-web-shell-status-filter-menu]',
    );
    expect(sheetMenu).not.toBeNull();
    for (const kind of SIDEBAR_STATUS_FILTER_ORDER) {
      expect(
        sheetMenu!.querySelector(
          `[data-web-shell-status-filter-option="${kind}"] [data-web-shell-session-status-icon="${kind}"]`,
        ),
      ).not.toBeNull();
    }

    const errorOption = sheetMenu!.querySelector<HTMLButtonElement>(
      '[data-web-shell-status-filter-option="error"]',
    )!;
    await act(async () => errorOption.click());
    expect(onStatusFilterChange).toHaveBeenCalledWith('error');

    await render();
    expect(
      host.querySelector('button[data-status-filter-active="error"]'),
    ).not.toBeNull();

    // Open sheet again and click Restore defaults -> resets statusFilter to 'all'
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button')!.click(),
    );
    const restoreBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-session-sort-sheet] button',
      ),
    ).find((el) => el.textContent?.includes('Restore defaults'));
    expect(restoreBtn).not.toBeNull();
    await act(async () => restoreBtn!.click());
    expect(onStatusFilterChange).toHaveBeenLastCalledWith('all');
  });
});

describe('SessionTreeToggleButton semantic icons and multi-status breakdown', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders semantic SVG icons for non-unread collapsed child statuses and breaks down mixed counts in title/aria-label', () => {
    const sessions = [
      makeSession('parent'),
      makeSession('c1', { parentSessionId: 'parent', hasTurnError: true }),
      makeSession('c2', { parentSessionId: 'parent', hasActivePrompt: true }),
      makeSession('c3', {
        parentSessionId: 'parent',
        isWaitingForPermission: true,
      }),
    ];
    const rows = buildSessionTree(sessions, {
      expandedParentIds: new Set(),
    });
    const parentRow = rows[0]!;
    expect(parentRow.childStatus).toBe('approval');
    expect(parentRow.childStatusCounts).toEqual({
      approval: 1,
      error: 1,
      running: 1,
    });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionTreeToggleButton
            tree={{
              depth: 0,
              childCount: parentRow.childCount,
              expanded: false,
              isLastChild: false,
              childStatus: parentRow.childStatus,
              childStatusCounts: parentRow.childStatusCounts,
              onToggle: vi.fn(),
            }}
            className="toggle"
            dotClassName="dot"
          />
        </I18nProvider>,
      );
    });

    const btn = host.querySelector<HTMLButtonElement>('button.toggle')!;
    const icon = btn.querySelector<HTMLElement>(
      '[data-web-shell-tree-status-icon="approval"]',
    );
    expect(icon).not.toBeNull();
    expect(icon!.querySelector('svg')).not.toBeNull();
    const label = btn.getAttribute('aria-label') ?? '';
    expect(label).toContain('3 sub-sessions');
    expect(label).toContain('1 Waiting for approval');
    expect(label).toContain('1 Error');
    expect(label).toContain('1 Running');
    expect(btn.getAttribute('title')).toBe(label);
  });

  it('keeps a dot (no SVG) for collapsed unread-only child status', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionTreeToggleButton
            tree={{
              depth: 0,
              childCount: 2,
              expanded: false,
              isLastChild: false,
              childStatus: 'unread',
              childStatusCounts: { unread: 2 },
              onToggle: vi.fn(),
            }}
            className="toggle"
            dotClassName="dot"
          />
        </I18nProvider>,
      );
    });

    const icon = host.querySelector<HTMLElement>(
      '[data-web-shell-tree-status-icon="unread"]',
    );
    expect(icon).not.toBeNull();
    expect(icon!.querySelector('svg')).toBeNull();
  });
});
