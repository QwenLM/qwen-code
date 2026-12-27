// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonAutofixPrWatch,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import type { AutofixPrContextValue } from '../autofixPr/AutofixPrContext';
import type { WebShellLanguage } from '../../i18n-language';
import { prActionTemplateStarter, prMessages } from './pr-messages';
import { resetPrSuggestionDismissForTests } from './pr-suggestion-dismiss';
import { PrSuggestionBar, type PrSuggestionBarAction } from './PrSuggestionBar';
import { useStatusTail } from './StatusTail';

const originalMatchMedia = window.matchMedia;
const text = prMessages.en;
const HEAD_SHA = 'a'.repeat(40);
const NOW_ISO = '2026-12-21T10:00:00Z';

function mockNarrowViewport(initial: boolean) {
  let matches = initial;
  const listeners = new Set<() => void>();
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === '(max-width: 520px)' ? matches : false,
    media: query,
    onchange: null,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    addListener: (fn: () => void) => listeners.add(fn),
    removeListener: (fn: () => void) => listeners.delete(fn),
    dispatchEvent: () => true,
  }));
  return {
    setNarrow(next: boolean) {
      matches = next;
      for (const fn of listeners) fn();
    },
    listenerCount: () => listeners.size,
  };
}

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  vi.useRealTimers();
  resetPrAttentionAckForTests();
  resetPrSuggestionDismissForTests();
});

