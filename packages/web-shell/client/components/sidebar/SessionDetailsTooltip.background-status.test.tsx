// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { SessionDetailsContent } from './SessionDetailsTooltip';

function makeSession(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: 'db75c571-ac8c-4965-9320-6b3f4247d8de',
    workspaceCwd: '/home/shaojin.wensj/git/qwen-code',
    displayName: 'Watch PR #20346',
    hasActivePrompt: false,
    hasRunningBackgroundTasks: true,
    activeWorkState: 'active',
    ...overrides,
  };
}

describe('SessionDetailsContent background status and time-basis split', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  function renderDetails(
    session: DaemonSessionSummary,
    options: {
      time?: string;
      variant?: 'popover' | 'sheet';
      language?: WebShellLanguage;
    } = {},
  ) {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() => {
      root!.render(
        <I18nProvider language={options.language ?? 'en'}>
          <SessionDetailsContent
            session={session}
            label={session.displayName ?? session.sessionId}
            time={options.time ?? ''}
            completedUnread={false}
            variant={options.variant ?? 'popover'}
          />
        </I18nProvider>,
      );
    });
  }

  it('separates last chat time from background running status in background-only sessions', () => {
    renderDetails(makeSession(), { time: '2h ago' });

    const lastChatRow = container!.querySelector(
      '[data-web-shell-session-last-chat-time]',
    );
    expect(lastChatRow?.textContent).toBe(
      'Last chat · 2h ago · Main chat idle',
    );
    expect(container!.textContent).toContain('Background tasks running');
    expect(container!.textContent).not.toContain('Running');
    // Header does not duplicate ambiguous raw relative time when split row is active.
    expect(
      container!.querySelector('[class*="sessionDetailsTime"]'),
    ).toBeNull();
  });

  it('prefers semantic last chat timestamp over the sidebar sort time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
    renderDetails(
      makeSession({
        lastUserPromptAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
        recencyAt: new Date(Date.now() - 3_600_000).toISOString(),
      }),
      { time: '2026-12-01' },
    );

    const lastChatRow = container!.querySelector(
      '[data-web-shell-session-last-chat-time]',
    );
    expect(lastChatRow?.textContent).toBe(
      'Last chat · 2h ago · Main chat idle',
    );
    expect(container!.textContent).not.toContain('2026-12-01');
  });

  it('resolves last chat time from lastUserPromptAt/recencyAt in zh-CN when formatted time is omitted', () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
    renderDetails(
      makeSession({
        lastUserPromptAt: twoHoursAgo,
        recencyAt: new Date(Date.now() - 3_600_000).toISOString(),
      }),
      { time: '', variant: 'sheet', language: 'zh-CN' },
    );

    const lastChatRow = container!.querySelector(
      '[data-web-shell-session-last-chat-time]',
    );
    expect(lastChatRow?.textContent).toContain('上次对话 ·');
    expect(lastChatRow?.textContent).toContain('主对话空闲');
    expect(container!.textContent).toContain('后台任务执行中');
  });

  it('preserves background indicator badge alongside active prompt status in concurrent-background sessions', () => {
    renderDetails(
      makeSession({
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
      }),
      { time: '1m ago' },
    );

    const lastChatRow = container!.querySelector(
      '[data-web-shell-session-last-chat-time]',
    );
    expect(lastChatRow?.textContent).toBe('Last chat · 1m ago');
    expect(container!.textContent).toContain(
      'Running · Background tasks running',
    );
    const concurrentBadge = container!.querySelector(
      '[data-web-shell-session-details-concurrent-bg]',
    );
    expect(concurrentBadge?.textContent).toContain('+BG');
  });

  it('omits Main chat idle when a background-only session is waiting for approval', () => {
    renderDetails(
      makeSession({
        hasActivePrompt: false,
        hasRunningBackgroundTasks: true,
        isWaitingForPermission: true,
      }),
      { time: '5m ago' },
    );

    const lastChatRow = container!.querySelector(
      '[data-web-shell-session-last-chat-time]',
    );
    expect(lastChatRow?.textContent).toBe('Last chat · 5m ago');
    expect(lastChatRow?.textContent).not.toContain('Main chat idle');
    expect(
      container!.querySelector('[data-web-shell-session-main-chat-idle]'),
    ).toBeNull();
  });
});
