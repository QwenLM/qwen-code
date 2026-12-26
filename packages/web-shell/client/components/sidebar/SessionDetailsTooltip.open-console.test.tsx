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
import { I18nProvider } from '../../i18n';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import { PrConsoleOpenerContext } from '../SessionPrBadge';
import { PrLinkOpenerContext } from '../pr-panel/pr-link';
import { SessionDetailsContent } from './SessionDetailsTooltip';

const openerState = vi.hoisted(() => ({
  calls: [] as (string | undefined)[],
}));
vi.mock('../../hooks/useExternalLinkOpener', () => ({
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

const pr: DaemonSessionPrInfo = {
  number: 42,
  url: 'https://github.com/example/repo/pull/42',
  state: 'open',
};
const session: DaemonSessionSummary = {
  sessionId: 'sess-details-console',
  workspaceCwd: '/repo/demo',
  displayName: 'Details PR row',
  updatedAt: new Date().toISOString(),
  clientCount: 1,
  prs: [pr],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  openerState.calls.length = 0;
  root = null;
  container = null;
  document.body.replaceChildren();
  resetPrAttentionAckForTests();
});

describe('SessionDetailsContent PR row console entry', () => {
  it('opens the decision console on a plain row click while keeping the external icon and modified clicks external', () => {
    const onOpenPrConsole = vi.fn(() => true);
    const onActionTriggered = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <SessionDetailsContent
            session={session}
            label="Details PR row"
            time=""
            completedUnread={false}
            onOpenPrConsole={onOpenPrConsole}
            onActionTriggered={onActionTriggered}
            variant="sheet"
          />
        </I18nProvider>,
      );
    });

    const rowLink = container.querySelector<HTMLAnchorElement>(
      '[data-web-shell-session-pr-open-console="42"]',
    );
    expect(rowLink).not.toBeNull();
    expect(rowLink?.href).toBe(pr.url);
    const external = container.querySelector<HTMLAnchorElement>(
      '[data-web-shell-session-pr-open-external="42"]',
    );
    expect(external?.href).toBe(pr.url);
    expect(external?.target).toBe('_blank');

    act(() => rowLink!.click());
    expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
    expect(onOpenPrConsole).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42, url: pr.url }),
    );
    expect(onActionTriggered).toHaveBeenCalledTimes(1);
    expect(openerState.calls).toHaveLength(0);

    act(() => {
      rowLink!.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          metaKey: true,
        }),
      );
    });
    expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
    expect(openerState.calls).toEqual([pr.url]);

    act(() => {
      external!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
    expect(openerState.calls).toEqual([pr.url, pr.url]);
  });

  it('omits worktree gitCwd when opening via PrConsoleOpenerContext from an offline worktree session', () => {
    const contextOpener = vi.fn(() => true);
    const worktreeSession = {
      ...session,
      sessionId: '0c31e4e8-cace-49f5-824c-bc7c902597fd',
      clientCount: 0,
      worktree: { path: '/repo/demo/.qwen/worktrees/bold-pine-e7c34d' },
    } as DaemonSessionSummary;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <PrConsoleOpenerContext.Provider value={contextOpener}>
            <SessionDetailsContent
              session={worktreeSession}
              label="Offline worktree row"
              time=""
              completedUnread={false}
              variant="sheet"
            />
          </PrConsoleOpenerContext.Provider>
        </I18nProvider>,
      );
    });

    const rowLink = container.querySelector<HTMLAnchorElement>(
      '[data-web-shell-session-pr-open-console="42"]',
    );
    expect(rowLink).not.toBeNull();
    act(() => rowLink!.click());
    expect(contextOpener).toHaveBeenCalledWith({
      number: 42,
      url: pr.url,
      workspaceCwd: '/repo/demo',
    });
  });

  it('omits gitSessionId when handing a PR to the right-hand panel from an offline worktree session', () => {
    const openPrLink = vi.fn(() => true);
    const worktreeSession = {
      ...session,
      sessionId: '0c31e4e8-cace-49f5-824c-bc7c902597fd',
      clientCount: 0,
      worktree: { path: '/repo/demo/.qwen/worktrees/bold-pine-e7c34d' },
    } as DaemonSessionSummary;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <PrLinkOpenerContext.Provider value={openPrLink}>
            <SessionDetailsContent
              session={worktreeSession}
              label="Offline worktree row"
              time=""
              completedUnread={false}
              variant="sheet"
            />
          </PrLinkOpenerContext.Provider>
        </I18nProvider>,
      );
    });

    const openPanel = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-open-panel="42"]',
    );
    expect(openPanel).not.toBeNull();
    act(() => openPanel!.click());
    expect(openPrLink).toHaveBeenCalledWith(
      expect.objectContaining({
        prNumber: 42,
        prUrl: pr.url,
        workspaceCwd: '/repo/demo',
      }),
    );
    expect(openPrLink.mock.calls[0]?.[0]).not.toHaveProperty('gitCwd');
    expect(openPrLink.mock.calls[0]?.[0]).not.toHaveProperty('gitSessionId');
  });

  it('renders open-in-panel and refresh as compact icon-xs buttons in desktop popovers while preserving sm buttons in sheets', () => {
    const openPrLink = vi.fn(() => true);
    const onRefreshPr = vi.fn(async () => pr);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <PrLinkOpenerContext.Provider value={openPrLink}>
            <SessionDetailsContent
              session={session}
              label="Popover PR row"
              time=""
              completedUnread={false}
              onOpenPrConsole={vi.fn(() => true)}
              onRefreshPr={onRefreshPr}
              variant="popover"
            />
          </PrLinkOpenerContext.Provider>
        </I18nProvider>,
      );
    });

    const toolsGroup = container.querySelector<HTMLElement>(
      '[data-web-shell-session-pr-tools="42"]',
    );
    expect(toolsGroup).not.toBeNull();
    const popoverOpenPanel = toolsGroup!.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-open-panel="42"]',
    )!;
    const popoverRefresh = toolsGroup!.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-refresh="${pr.url}"]`,
    )!;
    expect(popoverOpenPanel.getAttribute('data-size')).toBe('icon-xs');
    expect(popoverOpenPanel.getAttribute('title')).toContain('#42');
    expect(popoverOpenPanel.querySelector('span')?.className).toBe('sr-only');
    expect(popoverRefresh.getAttribute('data-size')).toBe('icon-xs');
    expect(popoverRefresh.getAttribute('title')).toContain('#42');
    expect(popoverRefresh.querySelector('span')?.className).toBe('sr-only');

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <PrLinkOpenerContext.Provider value={openPrLink}>
            <SessionDetailsContent
              session={session}
              label="Sheet PR row"
              time=""
              completedUnread={false}
              onOpenPrConsole={vi.fn(() => true)}
              onRefreshPr={onRefreshPr}
              variant="sheet"
            />
          </PrLinkOpenerContext.Provider>
        </I18nProvider>,
      );
    });

    const sheetOpenPanel = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-open-panel="42"]',
    )!;
    const sheetRefresh = container.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-refresh="${pr.url}"]`,
    )!;
    expect(sheetOpenPanel.getAttribute('data-size')).toBe('sm');
    expect(sheetOpenPanel.querySelector('span')?.className).toBe(
      'max-sm:sr-only',
    );
    expect(sheetRefresh.getAttribute('data-size')).toBe('sm');
    expect(sheetRefresh.querySelector('span')?.className).toBe(
      'max-sm:sr-only',
    );
  });
});