const makeWatch = (
  over: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch => ({
  pr: 66,
  repo: 'owner/repo',
  host: 'github.com',
  url: 'https://github.com/owner/repo/pull/66',
  headRefName: 'feat',
  headSha: HEAD_SHA,
  pushes: 0,
  maxPushes: 10,
  session: 's1',
  preparedAt: null,
  lastCheck: '2026-12-21T09:59:00Z',
  checkedRecently: true,
  lastRound: null,
  stopped: null,
  ended: null,
  needsHuman: [],
  worktreeExists: true,
  fix: null,
  watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
  ...over,
});

function makeWatchCtx(
  watches: DaemonAutofixPrWatch[],
  openWatch = vi.fn(async () => {}),
) {
  const lists = new Map([
    ['/repo', { available: true as const, root: '/repo', watches }],
  ]);
  return {
    loaded: true,
    lists,
    watchIndex: indexAutofixPrWatches(lists),
    error: null,
    reload: vi.fn(),
    canStartInWorkspace: () => true,
    startInNewSession: vi.fn(),
    startInSession: vi.fn(async () => {}),
    openWatch,
  } as unknown as AutofixPrContextValue;
}

const makePr = (
  over?: Partial<NonNullable<DaemonSessionPrInfo['activity']>>,
): DaemonSessionPrInfo => ({
  number: 66,
  url: 'https://github.com/owner/repo/pull/66',
  state: 'open',
  activity: {
    headSha: HEAD_SHA,
    observedAt: NOW_ISO,
    commentsObservedAt: NOW_ISO,
    checks: 'passing',
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    ...over,
  },
});

const makeSummary = (pr: DaemonSessionPrInfo): DaemonSessionSummary => ({
  sessionId: 's1',
  workspaceCwd: '/repo',
  displayName: 'Watch Session',
  updatedAt: NOW_ISO,
  clientCount: 1,
  hasActivePrompt: false,
  prs: [pr],
});

function mountStage() {
  const host = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(host, portalRoot);
  const root = createRoot(host);
  return {
    host,
    portalRoot,
    render: (node: ReactNode) => act(() => root.render(node)),
    cleanup: () => {
      act(() => root.unmount());
      host.remove();
      portalRoot.remove();
    },
  };
}

function openDropdown(host: HTMLElement) {
  const trigger = host.querySelector<HTMLButtonElement>(
    '[data-web-shell-pr-suggestion-more]',
  )!;
  expect(trigger).not.toBeNull();
  act(() => {
    trigger.focus();
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
}

function TailHarness({
  pr,
  portalRoot,
  watch = null,
  templates,
  promptLanguage,
  onFill = () => true,
  onSaveTemplate,
}: {
  pr: DaemonSessionPrInfo;
  portalRoot: HTMLElement;
  watch?: AutofixPrContextValue | null;
  templates?: Record<string, string>;
  promptLanguage?: WebShellLanguage;
  onFill?: (prompt: string) => boolean | Promise<boolean>;
  onSaveTemplate?: (key: string, value: string) => Promise<void>;
}) {
  const { prBar } = useStatusTail({
    language: 'en',
    workspaceCwd: '/repo',
    connection: { sessionId: 's1', workspaceCwd: '/repo' },
    summary: makeSummary(pr),
    primary: true,
    idle: true,
    showTasks: false,
    workspaceSettingsState: {
      status: {
        settings: templates
          ? [
              {
                key: 'serve.sessionPrWatch.actions',
                values: { effective: templates },
              },
            ]
          : [],
      },
    },
    leading: null,
    sessionKey: 's1',
    blocked: false,
    empty: true,
    editorRef: { current: { getText: () => '', insertText: vi.fn() } },
    expand: vi.fn(),
    onGit: vi.fn(),
    prOptions: {
      watch,
      fill: onFill,
      submit: vi.fn(() => true),
      clear: vi.fn(),
      onSaveTemplate,
      ...(promptLanguage ? { promptLanguage } : {}),
    },
  });
  return (
    <I18nProvider language="en">
      <WebShellPortalRootContext.Provider value={portalRoot}>
        {prBar}
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
}

describe('PrSuggestionBar S4-S5 watch handoff, narrow layout, and prompt templates', () => {
  it('surfaces Watch needsHuman and abandonedFix with View Watch while suppressing healthy and ended watches', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    const openWatch = vi.fn(async () => {});
    const filled: string[] = [];
    const cleanPr = makePr();
    const failingPr = makePr({ checks: 'failing', failingChecks: ['Lint'] });
    const renderWatches = (watches: DaemonAutofixPrWatch[], pr = cleanPr) =>
      stage.render(
        <TailHarness
          pr={pr}
          portalRoot={stage.portalRoot}
          watch={makeWatchCtx(watches, openWatch)}
          onFill={(p) => {
            filled.push(p);
            return true;
          }}
        />,
      );
    try {
      // Healthy active watch stays suppressed.
      renderWatches([makeWatch()], failingPr);
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();
      // Ended watch with stale health='needs_human' must not trigger handoff.
      renderWatches([
        makeWatch({
          ended: '2026-12-21T09:30:00Z',
          health: 'needs_human',
          needsHuman: [
            { sha: HEAD_SHA, reason: 'stale', at: '2026-12-21T09:10:00Z' },
          ],
        }),
      ]);
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();
      // Active watch with needsHuman surfaces handoff + View Watch and hides Start Watch.
      renderWatches([
        makeWatch({
          health: 'needs_human',
          needsHuman: [
            {
              sha: HEAD_SHA,
              reason: 'ambiguous review',
              at: '2026-12-21T09:55:00Z',
            },
            {
              sha: HEAD_SHA,
              reason: 'manual decision',
              at: '2026-12-21T09:56:00Z',
            },
          ],
        }),
      ]);
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-reason]')
          ?.textContent,
      ).toContain('Watch needs input (2)');
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-watch]'),
      ).toBeNull();
      act(() =>
        stage.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-open-watch]',
          )!
          .click(),
      );
      expect(openWatch).toHaveBeenCalledOnce();
      act(() =>
        stage.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="handoff"]',
          )!
          .click(),
      );
      expect(filled.at(-1)).toContain(text.handoff);
      expect(filled.at(-1)).toContain('Watch needs human input: 2');
      // Dismiss, then transition to abandonedFix -> wakes bar.
      act(() =>
        stage.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-dismiss]',
          )!
          .click(),
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();
      renderWatches([
        makeWatch({
          fix: {
            state: 'abandoned',
            attempt: 3,
            startedAt: '2026-12-21T09:58:00Z',
          },
        }),
      ]);
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-reason]')
          ?.textContent,
      ).toContain('Autofix stopped');
    } finally {
      stage.cleanup();
    }
  });
  it('compacts into a single non-wrapping row on narrow viewports (<=520px), folds secondary actions and disabled Strict resume Watch into menu', () => {
    const media = mockNarrowViewport(true);
    const stage = mountStage();
    const actions: PrSuggestionBarAction[] = (
      ['conflict', 'analyze', 'deep'] as const
    ).map((kind) => ({
      kind,
      label: text.labels[kind],
      shortLabel: text.shortLabels[kind],
      prompt: `PROMPT:${kind}`,
    }));
    try {
      stage.render(
        <WebShellPortalRootContext.Provider value={stage.portalRoot}>
          <PrSuggestionBar
            prNumber={70}
            reasonSummary="Conflict"
            stale={false}
            text={text}
            actions={actions}
            onFill={vi.fn(() => true)}
            watchLabel={text.bar.resumeWatch}
            watchDisabledReason={text.bar.resumeUnavailable}
            onDismiss={vi.fn()}
          />
        </WebShellPortalRootContext.Provider>,
      );
      const bar = stage.host.querySelector(
        '[data-web-shell-pr-suggestion-bar]',
      )!;
      expect(bar.getAttribute('data-compact')).toBe('true');
      expect(
        stage.host.querySelector(
          '[data-web-shell-pr-suggestion-action="analyze"]',
        ),
      ).toBeNull();
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-watch]'),
      ).toBeNull();
      expect(
        stage.host.querySelector(
          '[data-web-shell-pr-suggestion-watch-unavailable]',
        ),
      ).toBeNull();
      openDropdown(stage.host);
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-menu-action="analyze"]',
        ),
      ).not.toBeNull();
      const menuWatch = stage.portalRoot.querySelector<HTMLElement>(
        '[data-web-shell-pr-suggestion-menu-watch]',
      )!;
      expect(menuWatch.getAttribute('data-watch-unavailable')).toBe('true');
      expect(menuWatch.getAttribute('aria-disabled')).toBe('true');
      expect(menuWatch.textContent).toContain(text.bar.resumeUnavailable);
      act(() => media.setNarrow(false));
      expect(bar.getAttribute('data-compact')).toBeNull();
      expect(
        stage.host.querySelector(
          '[data-web-shell-pr-suggestion-action="analyze"]',
        ),
      ).not.toBeNull();
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-watch]'),
      ).not.toBeNull();
      expect(
        stage.host.querySelector(
          '[data-web-shell-pr-suggestion-watch-unavailable]',
        )?.textContent,
      ).toBe(text.bar.resumeUnavailable);
    } finally {
      stage.cleanup();
    }
    expect(media.listenerCount()).toBe(0);
  });
  it('keeps the folded Analyze action reachable through the menu trigger while a conflict fix is resolving on narrow viewports', () => {
    const media = mockNarrowViewport(true);
    const stage = mountStage();
    const onFill = vi.fn(() => true);
    const actions: PrSuggestionBarAction[] = (
      ['conflict', 'analyze', 'deep'] as const
    ).map((kind) => ({
      kind,
      label: text.labels[kind],
      shortLabel: text.shortLabels[kind],
      prompt: `PROMPT:${kind}`,
      ...(kind === 'conflict' ? { templateKey: 'default' } : {}),
    }));
    try {
      stage.render(
        <WebShellPortalRootContext.Provider value={stage.portalRoot}>
          <PrSuggestionBar
            prNumber={71}
            reasonSummary="Conflict"
            stale={false}
            text={text}
            resolvingConflict
            actions={actions}
            onFill={onFill}
            onDismiss={vi.fn()}
          />
        </WebShellPortalRootContext.Provider>,
      );
      expect(
        stage.host.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestion-action="conflict"]',
        )!.disabled,
      ).toBe(true);
      const more = stage.host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-more]',
      )!;
      expect(more).not.toBeNull();
      expect(more.disabled).toBe(false);
      openDropdown(stage.host);
      const analyzeItem = stage.portalRoot.querySelector<HTMLElement>(
        '[data-web-shell-pr-suggestion-menu-action="analyze"]',
      )!;
      expect(analyzeItem).not.toBeNull();
      expect(analyzeItem.getAttribute('aria-disabled')).not.toBe('true');
      expect(
        stage.portalRoot
          .querySelector<HTMLElement>(
            '[data-web-shell-pr-suggestion-menu-action="deep"]',
          )!
          .getAttribute('aria-disabled'),
      ).toBe('true');
      expect(
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .getAttribute('aria-disabled'),
      ).toBe('true');
    } finally {
      stage.cleanup();
    }
    expect(media.listenerCount()).toBe(0);
  });
  it('prefills the template editor starter in the model prompt language', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    try {
      stage.render(
        <TailHarness
          pr={makePr({ checks: 'failing', failingChecks: ['Lint'] })}
          portalRoot={stage.portalRoot}
          promptLanguage="zh-CN"
        />,
      );
      openDropdown(stage.host);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .click(),
      );
      const textarea = stage.portalRoot.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-pr-suggestion-edit-input]',
      )!;
      expect(textarea.value).toBe(
        prActionTemplateStarter(prMessages['zh-CN'], 'ci'),
      );
      expect(textarea.value).not.toBe(
        prActionTemplateStarter(prMessages.en, 'ci'),
      );
    } finally {
      stage.cleanup();
    }
  });

  it('opens prompt editor from dropdown, surfaces blocked-fill errors, saves default templates with concurrency guard', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    let allowFill = false;
    const filled: string[] = [];
    let resolveSave!: () => void;
    const onSaveTemplate = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    try {
      stage.render(
        <TailHarness
          pr={makePr({ checks: 'failing', failingChecks: ['Lint'] })}
          portalRoot={stage.portalRoot}
          templates={{ default: 'Global push prompt for %repo% #%pr%' }}
          onFill={(p) => {
            if (!allowFill) return false;
            filled.push(p);
            return true;
          }}
          onSaveTemplate={onSaveTemplate}
        />,
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-edit]'),
      ).toBeNull();
      openDropdown(stage.host);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .click(),
      );
      const textarea = stage.portalRoot.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-pr-suggestion-edit-input]',
      )!;
      expect(textarea.value).toBe('Global push prompt for %repo% #%pr%');
      act(() =>
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-fill-once]',
          )!
          .click(),
      );
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-save-error]',
        )?.textContent,
      ).toBe(text.bar.fillBlocked);
      allowFill = true;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(textarea, 'Run local tests for %repo% #%pr% (%event%)');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const saveBtn = stage.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-save-template]',
      )!;
      act(() => {
        saveBtn.click();
        saveBtn.click();
      });
      expect(onSaveTemplate).toHaveBeenCalledOnce();
      expect(onSaveTemplate).toHaveBeenCalledWith(
        'fix:ci_failure',
        'Run local tests for %repo% #%pr% (%event%)',
      );
      expect(saveBtn.disabled).toBe(true);
      await act(async () => {
        resolveSave();
        await Promise.resolve();
      });
      expect(filled.at(-1)).toBe(
        'Run local tests for owner/repo #66 (ci_failure)',
      );
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-edit-input]',
        ),
      ).toBeNull();
    } finally {
      stage.cleanup();
    }
  });
  it('keeps the prompt editor open while an async fill is pending and reports failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    let resolveFill!: (filled: boolean) => void;
    const onFill = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFill = resolve;
        }),
    );
    try {
      stage.render(
        <TailHarness
          pr={makePr({ checks: 'failing', failingChecks: ['Lint'] })}
          portalRoot={stage.portalRoot}
          templates={{ default: 'Default prompt' }}
          onFill={onFill}
        />,
      );
      openDropdown(stage.host);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .click(),
      );
      const fillOnceButton = stage.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-fill-once]',
      )!;
      act(() => {
        fillOnceButton.click();
        fillOnceButton.click();
      });
      expect(onFill).toHaveBeenCalledOnce();
      const input = stage.portalRoot.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-pr-suggestion-edit-input]',
      );
      expect(input).not.toBeNull();
      expect(input?.readOnly).toBe(true);
      expect(fillOnceButton.disabled).toBe(true);

      await act(async () => {
        resolveFill(false);
        await Promise.resolve();
      });
      const reopenedInput = stage.portalRoot.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-pr-suggestion-edit-input]',
      );
      expect(reopenedInput).not.toBeNull();
      expect(reopenedInput?.readOnly).toBe(false);
      expect(
        stage.portalRoot.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestion-fill-once]',
        )?.disabled,
      ).toBe(false);
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-save-error]',
        )?.textContent,
      ).toBe(text.bar.fillBlocked);
    } finally {
      stage.cleanup();
    }
  });

  it('keeps a reopened editor open when a late async fill resolves', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    let resolveFill!: (filled: boolean) => void;
    const onFill = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFill = resolve;
        }),
    );
    try {
      stage.render(
        <TailHarness
          pr={makePr({ checks: 'failing', failingChecks: ['Lint'] })}
          portalRoot={stage.portalRoot}
          templates={{ default: 'Default prompt' }}
          onFill={onFill}
        />,
      );
      openDropdown(stage.host);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .click(),
      );
      act(() =>
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-fill-once]',
          )!
          .click(),
      );
      expect(onFill).toHaveBeenCalledOnce();
      act(() => {
        stage.portalRoot
          .querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!
          .click();
      });
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-edit-input]',
        ),
      ).toBeNull();

      openDropdown(stage.host);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .click(),
      );
      expect(
        stage.portalRoot.querySelector<HTMLTextAreaElement>(
          '[data-web-shell-pr-suggestion-edit-input]',
        )?.readOnly,
      ).toBe(true);

      await act(async () => {
        resolveFill(true);
        await Promise.resolve();
      });
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-edit-input]',
        ),
      ).not.toBeNull();
      expect(onFill).toHaveBeenCalledOnce();
    } finally {
      stage.cleanup();
    }
  });

  it('keeps save-and-fill locked while its async fill is pending', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    let resolveFill!: (filled: boolean) => void;
    const onSaveTemplate = vi.fn(async () => {});
    const onFill = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFill = resolve;
        }),
    );
    try {
      stage.render(
        <TailHarness
          pr={makePr({ checks: 'failing', failingChecks: ['Lint'] })}
          portalRoot={stage.portalRoot}
          templates={{ default: 'Default prompt' }}
          onFill={onFill}
          onSaveTemplate={onSaveTemplate}
        />,
      );
      openDropdown(stage.host);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .click(),
      );
      act(() =>
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-save-template]',
          )!
          .click(),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onSaveTemplate).toHaveBeenCalledOnce();
      expect(onFill).toHaveBeenCalledOnce();
      expect(
        stage.portalRoot.querySelector<HTMLTextAreaElement>(
          '[data-web-shell-pr-suggestion-edit-input]',
        )?.readOnly,
      ).toBe(true);
      expect(
        stage.portalRoot.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestion-save-template]',
        )?.disabled,
      ).toBe(true);
      expect(
        stage.portalRoot.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestion-fill-once]',
        )?.disabled,
      ).toBe(true);

      await act(async () => {
        resolveFill(true);
        await Promise.resolve();
      });
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-edit-input]',
        ),
      ).toBeNull();
    } finally {
      stage.cleanup();
    }
  });

  it('keeps raw template placeholders when saving an unedited preview and renders them for fill', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    const onSaveTemplate = vi.fn(async () => {});
    const filled: string[] = [];
    try {
      stage.render(
        <TailHarness
          pr={makePr({ checks: 'failing', failingChecks: ['Lint'] })}
          portalRoot={stage.portalRoot}
          templates={{ default: 'Default for %repo% #%pr%' }}
          onFill={(p) => {
            filled.push(p);
            return true;
          }}
          onSaveTemplate={onSaveTemplate}
        />,
      );
      openDropdown(stage.host);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .click(),
      );
      const input = stage.portalRoot.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-pr-suggestion-edit-input]',
      )!;
      expect(input.value).toBe('Default for %repo% #%pr%');
      await act(async () => {
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-save-template]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(onSaveTemplate).toHaveBeenCalledWith(
        'fix:ci_failure',
        'Default for %repo% #%pr%',
      );
      expect(filled.at(-1)).toBe('Default for owner/repo #66');
    } finally {
      stage.cleanup();
    }
  });
  it('renders template variables on fill-once without saving a template', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    const filled: string[] = [];
    try {
      stage.render(
        <TailHarness
          pr={makePr({ checks: 'failing', failingChecks: ['Lint'] })}
          portalRoot={stage.portalRoot}
          templates={{ default: 'One-off %repo% #%pr%' }}
          onFill={(p) => {
            filled.push(p);
            return true;
          }}
        />,
      );
      openDropdown(stage.host);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .click(),
      );
      act(() =>
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-fill-once]',
          )!
          .click(),
      );
      expect(filled.at(-1)).toBe('One-off owner/repo #66');
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-edit-input]',
        ),
      ).toBeNull();
    } finally {
      stage.cleanup();
    }
  });
  it('keeps the edited prompt open after a save failure and allows retry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    const filled: string[] = [];
    const onSaveTemplate = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce(undefined);
    try {
      stage.render(
        <TailHarness
          pr={makePr({ checks: 'failing', failingChecks: ['Lint'] })}
          portalRoot={stage.portalRoot}
          templates={{ default: 'Default template' }}
          onFill={(p) => {
            filled.push(p);
            return true;
          }}
          onSaveTemplate={onSaveTemplate}
        />,
      );
      openDropdown(stage.host);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .click(),
      );
      const input = stage.portalRoot.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-pr-suggestion-edit-input]',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(input, 'Retry %repo% #%pr%');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() =>
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-save-template]',
          )!
          .click(),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        stage.portalRoot.querySelector<HTMLTextAreaElement>(
          '[data-web-shell-pr-suggestion-edit-input]',
        )?.value,
      ).toBe('Retry %repo% #%pr%');
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-save-error]',
        )?.textContent,
      ).toBe('Network down');
      await act(async () => {
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-save-template]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(onSaveTemplate).toHaveBeenCalledTimes(2);
      expect(filled.at(-1)).toBe('Retry owner/repo #66');
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-edit-input]',
        ),
      ).toBeNull();
    } finally {
      stage.cleanup();
    }
  });
  it('asks for confirmation before switching PR watch delivery to template-mapped mode', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    const onSaveTemplate = vi.fn(async () => {});
    const filled: string[] = [];
    const templateText = 'Check %url% before pushing';
    try {
      stage.render(
        <TailHarness
          pr={makePr({ checks: 'failing', failingChecks: ['Lint'] })}
          portalRoot={stage.portalRoot}
          onFill={(p) => {
            filled.push(p);
            return true;
          }}
          onSaveTemplate={onSaveTemplate}
        />,
      );
      openDropdown(stage.host);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLElement>('[data-web-shell-pr-suggestion-edit]')!
          .click(),
      );
      const input = stage.portalRoot.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-pr-suggestion-edit-input]',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(input, templateText);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() =>
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-save-template]',
          )!
          .click(),
      );
      expect(onSaveTemplate).not.toHaveBeenCalled();
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-mode-confirm]',
        )?.textContent,
      ).toContain(text.bar.saveTemplateModeWarning);
      act(() =>
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-mode-confirm-cancel]',
          )!
          .click(),
      );
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-mode-confirm]',
        ),
      ).toBeNull();
      expect(onSaveTemplate).not.toHaveBeenCalled();
      act(() =>
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-save-template]',
          )!
          .click(),
      );
      await act(async () => {
        stage.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-mode-confirm-save]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(onSaveTemplate).toHaveBeenCalledWith(
        'fix:ci_failure',
        templateText,
      );
      expect(filled.at(-1)).toBe(
        'Check https://github.com/owner/repo/pull/66 before pushing',
      );
    } finally {
      stage.cleanup();
    }
  });
});
