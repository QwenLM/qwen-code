// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import { prMessages } from './pr-messages';
import {
  dismissPrSuggestion,
  isPrSuggestionDismissed,
  resetPrSuggestionDismissForTests,
} from './pr-suggestion-dismiss';
import { PrSuggestionBar, type PrSuggestionBarAction } from './PrSuggestionBar';
import { useStatusTail } from './StatusTail';

afterEach(() => {
  resetPrAttentionAckForTests();
  resetPrSuggestionDismissForTests();
});

const text = prMessages.en;

function makeActions(
  kinds: Array<'conflict' | 'analyze' | 'deep' | 'comment' | 'behind'>,
): PrSuggestionBarAction[] {
  return kinds.map((kind) => ({
    kind,
    label: text.labels[kind],
    shortLabel: text.shortLabels[kind],
    prompt: `PROMPT:${kind}`,
  }));
}

describe('PrSuggestionBar', () => {
  it('renders single-action modes (comment / analyze / behind) without fix dropdown or watch button', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      for (const kind of ['comment', 'analyze', 'behind'] as const) {
        const onFill = vi.fn(() => true);
        const onDismiss = vi.fn();
        act(() => {
          root.render(
            <PrSuggestionBar
              prNumber={77}
              reasonSummary={kind}
              stale={false}
              text={text}
              actions={makeActions([kind])}
              onFill={onFill}
              onDismiss={onDismiss}
            />,
          );
        });
        expect(
          host.querySelector(`[data-web-shell-pr-suggestion-action="${kind}"]`),
        ).not.toBeNull();
        expect(
          host.querySelector('[data-web-shell-pr-suggestion-more]'),
        ).toBeNull();
        expect(
          host.querySelector('[data-web-shell-pr-suggestion-watch]'),
        ).toBeNull();
        act(() => {
          host
            .querySelector<HTMLButtonElement>(
              `[data-web-shell-pr-suggestion-action="${kind}"]`,
            )!
            .click();
        });
        expect(onFill).toHaveBeenCalledWith(
          expect.objectContaining({ kind, prompt: `PROMPT:${kind}` }),
        );
      }
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('prevents double Watch dispatch while in flight and displays inline error on failure', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let resolveWatch!: (value: string | undefined) => void;
    const onWatch = vi.fn(
      () =>
        new Promise<string | undefined>((resolve) => {
          resolveWatch = resolve;
        }),
    );
    try {
      act(() => {
        root.render(
          <PrSuggestionBar
            prNumber={88}
            reasonSummary="CI failed"
            stale={false}
            text={text}
            actions={makeActions(['conflict', 'analyze', 'deep'])}
            onFill={vi.fn(() => true)}
            onWatch={onWatch}
            onDismiss={vi.fn()}
          />,
        );
      });
      const watchBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-watch]',
      )!;
      act(() => {
        watchBtn.click();
        watchBtn.click();
      });
      expect(onWatch).toHaveBeenCalledOnce();
      expect(watchBtn.disabled).toBe(true);
      expect(watchBtn.textContent).toContain(text.bar.startingWatch);

      await act(async () => {
        resolveWatch('Fleet paused');
        await Promise.resolve();
      });
      expect(watchBtn.disabled).toBe(false);
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-watch-error]')
          ?.textContent,
      ).toBe('Fleet paused');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('opens read-only PR details sheet from summary button and suppresses bar for locally-started watches', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    const root = createRoot(host);
    const now = Date.parse('2026-12-20T05:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const pr = {
      number: 55,
      url: 'https://github.com/test/repo/pull/55',
      state: 'open' as const,
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'a'.repeat(40),
        checks: 'failing' as const,
        failingChecks: ['Unit tests'],
      },
    };
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const markLocallyStarted = vi.fn();
    const emptyLists = new Map([
      ['', { available: true as const, root: '/repo', watches: [] }],
    ]);

    function Probe({
      locallyStarted,
    }: {
      locallyStarted?: ReadonlySet<string>;
    }) {
      const watch = {
        loaded: true,
        lists: emptyLists,
        watchIndex: indexAutofixPrWatches(emptyLists),
        error: null,
        reload: vi.fn(),
        locallyStartedPrKeys: locallyStarted,
        markLocallyStarted,
        canStartInWorkspace: vi.fn(() => true),
        startInNewSession: vi.fn(),
        startInSession,
        openWatch: vi.fn(),
      };
      const { leadingTail, prBar } = useStatusTail({
        language: 'en',
        workspaceCwd: '/repo',
        connection: { sessionId: 's1', workspaceCwd: '/repo' },
        summary: { sessionId: 's1', workspaceCwd: '/repo', prs: [pr] },
        primary: true,
        idle: true,
        showTasks: false,
        workspaceSettingsState: { status: { settings: [] } },
        leading: null,
        sessionKey: 's1',
        blocked: false,
        empty: true,
        editorRef: { current: { getText: () => '', insertText: vi.fn() } },
        expand: vi.fn(),
        onGit: vi.fn(),
        prOptions: {
          watch,
          fill: vi.fn(() => true),
          submit: vi.fn(() => true),
          clear: vi.fn(),
        },
      });
      return (
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            {leadingTail}
            {prBar}
          </WebShellPortalRootContext.Provider>
        </I18nProvider>
      );
    }

    try {
      act(() => root.render(<Probe />));
      const summaryBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-summary]',
      )!;
      expect(summaryBtn.textContent).toContain('#55');
      expect(summaryBtn.textContent).toContain('CI failed');

      // Clicking summary opens read-only SessionActionSheet details dialog.
      act(() => summaryBtn.click());
      expect(
        portalRoot.querySelector('[role="dialog"]')?.textContent,
      ).toContain('#55');

      // Watch button falls back to startInSession when fleet is absent.
      const watchBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-watch]',
      )!;
      await act(async () => {
        watchBtn.click();
      });
      expect(startInSession).toHaveBeenCalledOnce();
      expect(markLocallyStarted).toHaveBeenCalledOnce();

      // Once locallyStartedPrKeys records the PR, the bar hides cleanly.
      act(() =>
        root.render(
          <Probe locallyStarted={new Set(['github.com/test/repo#55'])} />,
        ),
      );
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
      portalRoot.remove();
      vi.useRealTimers();
    }
  });
});

describe('pr-suggestion-dismiss store', () => {
  it('persists dismissal by owner and fingerprint and handles storage failures safely', () => {
    dismissPrSuggestion('owner-a', 'fp-1');
    expect(isPrSuggestionDismissed('owner-a', 'fp-1')).toBe(true);
    expect(isPrSuggestionDismissed('owner-a', 'fp-2')).toBe(false);
    expect(isPrSuggestionDismissed('owner-b', 'fp-1')).toBe(false);

    // Cross-tab storage event invalidates cache and reloads from localStorage.
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'qwen.webShell.prSuggestionDismiss.v1',
      }),
    );
    expect(isPrSuggestionDismissed('owner-a', 'fp-1')).toBe(true);

    // Corrupted JSON does not crash and resets cleanly.
    localStorage.setItem('qwen.webShell.prSuggestionDismiss.v1', '{broken');
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'qwen.webShell.prSuggestionDismiss.v1',
      }),
    );
    expect(isPrSuggestionDismissed('owner-a', 'fp-1')).toBe(false);

    // Quota error falls back to in-memory storage.
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
    try {
      dismissPrSuggestion('owner-q', 'fp-q');
      expect(isPrSuggestionDismissed('owner-q', 'fp-q')).toBe(true);
    } finally {
      setItemSpy.mockRestore();
    }
  });
});
