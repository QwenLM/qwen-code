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
import { I18nProvider, useI18n } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  derivePrAttention,
  resetPrAttentionAckForTests,
} from '../utils/prAttention';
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

function renderStatus(overrides: Partial<HeaderStatusProps> = {}) {
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  mountedRoots.push(root);
  const initialProps: HeaderStatusProps = {
    session: makeSession([makePr(42)]),
    label: 'Ship PR status in the conversation',
    compact: false,
    onOpen: vi.fn(),
    ...overrides,
  };
  const render = (props: HeaderStatusProps) => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <SessionPrHeaderStatus {...props} />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  };
  act(() => render(initialProps));
  return {
    container,
    portalRoot,
    onOpen: initialProps.onOpen,
    rerender(nextOverrides: Partial<HeaderStatusProps>) {
      const nextProps = { ...initialProps, ...nextOverrides };
      act(() => render(nextProps));
    },
  };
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

  function renderHook(args: Partial<typeof baseArgs> = {}) {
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

  it('reports nothing to show when the item is disabled or no binding is openable', () => {
    for (const args of [
      { sessionPrHeaderItemVisible: false },
      { summary: makeSession([]) },
      { mainView: 'cockpit' },
      { isChatEmptyState: true },
    ]) {
      const { snapshots } = renderHook(args);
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
});
