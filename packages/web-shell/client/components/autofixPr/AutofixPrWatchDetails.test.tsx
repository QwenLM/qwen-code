/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonAutofixPrWatch,
  DaemonAutofixPrWatchList,
} from '../../daemon/workspace/types';
import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import { SessionDetailsTooltip } from '../sidebar/SessionDetailsTooltip';
import { AutofixPrActionButton } from './AutofixPrActionButton';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from './AutofixPrContext';
import { AutofixPrWatchSummary } from './AutofixPrWatchSummary';

vi.mock('../../daemon/workspace/DaemonWorkspaceProvider', () => ({
  useWorkspaceActions: () => ({}),
  useWorkspace: () => ({
    capabilities: { features: [] },
    workspaces: [],
    workspaceCwd: undefined,
  }),
}));

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PR_URL = 'https://github.com/acme/widgets/pull/42';

function makeWatch(
  overrides: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch {
  return {
    pr: 42,
    repo: 'acme/widgets',
    host: 'github.com',
    url: PR_URL,
    headRefName: 'feat/x',
    headSha: 'a'.repeat(40),
    pushes: 1,
    maxPushes: 10,
    session: 'session-b',
    preparedAt: '2026-10-27T08:00:00.000Z',
    lastCheck: '2026-10-27T08:59:00.000Z',
    checkedRecently: true,
    lastRound: null,
    stopped: null,
    watch: {
      every: 2,
      reply: true,
      resolve: true,
      instructions: '',
      task: 'feedc0ffee12',
    },
    ended: null,
    needsHuman: [],
    worktreeExists: true,
    fix: null,
    ...overrides,
  };
}

function makeMultiWorkspaceContext(
  entries: Array<{
    key: string;
    cwd: string;
    list: DaemonAutofixPrWatchList;
  }>,
  overrides: Partial<AutofixPrContextValue> = {},
): AutofixPrContextValue {
  const lists = new Map<string, DaemonAutofixPrWatchList>();
  const cwds = new Map<string, string>();
  const cwdToList = new Map<string, DaemonAutofixPrWatchList>();
  for (const item of entries) {
    lists.set(item.key, item.list);
    cwds.set(item.key, item.cwd);
    cwdToList.set(item.cwd, item.list);
  }
  return {
    loaded: true,
    error: null,
    lists,
    watchIndex: indexAutofixPrWatches(lists, cwds),
    canStart: true,
    canStartInWorkspace: () => true,
    isWatchStateReady: (cwd?: string) => (cwd ? cwdToList.has(cwd) : true),
    getWatchListForWorkspace: (cwd?: string) =>
      cwd ? cwdToList.get(cwd) : undefined,
    defaultWorkspaceCwd: entries[0]?.cwd,
    startInNewSession: vi.fn(async () => undefined),
    startInSession: vi.fn(async () => undefined),
    openWatch: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    ...overrides,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const originalMatchMedia = window.matchMedia;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
  document.body.replaceChildren();
});

function mount(node: React.ReactElement): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

describe('AutofixPrWatchDetails', () => {
  it('recognizes the owning session in a linked worktree of the same clone and dispatches Stop/Resume there', async () => {
    const primaryWatch = makeWatch({
      needsHuman: [{ sha: 'a', at: 'today', text: 'Pick approach' }],
    });
    const linkedWatch = makeWatch({
      needsHuman: [{ sha: 'a', at: 'today', text: 'Pick approach' }],
    });
    const ctx = makeMultiWorkspaceContext([
      {
        key: 'ws-primary',
        cwd: '/clone',
        list: { available: true, root: '/clone', watches: [primaryWatch] },
      },
      {
        key: 'ws-linked',
        cwd: '/clone-linked',
        list: { available: true, root: '/clone', watches: [linkedWatch] },
      },
    ]);

    mount(
      <AutofixPrContext.Provider value={ctx}>
        <AutofixPrActionButton
          prNumber={42}
          prUrl={PR_URL}
          prState="open"
          workspaceCwd="/clone-linked"
          targetSession={{ sessionId: 'session-b' }}
        />
      </AutofixPrContext.Provider>,
    );

    const pill = container!.querySelector<HTMLButtonElement>(
      '[data-testid="autofix-pr-action"]',
    );
    expect(pill).not.toBeNull();
    await act(async () => {
      pill!.click();
    });

    const panel = document.querySelector('[data-testid="watch-details"]')!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain('This session');
    expect(panel.textContent).not.toContain('Another session');
    expect(panel.textContent).toContain('/clone-linked');
    expect(panel.textContent).not.toMatch(/· \/clone$/);

    const stopBtn = Array.from(panel.querySelectorAll('button')).find(
      (b) => b.textContent === 'Stop watch',
    );
    expect(stopBtn).toBeDefined();
    await act(async () => {
      stopBtn!.click();
    });
    expect(ctx.startInSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-b',
        workspaceCwd: '/clone-linked',
        prompt: '/autofix-pr stop 42',
      }),
    );

    const abandonedPrimary = makeWatch({
      fix: { attempt: null, startedAt: null, fresh: false },
    });
    const abandonedLinked = makeWatch({
      fix: { attempt: null, startedAt: null, fresh: false },
    });
    const resumeCtx = makeMultiWorkspaceContext([
      {
        key: 'ws-primary',
        cwd: '/clone',
        list: { available: true, root: '/clone', watches: [abandonedPrimary] },
      },
      {
        key: 'ws-linked',
        cwd: '/clone-linked',
        list: { available: true, root: '/clone', watches: [abandonedLinked] },
      },
    ]);

    act(() => {
      root?.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={resumeCtx}>
            <AutofixPrActionButton
              prNumber={42}
              prUrl={PR_URL}
              prState="open"
              workspaceCwd="/clone-linked"
              targetSession={{ sessionId: 'session-b' }}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });

    const retryPill = container!.querySelector<HTMLButtonElement>(
      '[data-testid="autofix-pr-action"]',
    );
    await act(async () => {
      retryPill!.click();
    });
    const resumeBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="watch-details"] button',
      ),
    ).find((b) => b.textContent === 'Resume watch');
    expect(resumeBtn).toBeDefined();
    await act(async () => {
      resumeBtn!.click();
    });
    expect(resumeCtx.startInSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-b',
        workspaceCwd: '/clone-linked',
        prompt: '/autofix-pr resume 42',
      }),
    );
  });

  it('does not treat a matching session ID in a different clone as the owner', async () => {
    const cloneAWatch = makeWatch({
      session: 'session-shared',
      fix: {
        attempt: 'abc',
        startedAt: '2026-10-27T08:55:00.000Z',
        fresh: true,
      },
    });
    const cloneBWatch = makeWatch({
      session: 'session-shared',
      fix: null,
    });
    const ctx = makeMultiWorkspaceContext([
      {
        key: 'ws-a',
        cwd: '/clone-a',
        list: { available: true, root: '/clone-a', watches: [cloneAWatch] },
      },
      {
        key: 'ws-b',
        cwd: '/clone-b',
        list: { available: true, root: '/clone-b', watches: [cloneBWatch] },
      },
    ]);

    mount(
      <AutofixPrContext.Provider value={ctx}>
        <AutofixPrActionButton
          prNumber={42}
          prUrl={PR_URL}
          prState="open"
          workspaceCwd="/clone-b"
          targetSession={{ sessionId: 'session-shared' }}
        />
      </AutofixPrContext.Provider>,
    );

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="autofix-pr-action"]')!
        .click();
    });
    const panel = document.querySelector('[data-testid="watch-details"]')!;
    expect(panel.textContent).toContain('Another session');
    expect(panel.textContent).toContain('/clone-a');
    expect(panel.textContent).not.toContain('Stop watch');
  });

  it('reactively switches between desktop popover and mobile bottom sheet when matchMedia changes', async () => {
    let matches = false;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        get matches() {
          return matches;
        },
        media: query,
        onchange: null,
        addEventListener: (
          _type: string,
          listener: (event: MediaQueryListEvent) => void,
        ) => {
          listeners.add(listener);
        },
        removeEventListener: (
          _type: string,
          listener: (event: MediaQueryListEvent) => void,
        ) => {
          listeners.delete(listener);
        },
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const ctx = makeMultiWorkspaceContext([
      {
        key: 'ws-main',
        cwd: '/clone',
        list: { available: true, root: '/clone', watches: [makeWatch()] },
      },
    ]);

    mount(
      <AutofixPrContext.Provider value={ctx}>
        <AutofixPrActionButton
          prNumber={42}
          prUrl={PR_URL}
          prState="open"
          workspaceCwd="/clone"
          targetSession={{ sessionId: 'session-b' }}
        />
      </AutofixPrContext.Provider>,
    );

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="autofix-pr-action"]')!
        .click();
    });
    expect(
      document.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();
    expect(document.querySelector('[data-web-shell-dialog]')).toBeNull();

    await act(async () => {
      matches = true;
      for (const listener of listeners) {
        listener({ matches: true } as MediaQueryListEvent);
      }
    });
    expect(document.querySelector('[data-web-shell-dialog]')).not.toBeNull();
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
  });

  it('keeps the hover SessionDetailsTooltip alive past the 100ms delay while watch details are open', async () => {
    vi.useFakeTimers();
    const ctx = makeMultiWorkspaceContext([
      {
        key: 'ws-main',
        cwd: '/clone',
        list: { available: true, root: '/clone', watches: [makeWatch()] },
      },
    ]);

    mount(
      <AutofixPrContext.Provider value={ctx}>
        <SessionDetailsTooltip
          session={{
            sessionId: 'session-b',
            workspaceCwd: '/clone',
            clientCount: 1,
            prs: [{ number: 42, url: PR_URL, state: 'open' }],
          }}
          label="Fix PR"
          time=""
          completedUnread={false}
        >
          <button type="button">Fix PR</button>
        </SessionDetailsTooltip>
      </AutofixPrContext.Provider>,
    );

    const rowTrigger = container!.querySelector('button')!;
    await act(async () => {
      rowTrigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    const tooltip = document.querySelector(
      '[data-web-shell-session-details-content]',
    )!;
    expect(tooltip).not.toBeNull();

    const pill = tooltip.querySelector<HTMLButtonElement>(
      '[data-testid="autofix-pr-action"]',
    )!;
    await act(async () => {
      pill.click();
      await Promise.resolve();
    });
    expect(pill.getAttribute('aria-expanded')).toBe('true');
    expect(
      document.querySelector('[data-testid="watch-details"]'),
    ).not.toBeNull();

    await act(async () => {
      tooltip.dispatchEvent(new Event('pointerout', { bubbles: true }));
      vi.advanceTimersByTime(250);
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="watch-details"]'),
    ).not.toBeNull();

    const closeBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="watch-details"] button[aria-label="close"]',
    )!;
    await act(async () => {
      closeBtn.click();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="watch-details"]')).toBeNull();

    await act(async () => {
      tooltip.dispatchEvent(new Event('pointerout', { bubbles: true }));
      vi.advanceTimersByTime(150);
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();
  });

  it('withholds abandoned-fix resume while the fleet is paused', async () => {
    const watch = makeWatch({
      fix: { attempt: null, startedAt: null, fresh: false },
    });
    const ctx = makeMultiWorkspaceContext(
      [
        {
          key: '',
          cwd: '/clone',
          list: { available: true, root: '/clone', watches: [watch] },
        },
      ],
      {
        fleet: {
          preferences: { mode: 'auto', auditOnStart: false },
          snapshot: { paused: true, items: [] },
          pendingPrKeys: new Set(),
          admittedPrKeys: new Set(),
          queuedPrKeys: new Set(),
        } as never,
      },
    );
    mount(
      <AutofixPrContext.Provider value={ctx}>
        <AutofixPrActionButton
          prNumber={42}
          prUrl={PR_URL}
          prState="open"
          workspaceCwd="/clone"
          targetSession={{ sessionId: 'session-b' }}
        />
      </AutofixPrContext.Provider>,
    );
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="autofix-pr-action"]')!
        .click();
    });
    const panel = document.querySelector('[data-testid="watch-details"]')!;
    const labels = Array.from(panel.querySelectorAll('button')).map(
      (b) => b.textContent,
    );
    expect(labels).not.toContain('Resume watch');
    expect(labels).toContain('Stop watch');
  });

  it('keeps merged and ended terminal evidence when health is completed', () => {
    mount(
      <>
        <AutofixPrWatchSummary
          watch={makeWatch({ health: 'completed', stopped: 'merged' })}
        />
        <AutofixPrWatchSummary
          watch={makeWatch({
            health: 'completed',
            ended: { at: '2026-10-27T09:00:00.000Z', reason: 'stopped' },
          })}
        />
      </>,
    );
    const phases = Array.from(container!.querySelectorAll('[data-phase]')).map(
      (el) => el.textContent,
    );
    expect(phases).toEqual([
      'PR merged — the watch can be stopped',
      'Stopped: stopped',
    ]);
  });
});
