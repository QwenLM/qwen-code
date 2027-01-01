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
import type { DaemonAutofixPrWatch } from '@qwen-code/web-shell/daemon-react-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, useI18n } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { indexAutofixPrWatches } from '../utils/autofixPrWatches';
import {
  derivePrAttention,
  resetPrAttentionAckForTests,
} from '../utils/prAttention';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from './autofixPr/AutofixPrContext';
import {
  isHeaderPrEligible,
  isSessionSidebarVisible,
  SessionPrHeaderStatus,
  useHeaderPrSession,
} from './SessionPrHeaderStatus';
import {
  describePrAttention,
  selectPrimaryPrAttentionItem,
} from './SessionPrBadge';

vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type HeaderStatusProps = Parameters<typeof SessionPrHeaderStatus>[0];

const mountedRoots: Root[] = [];
const nowIso = new Date().toISOString();

function makePr(
  number: number,
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number,
    url: `https://github.com/example/repo/pull/${number}`,
    state: 'open',
    ...overrides,
  };
}

function makeSession(prs: DaemonSessionPrInfo[]): DaemonSessionSummary {
  return {
    sessionId: 'sess-pr-header',
    workspaceCwd: '/repo/demo',
    displayName: 'Ship PR status in the conversation',
    updatedAt: nowIso,
    clientCount: 1,
    prs,
  };
}

