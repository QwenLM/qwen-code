// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import { useAutofixPrFleet } from '../autofixPr/use-autofix-pr-fleet';
import type {
  AutofixPrStartClient,
  StartWatchRestResult,
} from '../autofixPr/autofix-pr-start-client';
import { ComposerTaskChips } from '../ComposerTaskChips';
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

  it('shows the blocked message for synchronous fill failures', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onFill = vi.fn(() => false);
    try {
      act(() => {
        root.render(
          <PrSuggestionBar
            prNumber={77}
            reasonSummary="conflict"
            stale={false}
            text={text}
            actions={makeActions(['conflict'])}
            onFill={onFill}
            onDismiss={vi.fn()}
          />,
        );
      });
      const fillButton = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="conflict"]',
      )!;
      act(() => fillButton.click());
      expect(onFill).toHaveBeenCalledOnce();
      expect(host.textContent).toContain(text.bar.fillBlocked);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('waits for an async fill result before showing the blocked message', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let resolveFill!: (filled: boolean) => void;
    const onFill = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFill = resolve;
        }),
    );
    try {
      act(() => {
        root.render(
          <PrSuggestionBar
            prNumber={77}
            reasonSummary="conflict"
            stale={false}
            text={text}
            actions={makeActions(['conflict'])}
            onFill={onFill}
            onDismiss={vi.fn()}
          />,
        );
      });
      const fillButton = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="conflict"]',
      )!;
      act(() => {
        fillButton.click();
        fillButton.click();
      });
      expect(onFill).toHaveBeenCalledOnce();
      expect(fillButton.disabled).toBe(true);
      expect(host.textContent).not.toContain(text.bar.fillBlocked);

      await act(async () => {
        resolveFill(false);
        await Promise.resolve();
      });
      expect(host.textContent).toContain(text.bar.fillBlocked);
      expect(fillButton.disabled).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('clears in-flight state and shows the blocked message when an async fill rejects', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let rejectFill!: (error: Error) => void;
    const onFill = vi.fn(
      () =>
        new Promise<boolean>((_resolve, reject) => {
          rejectFill = reject;
        }),
    );
    try {
      act(() => {
        root.render(
          <PrSuggestionBar
            prNumber={77}
            reasonSummary="conflict"
            stale={false}
            text={text}
            actions={makeActions(['conflict'])}
            onFill={onFill}
            onDismiss={vi.fn()}
          />,
        );
      });
      const fillButton = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="conflict"]',
      )!;
      act(() => fillButton.click());
      expect(fillButton.disabled).toBe(true);

      await act(async () => {
        rejectFill(new Error('offline'));
        await Promise.resolve();
      });
      expect(host.textContent).toContain(text.bar.fillBlocked);
      expect(fillButton.disabled).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('ignores a late async fill resolution after unmount', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let resolveFill!: (filled: boolean) => void;
    const onFill = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFill = resolve;
        }),
    );
    try {
      act(() => {
        root.render(
          <PrSuggestionBar
            prNumber={77}
            reasonSummary="conflict"
            stale={false}
            text={text}
            actions={makeActions(['conflict'])}
            onFill={onFill}
            onDismiss={vi.fn()}
          />,
        );
      });
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="conflict"]',
          )!
          .click(),
      );
      act(() => root.unmount());
      await act(async () => {
        resolveFill(true);
        await Promise.resolve();
      });
      expect(onFill).toHaveBeenCalledOnce();
    } finally {
      host.remove();
    }
  });

  it('ignores a late async fill failure after switching to another PR', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let resolveFill!: (filled: boolean) => void;
    const onFill = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFill = resolve;
        }),
    );
    try {
      act(() => {
        root.render(
          <PrSuggestionBar
            prNumber={77}
            reasonSummary="conflict"
            stale={false}
            text={text}
            actions={makeActions(['conflict'])}
            onFill={onFill}
            onDismiss={vi.fn()}
          />,
        );
      });
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="conflict"]',
          )!
          .click(),
      );
      expect(onFill).toHaveBeenCalledOnce();
      act(() => {
        root.render(
          <PrSuggestionBar
            prNumber={78}
            reasonSummary="conflict"
            stale={false}
            text={text}
            actions={makeActions(['conflict'])}
            onFill={onFill}
            onDismiss={vi.fn()}
          />,
        );
      });

      await act(async () => {
        resolveFill(false);
        await Promise.resolve();
      });
      expect(host.textContent).not.toContain(text.bar.fillBlocked);
      expect(
        host.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestion-action="conflict"]',
        )?.disabled,
      ).toBe(false);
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

  it('falls back to other PRs in the same session when one PR is dismissed, keeping header details and review intents intact', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const now = Date.parse('2026-12-20T05:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const pr11Passing: DaemonSessionPrInfo = {
      number: 11,
      url: 'https://github.com/test/repo/pull/11',
      state: 'open',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'a'.repeat(40),
        checks: 'passing',
      },
    };
    const pr11Failing: DaemonSessionPrInfo = {
      ...pr11Passing,
      activity: {
        ...pr11Passing.activity!,
        checks: 'failing',
        failingChecks: ['Unit'],
      },
    };
    const pr12Failing: DaemonSessionPrInfo = {
      number: 12,
      url: 'https://github.com/test/repo/pull/12',
      state: 'open',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'b'.repeat(40),
        checks: 'failing',
        failingChecks: ['Lint'],
      },
    };

    function Probe({ prs }: { prs: DaemonSessionPrInfo[] }) {
      const { intents, prBar, prDetails } = useStatusTail({
        language: 'en',
        workspaceCwd: '/repo',
        connection: { sessionId: 's1', workspaceCwd: '/repo' },
        summary: { sessionId: 's1', workspaceCwd: '/repo', prs },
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
          watch: null,
          fill: vi.fn(() => true),
          submit: vi.fn(() => true),
          clear: vi.fn(),
        },
      });
      return (
        <I18nProvider language="en">
          <div data-bar>{prBar}</div>
          <div data-details>{prDetails}</div>
          <div data-intents>
            <ComposerTaskChips
              tasks={[]}
              includeAgents
              onSelectTask={vi.fn()}
              intents={intents}
            />
          </div>
        </I18nProvider>
      );
    }

    try {
      act(() => root.render(<Probe prs={[pr11Passing, pr12Failing]} />));
      expect(
        host
          .querySelector('[data-web-shell-pr-suggestion-bar]')
          ?.getAttribute('data-pr-number'),
      ).toBe('12');

      // Dismiss #12 -> bar hides, header details for #12 remain, no fallback intent for #12.
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-dismiss]',
          )!
          .click(),
      );
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();
      expect(host.querySelector('[data-details]')?.textContent).toContain(
        'PR #12',
      );
      expect(host.querySelector('[data-intents]')?.textContent).toBe('');

      // #11 transitions from passing to failing -> #11 bar appears immediately while #12 stays dismissed.
      act(() => root.render(<Probe prs={[pr11Failing, pr12Failing]} />));
      expect(
        host
          .querySelector('[data-web-shell-pr-suggestion-bar]')
          ?.getAttribute('data-pr-number'),
      ).toBe('11');
      expect(host.querySelector('[data-details]')?.textContent).toContain(
        'PR #12',
      );

      // If #11 is a review-only PR (skipped by PrSuggestions), its status intent still surfaces when #12 is dismissed.
      const pr11ReviewFailing: DaemonSessionPrInfo = {
        ...pr11Failing,
        source: 'review',
      };
      act(() => root.render(<Probe prs={[pr11ReviewFailing, pr12Failing]} />));
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();
      expect(host.querySelector('[data-intents]')?.textContent).toContain(
        '#11',
      );
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });

  it('offers Resume watch for a recoverable idle watch in the same session, while suppressing other-session idle watches', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const now = Date.parse('2026-12-20T05:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const pr: DaemonSessionPrInfo = {
      number: 12,
      url: 'https://github.com/test/repo/pull/12',
      state: 'open',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'a'.repeat(40),
        checks: 'failing',
        failingChecks: ['Build'],
      },
    };
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const markLocallyStarted = vi.fn();

    function makeIdleWatch(sessionOwner: string) {
      const lists = new Map([
        [
          '',
          {
            available: true as const,
            root: '/repo',
            watches: [
              {
                pr: 12,
                repo: 'test/repo',
                host: 'github.com',
                url: pr.url,
                headRefName: 'feature',
                headSha: 'a'.repeat(40),
                pushes: 0,
                maxPushes: 10,
                session: sessionOwner,
                preparedAt: observedAt,
                lastCheck: observedAt,
                checkedRecently: false,
                lastRound: observedAt,
                stopped: null,
                ended: null,
                needsHuman: [],
                worktreeExists: true,
                fix: null,
                watch: {
                  every: 2,
                  reply: true,
                  instructions: '',
                  task: 'feedc0ffee12',
                },
              },
            ],
          },
        ],
      ]);
      return {
        loaded: true,
        lists,
        watchIndex: indexAutofixPrWatches(lists),
        error: null,
        reload: vi.fn(),
        markLocallyStarted,
        canStartInWorkspace: vi.fn(() => true),
        startInNewSession: vi.fn(),
        startInSession,
        openWatch: vi.fn(),
      };
    }

    function Probe({ sessionOwner }: { sessionOwner: string }) {
      const { prBar } = useStatusTail({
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
          watch: makeIdleWatch(sessionOwner),
          fill: vi.fn(() => true),
          submit: vi.fn(() => true),
          clear: vi.fn(),
        },
      });
      return <I18nProvider language="en">{prBar}</I18nProvider>;
    }

    try {
      // Another session's idle watch remains suppressed.
      act(() => root.render(<Probe sessionOwner="other-session" />));
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();

      // Same session's recoverable idle watch surfaces Resume watch and dispatches resume command.
      act(() => root.render(<Probe sessionOwner="s1" />));
      const watchBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-watch]',
      )!;
      expect(watchBtn).not.toBeNull();
      expect(watchBtn.textContent).toContain(text.bar.resumeWatch);

      await act(async () => {
        watchBtn.click();
      });
      expect(startInSession).toHaveBeenCalledOnce();
      expect(startInSession.mock.calls[0]![0]).toMatchObject({
        prompt: '/autofix-pr resume 12',
        sessionId: 's1',
        workspaceCwd: '/repo',
      });
      expect(markLocallyStarted).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });

  it('does not revive a dismissed PR in status intents while another PR shows the bar (binding order [#11 failing, #12 passing])', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const now = Date.parse('2026-12-20T05:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const pr11Failing: DaemonSessionPrInfo = {
      number: 11,
      url: 'https://github.com/test/repo/pull/11',
      state: 'open',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'a'.repeat(40),
        checks: 'failing',
        failingChecks: ['Unit'],
      },
    };
    const pr12Passing: DaemonSessionPrInfo = {
      number: 12,
      url: 'https://github.com/test/repo/pull/12',
      state: 'open',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'b'.repeat(40),
        checks: 'passing',
      },
    };
    const pr12Failing: DaemonSessionPrInfo = {
      ...pr12Passing,
      activity: {
        ...pr12Passing.activity!,
        checks: 'failing',
        failingChecks: ['Lint'],
      },
    };

    function Probe({ prs }: { prs: DaemonSessionPrInfo[] }) {
      const { intents, prBar, prDetails } = useStatusTail({
        language: 'en',
        workspaceCwd: '/repo',
        connection: { sessionId: 's1', workspaceCwd: '/repo' },
        summary: { sessionId: 's1', workspaceCwd: '/repo', prs },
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
          watch: null,
          fill: vi.fn(() => true),
          submit: vi.fn(() => true),
          clear: vi.fn(),
        },
      });
      return (
        <I18nProvider language="en">
          <div data-bar>{prBar}</div>
          <div data-details>{prDetails}</div>
          <div data-intents>
            <ComposerTaskChips
              tasks={[]}
              includeAgents
              onSelectTask={vi.fn()}
              intents={intents}
            />
          </div>
        </I18nProvider>
      );
    }

    try {
      act(() => root.render(<Probe prs={[pr11Failing, pr12Passing]} />));
      expect(
        host
          .querySelector('[data-web-shell-pr-suggestion-bar]')
          ?.getAttribute('data-pr-number'),
      ).toBe('11');

      // Dismiss #11 (earlier-bound PR).
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-dismiss]',
          )!
          .click(),
      );
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();

      // #12 now fails: its bar appears, and dismissed #11 must NOT resurface as a status button.
      act(() => root.render(<Probe prs={[pr11Failing, pr12Failing]} />));
      expect(
        host
          .querySelector('[data-web-shell-pr-suggestion-bar]')
          ?.getAttribute('data-pr-number'),
      ).toBe('12');
      expect(host.querySelector('[data-intents]')?.textContent).toBe('');
      expect(host.querySelector('[data-intents]')?.textContent).not.toContain(
        '#11',
      );
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });

  it('disables Resume watch in Strict mode and dispatches neither legacy resume nor a new watch start', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const now = Date.parse('2026-12-20T05:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const pr: DaemonSessionPrInfo = {
      number: 12,
      url: 'https://github.com/test/repo/pull/12',
      state: 'open',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'a'.repeat(40),
        checks: 'failing',
        failingChecks: ['Build'],
      },
    };
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const startWatchNonPreemptive = vi.fn().mockResolvedValue({
      ok: true,
      transport: 'rest' as const,
    });
    const markLocallyStarted = vi.fn();

    function makeStrictIdleWatch(strict: boolean) {
      const lists = new Map([
        [
          '',
          {
            available: true as const,
            root: '/repo',
            watches: [
              {
                pr: 12,
                repo: 'test/repo',
                host: 'github.com',
                url: pr.url,
                headRefName: 'feature',
                headSha: 'a'.repeat(40),
                pushes: 0,
                maxPushes: 10,
                session: 's1',
                preparedAt: observedAt,
                lastCheck: observedAt,
                checkedRecently: false,
                lastRound: observedAt,
                stopped: null,
                ended: null,
                needsHuman: [],
                worktreeExists: true,
                fix: null,
                watch: {
                  every: 2,
                  reply: true,
                  instructions: '',
                  task: 'feedc0ffee12',
                },
              },
            ],
          },
        ],
      ]);
      return {
        loaded: true,
        lists,
        watchIndex: indexAutofixPrWatches(lists),
        error: null,
        reload: vi.fn(),
        markLocallyStarted,
        canStartInWorkspace: vi.fn(() => true),
        startInNewSession: vi.fn(),
        startInSession,
        openWatch: vi.fn(),
        fleet: {
          preferences: {
            mode: 'auto' as const,
            auditOnStart: false,
            strict,
          },
          setMode: vi.fn(),
          setAuditOnStart: vi.fn(),
          setStrict: vi.fn(),
          snapshot: null,
          fleetApiAvailable: true,
          fleetMutationAvailable: true,
          directStartAvailable: true,
          pendingPrKeys: new Set<string>(),
          admittedPrKeys: new Set<string>(),
          queuedPrKeys: new Set<string>(),
          busyAction: null,
          batchProgress: null,
          lastNotice: null,
          clearNotice: vi.fn(),
          startWatchNonPreemptive,
          startBatchWatch: vi.fn(),
          pauseFleet: vi.fn(),
          resumeFleet: vi.fn(),
          reloadFleet: vi.fn(),
        },
      };
    }

    function Probe({ strict }: { strict: boolean }) {
      const { prBar } = useStatusTail({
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
          watch: makeStrictIdleWatch(strict),
          fill: vi.fn(() => true),
          submit: vi.fn(() => true),
          clear: vi.fn(),
        },
      });
      return <I18nProvider language="en">{prBar}</I18nProvider>;
    }

    try {
      act(() => root.render(<Probe strict />));
      const watchBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-watch]',
      )!;
      expect(watchBtn).not.toBeNull();
      expect(watchBtn.disabled).toBe(true);
      expect(watchBtn.getAttribute('title')).toBe(text.bar.resumeUnavailable);
      expect(watchBtn.getAttribute('data-watch-unavailable')).toBe('true');
      expect(watchBtn.textContent).toContain(text.bar.resumeWatch);
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-watch-unavailable]')
          ?.textContent,
      ).toBe(text.bar.resumeUnavailable);
      await act(async () => {
        watchBtn.click();
      });
      expect(startInSession).not.toHaveBeenCalled();
      expect(startWatchNonPreemptive).not.toHaveBeenCalled();

      // Turning Strict off restores the working Resume command path.
      act(() => root.render(<Probe strict={false} />));
      const resumedBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-watch]',
      )!;
      expect(resumedBtn.disabled).toBe(false);
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-watch-unavailable]'),
      ).toBeNull();
      await act(async () => {
        resumedBtn.click();
      });
      expect(startInSession).toHaveBeenCalledOnce();
      expect(startInSession.mock.calls[0]![0]).toMatchObject({
        prompt: '/autofix-pr resume 12',
        sessionId: 's1',
        workspaceCwd: '/repo',
      });
      expect(startWatchNonPreemptive).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });

  it('keeps the bar mounted while real fleet pendingPrKeys updates and surfaces HTTP 409 errors', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const now = Date.parse('2026-12-20T05:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const pr: DaemonSessionPrInfo = {
      number: 409,
      url: 'https://github.com/test/repo/pull/409',
      state: 'open',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'a'.repeat(40),
        mergeable: 'conflicting',
      },
    };
    let resolveStart!: (result: StartWatchRestResult) => void;
    const startWatch = vi.fn(
      () =>
        new Promise<StartWatchRestResult>((resolve) => {
          resolveStart = resolve;
        }),
    );
    const startClient: AutofixPrStartClient = {
      startWatch,
      getFleet: vi.fn().mockResolvedValue({
        supported: true,
        snapshot: {
          v: 1,
          paused: false,
          maxConcurrent: 4,
          activeCount: 0,
          queuedCount: 0,
          items: [],
          updatedAt: observedAt,
        },
      }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const emptyLists = new Map([
      ['', { available: true as const, root: '/repo', watches: [] }],
    ]);

    function Probe({ pr }: { pr: DaemonSessionPrInfo }) {
      const fleet = useAutofixPrFleet({
        enabled: true,
        activeView: false,
        startClient,
        workspaces: [{ id: 'primary', cwd: '/repo', primary: true }],
        fallbackPrimaryCwd: '/repo',
        reloadWatches: vi.fn().mockResolvedValue(undefined),
        fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
        fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
      });
      const watch = {
        loaded: true,
        lists: emptyLists,
        watchIndex: indexAutofixPrWatches(emptyLists),
        error: null,
        reload: vi.fn(),
        canStartInWorkspace: vi.fn(() => true),
        startInNewSession: vi.fn(),
        startInSession: vi.fn(),
        openWatch: vi.fn(),
        fleet,
      };
      const { prBar } = useStatusTail({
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
      return <I18nProvider language="en">{prBar}</I18nProvider>;
    }

    try {
      await act(async () => {
        root.render(<Probe pr={pr} />);
        await Promise.resolve();
      });
      const watchBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-watch]',
      )!;
      expect(watchBtn).not.toBeNull();

      // Clicking triggers real useAutofixPrFleet pendingPrKeys; bar must stay mounted and disabled.
      act(() => {
        watchBtn.click();
        watchBtn.click();
      });
      expect(startWatch).toHaveBeenCalledOnce();
      const barWhilePending = host.querySelector(
        '[data-web-shell-pr-suggestion-bar]',
      );
      expect(barWhilePending).not.toBeNull();
      const btnWhilePending = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-watch]',
      )!;
      expect(btnWhilePending.disabled).toBe(true);
      expect(btnWhilePending.textContent).toContain(text.bar.startingWatch);

      // Resolving with HTTP 409 re-enables the button and displays the error alert visibly.
      await act(async () => {
        resolveStart({
          ok: false,
          unsupported: false,
          status: 409,
          error: 'Watch already held by another workspace',
        });
        await Promise.resolve();
      });
      expect(
        host.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestion-watch]',
        )!.disabled,
      ).toBe(false);
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-watch-error]')
          ?.textContent,
      ).toBe('Watch already held by another workspace');

      // Re-rendering the same state keeps the visible error.
      act(() => root.render(<Probe pr={pr} />));
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-watch-error]')
          ?.textContent,
      ).toBe('Watch already held by another workspace');

      // CI recovers -> bar disappears -> stale error must be cleared.
      const passingPr: DaemonSessionPrInfo = {
        ...pr,
        activity: {
          ...pr.activity!,
          mergeable: 'mergeable',
          checks: 'passing',
        },
      };
      act(() => root.render(<Probe pr={passingPr} />));
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();

      // CI fails again with the same fingerprint -> old 409 must NOT revive.
      act(() => root.render(<Probe pr={pr} />));
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).not.toBeNull();
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-watch-error]'),
      ).toBeNull();
      expect(startWatch).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });

  it('does not revive a dismissed CI suggestion on a filtered bot comment, but revives on a human comment', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const now = Date.parse('2026-12-20T05:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const basePr: DaemonSessionPrInfo = {
      number: 12,
      url: 'https://github.com/test/repo/pull/12',
      state: 'open',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'a'.repeat(40),
        checks: 'failing',
        failingChecks: ['Lint'],
      },
    };

    function Probe({ pr }: { pr: DaemonSessionPrInfo }) {
      const { prBar } = useStatusTail({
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
          watch: null,
          fill: vi.fn(() => true),
          submit: vi.fn(() => true),
          clear: vi.fn(),
        },
      });
      return <I18nProvider language="en">{prBar}</I18nProvider>;
    }

    try {
      act(() => root.render(<Probe pr={basePr} />));
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-dismiss]',
          )!
          .click(),
      );
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();

      // A new filtered bot comment with unchanged head/CI must NOT revive the dismissed bar.
      const later = new Date(now + 10_000).toISOString();
      vi.setSystemTime(now + 10_000);
      act(() =>
        root.render(
          <Probe
            pr={{
              ...basePr,
              activity: {
                ...basePr.activity!,
                observedAt: later,
                commentsObservedAt: later,
                latestComment: {
                  id: 'bot-comment-1',
                  createdAt: later,
                  author: 'github-actions[bot]',
                  excerpt: 'Build summary updated',
                },
              },
            }}
          />,
        ),
      );
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();

      // A genuine new human comment revives the bar.
      const evenLater = new Date(now + 20_000).toISOString();
      vi.setSystemTime(now + 20_000);
      act(() =>
        root.render(
          <Probe
            pr={{
              ...basePr,
              activity: {
                ...basePr.activity!,
                observedAt: evenLater,
                commentsObservedAt: evenLater,
                latestComment: {
                  id: 'human-comment-1',
                  createdAt: evenLater,
                  author: 'alice',
                  excerpt: 'Please check the fallback path',
                },
              },
            }}
          />,
        ),
      );
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });

  it('renders localized conflictSummary metadata and blocks duplicate fix clicks while resolvingConflict', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const q = <T extends HTMLElement>(s: string) => host.querySelector<T>(s);
    const onFill = vi.fn(() => true);
    const onDismiss = vi.fn();
    const onInspect = vi.fn();
    try {
      act(() =>
        root.render(
          <PrSuggestionBar
            prNumber={21894}
            reasonSummary={prMessages['zh-CN'].reasons.conflict}
            stale={false}
            text={prMessages['zh-CN']}
            conflictSummary={{
              conflictingFileCount: 2,
              behindCount: 404,
              shallowUnrelatedHistories: true,
            }}
            resolvingConflict
            actions={makeActions(['conflict', 'analyze', 'deep'])}
            onFill={onFill}
            onInspect={onInspect}
            onDismiss={onDismiss}
          />,
        ),
      );
      const bar = q('[data-web-shell-pr-suggestion-bar]')!;
      expect(bar.getAttribute('data-resolving-conflict')).toBe('true');
      expect(bar.getAttribute('aria-busy')).toBe('true');
      const meta = q('[data-web-shell-pr-suggestion-conflict-summary]')!;
      expect(meta.textContent).toBe('2 文件 · 落后 404 · 浅克隆');
      expect(meta.className).toContain('tabular-nums');
      const fixBtn = q<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="conflict"]',
      )!;
      expect(fixBtn.disabled).toBe(true);
      expect(
        q<HTMLButtonElement>('[data-web-shell-pr-suggestion-more]')!.disabled,
      ).toBe(true);
      expect(fixBtn.textContent).toContain('处理中…');
      expect(
        host.querySelectorAll('[data-web-shell-pr-suggestion-resolving]'),
      ).toHaveLength(1);
      act(() => {
        fixBtn.click();
        q<HTMLButtonElement>('[data-web-shell-pr-suggestion-summary]')!.click();
        q<HTMLButtonElement>('[data-web-shell-pr-suggestion-dismiss]')!.click();
      });
      expect(onFill).not.toHaveBeenCalled();
      expect(onInspect).toHaveBeenCalledOnce();
      expect(onDismiss).toHaveBeenCalledOnce();
      act(() =>
        root.render(
          <PrSuggestionBar
            prNumber={21894}
            reasonSummary={text.reasons.conflict}
            stale={false}
            text={text}
            conflictSummary={{ conflictingFileCount: 0, behindCount: 0 }}
            resolvingConflict
            actions={makeActions(['analyze'])}
            onFill={onFill}
            onDismiss={onDismiss}
          />,
        ),
      );
      expect(q('[data-web-shell-pr-suggestion-conflict-summary]')).toBeNull();
      expect(
        q('[data-web-shell-pr-suggestion-resolving]')?.textContent,
      ).toContain('Resolving…');
    } finally {
      act(() => root.unmount());
      host.remove();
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

  it('evicts the oldest records once exceeding MAX_ENTRIES (200) and retains the newest 200', () => {
    vi.useFakeTimers();
    try {
      const base = Date.parse('2026-12-20T00:00:00Z');
      const seeded: Record<string, { fingerprint: string; updatedAt: number }> =
        {};
      for (let i = 0; i < 205; i += 1) {
        seeded[`owner-${i}`] = { fingerprint: `fp-${i}`, updatedAt: base + i };
      }
      localStorage.setItem(
        'qwen.webShell.prSuggestionDismiss.v1',
        JSON.stringify(seeded),
      );
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'qwen.webShell.prSuggestionDismiss.v1',
        }),
      );

      vi.setSystemTime(base + 1000);
      dismissPrSuggestion('owner-fresh', 'fp-fresh');

      // 205 seeded + 1 fresh = 206 -> oldest 6 (owner-0..owner-5) evicted, newest 200 survive.
      for (let i = 0; i < 6; i += 1) {
        expect(isPrSuggestionDismissed(`owner-${i}`, `fp-${i}`)).toBe(false);
      }
      for (let i = 6; i < 205; i += 1) {
        expect(isPrSuggestionDismissed(`owner-${i}`, `fp-${i}`)).toBe(true);
      }
      expect(isPrSuggestionDismissed('owner-fresh', 'fp-fresh')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('merges concurrent-tab localStorage writes on save and keeps the newer updatedAt per owner', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      dismissPrSuggestion('owner-a', 'fp-a-old');

      // Simulate another tab writing owner-b and a newer record for owner-a directly to localStorage.
      localStorage.setItem(
        'qwen.webShell.prSuggestionDismiss.v1',
        JSON.stringify({
          'owner-a': { fingerprint: 'fp-a-disk-newer', updatedAt: 3000 },
          'owner-b': { fingerprint: 'fp-b', updatedAt: 1500 },
        }),
      );

      // Write owner-c from this tab without first receiving a storage event.
      vi.setSystemTime(2000);
      dismissPrSuggestion('owner-c', 'fp-c');

      expect(isPrSuggestionDismissed('owner-a', 'fp-a-disk-newer')).toBe(true);
      expect(isPrSuggestionDismissed('owner-a', 'fp-a-old')).toBe(false);
      expect(isPrSuggestionDismissed('owner-b', 'fp-b')).toBe(true);
      expect(isPrSuggestionDismissed('owner-c', 'fp-c')).toBe(true);

      const persisted = JSON.parse(
        localStorage.getItem('qwen.webShell.prSuggestionDismiss.v1')!,
      ) as Record<string, { fingerprint: string; updatedAt: number }>;
      expect(Object.keys(persisted).sort()).toEqual([
        'owner-a',
        'owner-b',
        'owner-c',
      ]);
      expect(persisted['owner-a']?.fingerprint).toBe('fp-a-disk-newer');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PrSuggestionBar parked dispatch controls', () => {
  it('disables suggestion actions while keeping refresh and watch available', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(
          <PrSuggestionBar
            prNumber={77}
            reasonSummary="conflict"
            stale
            text={text}
            actions={makeActions(['conflict'])}
            actionsDisabled
            onFill={vi.fn(() => true)}
            onRefresh={vi.fn(async () => undefined)}
            onWatch={vi.fn(async () => undefined)}
            onDismiss={vi.fn()}
          />,
        );
      });
      expect(
        host.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestion-action="conflict"]',
        )!.disabled,
      ).toBe(true);
      expect(
        host.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestion-refresh]',
        )!.disabled,
      ).toBe(false);
      expect(
        host.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestion-watch]',
        )!.disabled,
      ).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
