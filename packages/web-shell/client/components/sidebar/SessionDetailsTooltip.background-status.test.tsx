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
      statusLabel?: string;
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
            statusLabel={options.statusLabel}
          />
        </I18nProvider>,
      );
    });
  }

  it('uses turn recency when the last user prompt is unavailable', () => {
    renderDetails(
      makeSession({
        recencyAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      }),
      { time: '1m ago' },
    );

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

  it.each(['popover', 'sheet'] as const)(
    'never presents a sort time as chat time in the %s',
    (variant) => {
      renderDetails(
        makeSession({
          sessionId: 'no-time',
          lastUserPromptAt: variant === 'sheet' ? 'invalid' : undefined,
        }),
        { time: '5m ago', variant },
      );
      expect(container!.textContent).not.toMatch(/Last chat|5m ago|Finished/);
      expect(container!.textContent).toContain('Main chat idle');
    },
  );

  it('falls back to turn recency when the prompt timestamp is malformed', () => {
    renderDetails(
      makeSession({
        lastUserPromptAt: 'invalid',
        recencyAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      }),
      { time: '5m ago' },
    );

    expect(
      container!.querySelector('[data-web-shell-session-last-chat-time]')
        ?.textContent,
    ).toBe('Last chat · 2h ago · Main chat idle');
  });

  it('does not add a last-chat row to a session without background tasks', () => {
    renderDetails(
      makeSession({
        hasActivePrompt: true,
        hasRunningBackgroundTasks: false,
        lastUserPromptAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      }),
      { time: '5m ago' },
    );

    expect(
      container!.querySelector('[data-web-shell-session-last-chat-time]'),
    ).toBeNull();
    expect(container!.textContent).not.toContain('Last chat');
    expect(container!.textContent).toContain('5m ago');
  });

  it('omits Main chat idle under a live-starting status override', () => {
    renderDetails(
      makeSession({ hasActivePrompt: false, hasRunningBackgroundTasks: true }),
      { statusLabel: 'Starting…' },
    );

    expect(container!.textContent).toContain('Starting…');
    expect(container!.textContent).toContain('Background tasks running');
    expect(container!.textContent).not.toContain('Main chat idle');
  });

  it.each([
    ['a missing prompt flag', { hasActivePrompt: undefined }, {}],
    [
      'a live-starting status override',
      { hasActivePrompt: false },
      { statusLabel: 'Starting…' },
    ],
  ] as const)(
    'does not append Main chat idle to Last chat for %s',
    (_label, sessionOverrides, detailOptions) => {
      renderDetails(
        makeSession({
          ...sessionOverrides,
          hasRunningBackgroundTasks: true,
          recencyAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
        }),
        { time: '5m ago', ...detailOptions },
      );

      const lastChatRow = container!.querySelector(
        '[data-web-shell-session-last-chat-time]',
      );
      expect(lastChatRow?.textContent).toBe('Last chat · 2h ago');
      expect(
        container!.querySelector('[data-web-shell-session-main-chat-idle]'),
      ).toBeNull();
      expect(container!.textContent).not.toContain('Main chat idle');
    },
  );

  it('keeps waiting and retry precedence in concurrent background sessions', () => {
    renderDetails(
      makeSession({
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
        isWaitingForPermission: true,
      }),
      { variant: 'popover' },
    );

    expect(container!.textContent).toContain(
      'Needs approval · Background tasks running',
    );
    expect(container!.textContent).not.toContain('Main chat running');
    expect(
      container!.querySelector(
        '[data-web-shell-session-details-concurrent-bg]',
      ),
    ).toBeNull();
  });

  it('keeps the retry label with a background suffix in concurrent sessions', () => {
    renderDetails(
      makeSession({
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
        retryStatus: {
          attempt: 1,
          maxRetries: 5,
          statusCode: 429,
          delayMs: 1_000,
          retryAt: Date.now() + 1_000,
        },
      }),
      { variant: 'popover' },
    );

    const status = container!.querySelector(
      '[data-web-shell-session-details-concurrent-bg]',
    );
    expect(status?.textContent).toBe(
      'Retrying (1/5 · 429) · Background tasks running',
    );
    expect(container!.textContent).not.toContain('Main chat running');
    expect(container!.textContent).not.toContain('+BG');
  });

  it('does not infer an idle main chat from a missing prompt flag', () => {
    renderDetails(makeSession({ hasActivePrompt: undefined }));
    expect(container!.textContent).toContain('Background tasks running');
    expect(container!.textContent).not.toMatch(/Main chat|Finished|Last chat/);
  });

  it('names both activities once without a redundant badge', () => {
    renderDetails(
      makeSession({
        hasActivePrompt: true,
        lastUserPromptAt: new Date(Date.now() - 60_000).toISOString(),
      }),
      { time: '1m ago' },
    );

    const lastChatRow = container!.querySelector(
      '[data-web-shell-session-last-chat-time]',
    );
    expect(lastChatRow?.textContent).toBe('Last chat · 1 min ago');
    expect(
      container!.querySelector('[data-web-shell-session-details-concurrent-bg]')
        ?.textContent,
    ).toBe('Main chat running · Background tasks running');
    expect(container!.textContent).not.toMatch(/\+BG|Main chat idle/);
  });

  it('omits Main chat idle when a background-only session is waiting for approval', () => {
    renderDetails(
      makeSession({
        hasActivePrompt: false,
        hasRunningBackgroundTasks: true,
        isWaitingForPermission: true,
        recencyAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      }),
      { time: '5m ago' },
    );

    const lastChatRow = container!.querySelector(
      '[data-web-shell-session-last-chat-time]',
    );
    expect(lastChatRow?.textContent).toBe('Last chat · 5 min ago');
    expect(lastChatRow?.textContent).not.toContain('Main chat idle');
    expect(
      container!.querySelector('[data-web-shell-session-main-chat-idle]'),
    ).toBeNull();
  });
});