function makeWatch(
  number: number,
  overrides: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch {
  return {
    pr: number,
    repo: 'example/repo',
    host: 'github.com',
    url: `https://github.com/example/repo/pull/${number}`,
    headRefName: 'feat',
    headSha: 'a'.repeat(40),
    pushes: 0,
    maxPushes: 10,
    session: 'sess-pr-header',
    preparedAt: null,
    lastCheck: nowIso,
    checkedRecently: true,
    lastRound: null,
    stopped: null,
    watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
    ended: null,
    needsHuman: [],
    worktreeExists: true,
    fix: null,
    ...overrides,
  };
}

function makeAutofixCtx(
  watches: DaemonAutofixPrWatch[],
  overrides: Partial<AutofixPrContextValue> = {},
): AutofixPrContextValue {
  const lists = new Map([['', { available: true, watches }]]);
  return {
    watchIndex: indexAutofixPrWatches(lists),
    lists,
    error: null,
    loaded: true,
    reload: vi.fn().mockResolvedValue(undefined),
    canStartInWorkspace: () => true,
    startInNewSession: vi.fn().mockResolvedValue(undefined),
    startInSession: vi.fn().mockResolvedValue(undefined),
    openWatch: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function renderStatus(
  overrides: Pick<HeaderStatusProps, 'session'> & {
    compact?: boolean;
    autofixCtx?: AutofixPrContextValue | null;
  },
) {
  const { autofixCtx, ...statusProps } = overrides;
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  mountedRoots.push(root);
  const content = (
    <SessionPrHeaderStatus
      label="Ship PR status in the conversation"
      compact={false}
      onOpen={vi.fn()}
      {...statusProps}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {autofixCtx ? (
            <AutofixPrContext.Provider value={autofixCtx}>
              {content}
            </AutofixPrContext.Provider>
          ) : (
            content
          )}
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return { container };
}

function summary(container: HTMLElement): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(
    '[data-web-shell-session-pr-summary]',
  );
  expect(element).not.toBeNull();
  return element!;
}

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  document.body.replaceChildren();
  resetPrAttentionAckForTests();
});

describe('useHeaderPrSession', () => {
  const baseArgs = {
    summary: makeSession([makePr(42)]),
    sessionId: 'sess-pr-header',
    hasActivePrompt: false,
    mainView: 'chat',
    isChatEmptyState: false,
    sessionPrHeaderItemVisible: true,
    compactShell: false,
    sidebarEnabled: true,
    sidebarCollapsed: true,
    sidebarRailLayout: true,
    sidebarPage: 'home',
  };

  function renderHook(
    args: Partial<Parameters<typeof useHeaderPrSession>[0]> = {},
  ) {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    const snapshots: ReturnType<typeof useHeaderPrSession>[] = [];
    function Harness({ tick }: { tick: number }) {
      snapshots.push(useHeaderPrSession({ ...baseArgs, ...args }));
      return <span>{tick}</span>;
    }
    act(() => root.render(<Harness tick={0} />));
    return {
      snapshots,
      rerender: (tick: number) =>
        act(() => root.render(<Harness tick={tick} />)),
    };
  }

  it('keeps the resolved session and openable list identical across unrelated re-renders', () => {
    const { snapshots, rerender } = renderHook();
    expect(snapshots[0]!.headerSession).toBe(baseArgs.summary);
    rerender(1);
    rerender(2);
    // A streaming turn re-renders App per token; rebuilding either value here
    // would defeat the memoized child and re-filter the bindings every token.
    expect(snapshots[2]!.activeSession).toBe(snapshots[0]!.activeSession);
    expect(snapshots[2]!.openable).toBe(snapshots[0]!.openable);
    expect(snapshots[2]!.headerSession).toBe(snapshots[0]!.headerSession);
  });

  it('stamps an active prompt once and keeps that object across later renders', () => {
    const { snapshots, rerender } = renderHook({ hasActivePrompt: true });
    expect(snapshots[0]!.activeSession).not.toBe(baseArgs.summary);
    expect(snapshots[0]!.activeSession?.hasActivePrompt).toBe(true);
    rerender(1);
    expect(snapshots[1]!.activeSession).toBe(snapshots[0]!.activeSession);
  });

  it('withholds only the built-in header entry while the session list is on screen', () => {
    const { snapshots } = renderHook({ sidebarCollapsed: false });
    // A custom renderChatHeader host replaces the built-in header, so it still
    // receives the bindings when the sidebar shows them.
    expect(snapshots[0]!.headerSession).toBeUndefined();
    expect(snapshots[0]!.activeSession).toBe(baseArgs.summary);
    expect(snapshots[0]!.openable).toHaveLength(1);
  });

  it('keeps the built-in header entry while the sidebar is visible when a watch signal exists', () => {
    const watchedCtx = makeAutofixCtx([makeWatch(42)]);
    const { snapshots, rerender } = renderHook({
      sidebarCollapsed: false,
      autofixPr: watchedCtx,
    });
    expect(snapshots[0]!.headerSession).toBe(baseArgs.summary);
    rerender(1);
    expect(snapshots[1]!.headerSession).toBe(snapshots[0]!.headerSession);
    expect(snapshots[1]!.openable).toBe(snapshots[0]!.openable);

    // Loaded with an empty watchIndex or not yet loaded still hides the header.
    expect(
      renderHook({
        sidebarCollapsed: false,
        autofixPr: makeAutofixCtx([]),
      }).snapshots[0]!.headerSession,
    ).toBeUndefined();
    expect(
      renderHook({
        sidebarCollapsed: false,
        autofixPr: makeAutofixCtx([makeWatch(42)], { loaded: false }),
      }).snapshots[0]!.headerSession,
    ).toBeUndefined();

    // A refresh error surfaces the unknown watch signal on open PRs, not merged ones.
    const errorCtx = makeAutofixCtx([], { error: '503' });
    expect(
      renderHook({
        sidebarCollapsed: false,
        autofixPr: errorCtx,
      }).snapshots[0]!.headerSession,
    ).toBe(baseArgs.summary);
    expect(
      renderHook({
        sidebarCollapsed: false,
        summary: makeSession([makePr(42, { state: 'merged' })]),
        autofixPr: errorCtx,
      }).snapshots[0]!.headerSession,
    ).toBeUndefined();
  });

  it('keeps retarget available in split view without enabling the header entry', () => {
    const { snapshots } = renderHook({ mainView: 'split' });
    expect(snapshots[0]!.retargetSession).toBe(baseArgs.summary);
    expect(snapshots[0]!.activeSession).toBeUndefined();
  });

  it('reports nothing to show when the item is disabled or no binding is openable', () => {
    for (const args of [
      { sessionPrHeaderItemVisible: false },
      { summary: makeSession([]) },
      { mainView: 'cockpit' },
      { isChatEmptyState: true },
    ]) {
      const { snapshots } = renderHook(args);
      expect(snapshots[0]!.retargetSession).toBe(
        args.sessionPrHeaderItemVisible === false
          ? baseArgs.summary
          : undefined,
      );
      expect(snapshots[0]!.activeSession).toBeUndefined();
      expect(snapshots[0]!.headerSession).toBeUndefined();
      expect(snapshots[0]!.openable).toEqual([]);
    }
  });
});

describe('header PR visibility predicates', () => {
  const sidebarBase = {
    compactShell: false,
    sidebarEnabled: true,
    sidebarCollapsed: false,
    sidebarRailLayout: true,
    sidebarPage: 'home',
  };
  const eligibleBase = {
    mainView: 'chat',
    isChatEmptyState: false,
    sessionPrHeaderItemVisible: true,
  };

  it('treats the session list as on screen for Home and Channels in the rail layout', () => {
    expect(isSessionSidebarVisible(sidebarBase)).toBe(true);
    // Each clause alone must flip the answer.
    expect(
      isSessionSidebarVisible({ ...sidebarBase, compactShell: true }),
    ).toBe(false);
    expect(
      isSessionSidebarVisible({ ...sidebarBase, sidebarEnabled: false }),
    ).toBe(false);
    expect(
      isSessionSidebarVisible({ ...sidebarBase, sidebarCollapsed: true }),
    ).toBe(false);
    // The Channels section still lists sessions with their PR badges, so it
    // counts as visible; Live lists no project sessions and full pages hide
    // the Home column in the rail layout.
    expect(
      isSessionSidebarVisible({ ...sidebarBase, sidebarPage: 'channels' }),
    ).toBe(true);
    for (const sidebarPage of ['live', 'tasks', 'workflow']) {
      expect(isSessionSidebarVisible({ ...sidebarBase, sidebarPage })).toBe(
        false,
      );
    }
    // In the single-column layout the Home column is always on screen while
    // expanded, whatever page the main area shows.
    for (const sidebarPage of ['home', 'channels', 'live', 'settings']) {
      expect(
        isSessionSidebarVisible({
          ...sidebarBase,
          sidebarRailLayout: false,
          sidebarPage,
        }),
      ).toBe(true);
    }
  });

  it('limits the built-in PR entry to a non-empty chat conversation opted in by the host', () => {
    expect(isHeaderPrEligible(eligibleBase)).toBe(true);
    // The header block also renders for cockpit and split; neither may show it.
    for (const mainView of ['cockpit', 'split', 'settings', 'welcome']) {
      expect(isHeaderPrEligible({ ...eligibleBase, mainView })).toBe(false);
    }
    expect(
      isHeaderPrEligible({ ...eligibleBase, isChatEmptyState: true }),
    ).toBe(false);
    expect(
      isHeaderPrEligible({
        ...eligibleBase,
        sessionPrHeaderItemVisible: false,
      }),
    ).toBe(false);
  });

  it('keeps an older open PR primary when the newest binding is already merged', () => {
    const session = makeSession([
      makePr(101, {
        activity: {
          observedAt: nowIso,
          commentsObservedAt: nowIso,
          mergeable: 'conflicting',
          checks: 'failing',
          failingChecks: ['CI / unit'],
        },
      }),
      makePr(102, { state: 'merged' }),
    ]);
    const wide = renderStatus({ session });
    const pill = summary(wide.container);
    expect(pill.textContent).toContain('#101');
    expect(pill.textContent).toContain('+1');
    expect(pill.textContent).toContain('Merge conflict');
    expect(pill.hasAttribute('data-pr-summary-terminal')).toBe(false);

    const compact = renderStatus({ session, compact: true });
    expect(
      summary(compact.container)
        .querySelector('[data-pr-attention-dot]')
        ?.getAttribute('data-pr-attention-tone'),
    ).toBe('danger');
  });

  it('names the same primary conclusion as the shared selector used by the details sheet', () => {
    const pr = makePr(42, {
      activity: {
        observedAt: nowIso,
        commentsObservedAt: nowIso,
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 2,
      },
    });
    const session = makeSession([pr]);
    const { container } = renderStatus({ session });
    let shared: ReturnType<typeof selectPrimaryPrAttentionItem>;
    function Probe() {
      const { t } = useI18n();
      shared = selectPrimaryPrAttentionItem(
        describePrAttention(derivePrAttention(session.sessionId, pr), t),
      );
      return null;
    }
    const probeHost = document.createElement('div');
    document.body.append(probeHost);
    const probeRoot = createRoot(probeHost);
    mountedRoots.push(probeRoot);
    act(() =>
      probeRoot.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      ),
    );
    expect(shared?.kind).toBe('changes_requested');
    expect(
      container.querySelector('[data-pr-summary-status]')?.textContent,
    ).toBe(shared?.label);
  });

  it('renders watch signals alongside PR conclusions on both wide and compact triggers', () => {
    const session = makeSession([
      makePr(42, {
        activity: {
          observedAt: nowIso,
          commentsObservedAt: nowIso,
          checks: 'failing',
          failingChecks: ['CI / unit'],
        },
      }),
    ]);

    const wide = renderStatus({
      session,
      autofixCtx: makeAutofixCtx([
        makeWatch(42, {
          needsHuman: [
            { sha: 'a'.repeat(40), at: nowIso, text: 'Question 1' },
            { sha: 'a'.repeat(40), at: nowIso, text: 'Question 2' },
          ],
        }),
      ]),
    });
    const wideButton = summary(wide.container);
    const wideSignal = wideButton.querySelector(
      '[data-autofix-pr-badge-state="needsHuman"]',
    );
    expect(wideSignal?.textContent).toBe('Human 2');
    expect(wideSignal?.querySelector('svg')).not.toBeNull();
    expect(
      wideButton.querySelector('[data-pr-summary-status]')?.textContent,
    ).toBe('Checks failing (1)');
    expect(wideButton.getAttribute('aria-label')).toContain('Human 2');

    const compact = renderStatus({
      session,
      compact: true,
      autofixCtx: makeAutofixCtx([
        makeWatch(42, { checkedRecently: false, lastCheck: nowIso }),
      ]),
    });
    const compactButton = summary(compact.container);
    const compactSignal = compactButton.querySelector(
      '[data-autofix-pr-badge-state="overdue"]',
    );
    expect(compactSignal?.textContent).toBe('Late');
    expect(compactSignal?.querySelector('svg')).not.toBeNull();
    expect(
      compactButton
        .querySelector('[data-pr-attention-dot]')
        ?.getAttribute('data-pr-attention-tone'),
    ).toBe('danger');
    expect(compactButton.getAttribute('aria-label')).toContain('Late');
    expect(compactButton.getAttribute('aria-label')).toContain('Overdue');
    expect(compactButton.getAttribute('title')).toContain('Overdue');
  });
});
