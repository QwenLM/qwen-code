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
  acknowledgePrAttention,
  derivePrAttention,
  resetPrAttentionAckForTests,
} from '../utils/prAttention';
import {
  isHeaderPrEligible,
  isSessionSidebarVisible,
  resolveHeaderPrSession,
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

describe('SessionPrHeaderStatus', () => {
  it('renders no summary without an openable PR binding', () => {
    const { container } = renderStatus({
      session: makeSession([
        { number: 7, url: 'javascript:alert(1)', state: 'open' },
      ]),
    });

    expect(
      container.querySelector('[data-web-shell-session-pr-summary]'),
    ).toBeNull();
  });

  it('shows the latest PR and opens every binding newest-first without refreshing twice', () => {
    const session = makeSession([
      makePr(100, { state: 'closed' }),
      makePr(200, {
        activity: {
          observedAt: nowIso,
          commentsObservedAt: nowIso,
          headSha: 'b'.repeat(40),
          mergeable: 'conflicting',
          checks: 'failing',
          failingChecks: ['CI / unit'],
          reviewDecision: 'changes_requested',
        },
      }),
    ]);
    const { container, portalRoot, onOpen } = renderStatus({ session });
    const trigger = summary(container);

    expect(trigger.hasAttribute('data-web-shell-pr-badge')).toBe(false);
    expect(trigger.hasAttribute('data-pr-summary-terminal')).toBe(false);
    expect(trigger.textContent).toContain('#200 +1');
    expect(trigger.textContent).toContain('Merge conflict');
    expect(trigger.getAttribute('aria-label')).toContain('CI failing (1)');
    expect(trigger.getAttribute('aria-label')).toContain('Changes requested');

    act(() => trigger.click());

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).toBeNull();
    const dialog = portalRoot.querySelector(
      '[data-web-shell-session-details-content]',
    );
    expect(dialog).not.toBeNull();
    const groups = Array.from(
      dialog!.querySelectorAll('[data-web-shell-session-pr-group]'),
    );
    expect(
      groups.map((group) =>
        group.getAttribute('data-web-shell-session-pr-group'),
      ),
    ).toEqual(['200', '100']);
    expect(dialog!.textContent).toContain('CI / unit');
  });

  it('renders a compact single-icon action on mobile, opens the bottom sheet, and restores focus', async () => {
    const session = makeSession([
      makePr(42, {
        activity: {
          observedAt: nowIso,
          commentsObservedAt: nowIso,
          headSha: 'b'.repeat(40),
          mergeable: 'conflicting',
          checks: 'failing',
          failingChecks: ['CI / unit'],
        },
      }),
    ]);
    const { container, portalRoot, onOpen } = renderStatus({
      session,
      compact: true,
      actionClassName: 'host-header-action',
    });
    const trigger = summary(container);

    expect(trigger.classList.contains('host-header-action')).toBe(true);
    expect(trigger.textContent).toBe('');
    expect(trigger.querySelector('svg')).not.toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.querySelector('[data-pr-summary-status]')).toBeNull();
    expect(trigger.getAttribute('aria-label')).toContain('#42');
    expect(trigger.getAttribute('aria-label')).toContain('Merge conflict');
    expect(trigger.getAttribute('title')).toBe(
      trigger.getAttribute('aria-label'),
    );
    const dot = trigger.querySelector('[data-pr-attention-dot]');
    expect(dot).not.toBeNull();
    expect(dot!.getAttribute('data-pr-attention-tone')).toBe('danger');
    expect(dot!.hasAttribute('data-pr-attention-pulse')).toBe(false);

    act(() => trigger.click());

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();
    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet!.textContent).toContain('#42');
    expect(sheet!.textContent).toContain('Merge conflict');
    expect(sheet!.textContent).not.toContain('Pin');
    const close = Array.from(sheet!.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'close',
    );
    expect(close).toBeDefined();

    await act(async () => {
      close!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('ranks merge blockers and review feedback ahead of approved and pending CI in the desktop pill primary label', () => {
    const { container, rerender } = renderStatus({
      compact: false,
      session: makeSession([
        makePr(52, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'a'.repeat(40),
            mergeable: 'mergeable',
            mergeStateStatus: 'behind',
            reviewDecision: 'approved',
          },
        }),
      ]),
    });
    expect(
      container.querySelector('[data-pr-summary-status]')?.textContent,
    ).toBe('Branch behind base');

    rerender({
      compact: false,
      session: makeSession([
        makePr(53, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'b'.repeat(40),
            mergeable: 'mergeable',
            mergeStateStatus: 'blocked',
            reviewDecision: 'approved',
          },
        }),
      ]),
    });
    expect(
      container.querySelector('[data-pr-summary-status]')?.textContent,
    ).toBe('Blocked by merge rules');

    rerender({
      compact: false,
      session: makeSession([
        makePr(54, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'c'.repeat(40),
            mergeable: 'mergeable',
            checks: 'pending',
            unresolvedReviewThreads: 2,
          },
        }),
      ]),
    });
    expect(
      container.querySelector('[data-pr-summary-status]')?.textContent,
    ).toBe('2 unresolved review threads');

    rerender({
      compact: false,
      session: makeSession([
        makePr(55, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'd'.repeat(40),
            mergeable: 'mergeable',
            checks: 'pending',
            reviewDecision: 'changes_requested',
          },
        }),
      ]),
    });
    expect(
      container.querySelector('[data-pr-summary-status]')?.textContent,
    ).toBe('Changes requested');
  });

  it('guards resolveHeaderPrSession against mismatched session ids, missing openable PRs, and propagates active prompts', () => {
    const session = makeSession([makePr(60)]);
    expect(
      resolveHeaderPrSession(session, 'other-session', false),
    ).toBeUndefined();
    expect(resolveHeaderPrSession(session, undefined, false)).toBeUndefined();
    expect(
      resolveHeaderPrSession(makeSession([]), session.sessionId, false),
    ).toBeUndefined();
    expect(
      resolveHeaderPrSession(
        makeSession([makePr(61, { url: 'javascript:alert(1)' })]),
        session.sessionId,
        false,
      ),
    ).toBeUndefined();
    expect(resolveHeaderPrSession(session, session.sessionId, false)).toBe(
      session,
    );
    expect(
      resolveHeaderPrSession(session, session.sessionId, true)?.hasActivePrompt,
    ).toBe(true);
  });

  it('prioritizes compact attention dot semantics across warning, pending CI, ready, blocked, info, and terminal states', () => {
    // Warning (unresolved threads) outranks pending CI so actionable review feedback is not masked.
    const { container, rerender } = renderStatus({
      compact: true,
      session: makeSession([
        makePr(50, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'a'.repeat(40),
            mergeable: 'mergeable',
            checks: 'pending',
            unresolvedReviewThreads: 2,
          },
        }),
      ]),
    });
    let dot = summary(container).querySelector('[data-pr-attention-dot]');
    expect(dot?.getAttribute('data-pr-attention-tone')).toBe('warning');
    expect(dot?.hasAttribute('data-pr-attention-pulse')).toBe(false);

    // Pending CI outranks approved so an in-flight run never displays a green ready dot.
    rerender({
      compact: true,
      session: makeSession([
        makePr(51, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'b'.repeat(40),
            mergeable: 'mergeable',
            checks: 'pending',
            reviewDecision: 'approved',
          },
        }),
      ]),
    });
    dot = summary(container).querySelector('[data-pr-attention-dot]');
    expect(dot?.getAttribute('data-pr-attention-tone')).toBe('muted');
    expect(dot?.hasAttribute('data-pr-attention-pulse')).toBe(true);

    // Merge-blocked alone is a static muted dot, never danger and never pulsing.
    rerender({
      compact: true,
      session: makeSession([
        makePr(56, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'e'.repeat(40),
            mergeable: 'mergeable',
            mergeStateStatus: 'blocked',
          },
        }),
      ]),
    });
    dot = summary(container).querySelector('[data-pr-attention-dot]');
    expect(dot?.getAttribute('data-pr-attention-tone')).toBe('muted');
    expect(dot?.hasAttribute('data-pr-attention-pulse')).toBe(false);

    // Review-required alone is likewise a static muted dot.
    rerender({
      compact: true,
      session: makeSession([
        makePr(57, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'f'.repeat(40),
            mergeable: 'mergeable',
            reviewDecision: 'review_required',
          },
        }),
      ]),
    });
    dot = summary(container).querySelector('[data-pr-attention-dot]');
    expect(dot?.getAttribute('data-pr-attention-tone')).toBe('muted');
    expect(dot?.hasAttribute('data-pr-attention-pulse')).toBe(false);

    // Approved but behind base stays a static muted dot rather than a green dot.
    rerender({
      compact: true,
      session: makeSession([
        makePr(52, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'c'.repeat(40),
            mergeable: 'mergeable',
            mergeStateStatus: 'behind',
            reviewDecision: 'approved',
          },
        }),
      ]),
    });
    dot = summary(container).querySelector('[data-pr-attention-dot]');
    expect(dot?.getAttribute('data-pr-attention-tone')).toBe('muted');
    expect(dot?.hasAttribute('data-pr-attention-pulse')).toBe(false);

    // Clean ready-to-merge PR renders a static green dot.
    rerender({
      compact: true,
      session: makeSession([
        makePr(53, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'd'.repeat(40),
            mergeable: 'mergeable',
            mergeStateStatus: 'clean',
            checks: 'passing',
            reviewDecision: 'approved',
          },
        }),
      ]),
    });
    dot = summary(container).querySelector('[data-pr-attention-dot]');
    expect(dot?.getAttribute('data-pr-attention-tone')).toBe('success');
    expect(dot?.hasAttribute('data-pr-attention-pulse')).toBe(false);

    // Unread comment/remote update without higher-priority signals renders an info dot.
    rerender({
      compact: true,
      session: makeSession([
        makePr(55, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'a'.repeat(40),
            latestComment: {
              id: 'c-1',
              createdAt: nowIso,
              author: 'octocat',
            },
          },
        }),
      ]),
    });
    rerender({
      compact: true,
      session: makeSession([
        makePr(55, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'e'.repeat(40),
            latestComment: {
              id: 'c-2',
              createdAt: nowIso,
              author: 'octocat',
            },
          },
        }),
      ]),
    });
    dot = summary(container).querySelector('[data-pr-attention-dot]');
    expect(dot?.getAttribute('data-pr-attention-tone')).toBe('info');
    expect(dot?.hasAttribute('data-pr-attention-pulse')).toBe(false);

    // Terminal merged PR renders subdued with no extra attention dot.
    rerender({
      compact: true,
      session: makeSession([makePr(54, { state: 'merged' })]),
    });
    const terminalTrigger = summary(container);
    expect(terminalTrigger.hasAttribute('data-pr-summary-terminal')).toBe(true);
    expect(terminalTrigger.querySelector('[data-pr-attention-dot]')).toBeNull();
  });

  it('closes the old presentation when crossing the compact boundary', () => {
    const { container, portalRoot, rerender, onOpen } = renderStatus();
    const trigger = summary(container);
    act(() => trigger.click());
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();

    rerender({ compact: true });

    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();
    expect(
      portalRoot.querySelector(
        '[data-web-shell-session-action-sheet][data-state="open"]',
      ),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-session-pr-summary]'),
    ).toHaveLength(1);
    expect(onOpen).toHaveBeenCalledTimes(1);

    // Crossing back to the original breakpoint must not resurrect the dismissed popover.
    rerender({ compact: false });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('does not resurrect a dismissed mobile sheet after compact -> wide -> compact round-trip', () => {
    const { container, portalRoot, rerender, onOpen } = renderStatus({
      compact: true,
    });
    act(() => summary(container).click());
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).not.toBeNull();

    rerender({ compact: false });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();

    rerender({ compact: true });
    expect(
      portalRoot.querySelector(
        '[data-web-shell-session-action-sheet][data-state="open"]',
      ),
    ).toBeNull();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('falls back to a subdued lifecycle label when no attention item exists', () => {
    const { container } = renderStatus({
      session: makeSession([makePr(76, { state: 'merged' })]),
    });

    const trigger = summary(container);
    expect(trigger.textContent).toContain('#76');
    expect(trigger.hasAttribute('data-pr-summary-terminal')).toBe(true);
    expect(
      container.querySelector('[data-pr-summary-status]')?.textContent,
    ).toBe('Merged');
  });

  it('restores focus to the current summary when the PR list updates while the sheet is open', async () => {
    const { container, portalRoot, rerender } = renderStatus({
      compact: true,
    });
    const trigger = summary(container);
    act(() => trigger.click());
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).not.toBeNull();

    rerender({ compact: true, session: makeSession([makePr(43)]) });
    const current = summary(container);
    expect(current.getAttribute('aria-label')).toContain('#43');

    const close = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-action-sheet] button[aria-label="close"]',
    );
    expect(close).not.toBeNull();
    await act(async () => {
      close!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(document.activeElement).toBe(current);
  });

  it('includes review_required, behind, and merge_blocked visible labels in aria-label and omits empty status spans', () => {
    const { container, rerender } = renderStatus({
      session: makeSession([
        makePr(201, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'd'.repeat(40),
            mergeable: 'mergeable',
            mergeStateStatus: 'behind',
            reviewDecision: 'review_required',
          },
        }),
      ]),
    });

    const trigger = summary(container);
    // The shared chain ranks behind above review_required, so the visible
    // primary is the branch state while both labels stay on the aria-label.
    expect(trigger.textContent).toContain('Branch behind base');
    expect(trigger.getAttribute('aria-label')).toContain('Review required');
    expect(trigger.getAttribute('aria-label')).toContain('Branch behind base');

    rerender({
      session: makeSession([
        makePr(202, {
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'e'.repeat(40),
            mergeable: 'mergeable',
            mergeStateStatus: 'blocked',
          },
        }),
      ]),
    });
    expect(summary(container).getAttribute('aria-label')).toContain(
      'Blocked by merge rules',
    );

    rerender({ session: makeSession([makePr(203, { state: 'open' })]) });
    expect(container.querySelector('[data-pr-summary-status]')).toBeNull();
  });

  it('does not acknowledge new comments or remote updates by opening details', () => {
    const initialSession = makeSession([
      makePr(42, {
        activity: {
          observedAt: nowIso,
          commentsObservedAt: nowIso,
          headSha: 'a'.repeat(40),
          latestComment: {
            id: 'comment-1',
            createdAt: nowIso,
            author: 'octocat',
          },
        },
      }),
    ]);
    const { container, portalRoot, rerender } = renderStatus({
      session: initialSession,
    });
    const updatedSession = makeSession([
      makePr(42, {
        activity: {
          observedAt: nowIso,
          commentsObservedAt: nowIso,
          headSha: 'b'.repeat(40),
          latestComment: {
            id: 'comment-2',
            createdAt: nowIso,
            author: 'octocat',
          },
        },
      }),
    ]);
    rerender({ session: updatedSession });
    const trigger = summary(container);
    expect(trigger.querySelector('[data-pr-signal="comment"]')).not.toBeNull();
    expect(trigger.querySelector('[data-pr-signal="remote"]')).not.toBeNull();

    act(() => trigger.click());

    // The details must actually open, otherwise the post-click assertions
    // below would hold vacuously with a broken open path.
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();
    expect(trigger.querySelector('[data-pr-signal="comment"]')).not.toBeNull();
    expect(trigger.querySelector('[data-pr-signal="remote"]')).not.toBeNull();
  });

  it('keeps a new comment on a non-latest binding flagged after the details open', () => {
    const laterIso = new Date(Date.now() + 60_000).toISOString();
    const initialSession = makeSession([
      makePr(100, {
        activity: {
          observedAt: nowIso,
          commentsObservedAt: nowIso,
          headSha: 'a'.repeat(40),
          latestComment: {
            id: 'comment-1',
            createdAt: nowIso,
            author: 'octocat',
          },
        },
      }),
      makePr(200),
    ]);
    const { container, portalRoot, rerender } = renderStatus({
      session: initialSession,
      compact: true,
    });
    // The header baselines every openable binding, not just the latest.
    const updatedSession = makeSession([
      makePr(100, {
        activity: {
          observedAt: laterIso,
          commentsObservedAt: laterIso,
          headSha: 'a'.repeat(40),
          latestComment: {
            id: 'comment-2',
            createdAt: laterIso,
            author: 'octocat',
          },
        },
      }),
      makePr(200),
    ]);
    rerender({ session: updatedSession, compact: true });
    act(() => summary(container).click());
    const group = portalRoot.querySelector(
      '[data-web-shell-session-pr-group="100"]',
    );
    expect(group).not.toBeNull();
    expect(group!.querySelector('[data-pr-signal="comment"]')).not.toBeNull();
  });

  it('refreshes the memoized attention from the acknowledgement store without a prop change', () => {
    const activity = {
      observedAt: nowIso,
      commentsObservedAt: nowIso,
      headSha: 'a'.repeat(40),
      latestComment: {
        id: 'comment-1',
        createdAt: nowIso,
        author: 'octocat',
      },
    };
    const { container, rerender } = renderStatus({
      session: makeSession([makePr(42, { activity })]),
      compact: true,
    });
    const newerPr = makePr(42, {
      activity: {
        ...activity,
        latestComment: {
          id: 'comment-2',
          createdAt: new Date(Date.parse(nowIso) + 60_000).toISOString(),
          author: 'octocat',
        },
      },
    });
    const newerSession = makeSession([newerPr]);
    rerender({ session: newerSession, compact: true });
    const dot = () =>
      container.querySelector('[data-pr-attention-dot]') ?? null;
    expect(dot()?.getAttribute('data-pr-attention-tone')).toBe('info');
    // Acknowledging only notifies the store — no prop changes — so a derivation
    // memoized without that signal would keep showing the stale comment dot.
    act(() => {
      acknowledgePrAttention(newerSession.sessionId, newerPr);
    });
    expect(dot()?.getAttribute('data-pr-attention-tone') ?? null).not.toBe(
      'info',
    );
  });

  it('hands focus to a live header control when unmounted with the sheet open', () => {
    const header = document.createElement('div');
    header.setAttribute('data-testid', 'chat-context-header');
    const headerButton = document.createElement('button');
    headerButton.type = 'button';
    header.append(headerButton);
    document.body.append(header);
    const { container } = renderStatus({ compact: true });
    act(() => summary(container).click());
    expect(
      document.querySelector('[data-web-shell-session-action-sheet]'),
    ).not.toBeNull();
    // Unmounting with the drawer open destroys it without a close transition;
    // focus must not fall to <body>.
    const root = mountedRoots.at(-1)!;
    act(() => root.unmount());
    expect(document.activeElement).toBe(headerButton);
    expect(headerButton.isConnected).toBe(true);
    header.remove();
  });

  it('hands focus to a live header control when unmounted with the desktop popover open', () => {
    const header = document.createElement('div');
    header.setAttribute('data-testid', 'chat-context-header');
    const headerButton = document.createElement('button');
    headerButton.type = 'button';
    header.append(headerButton);
    document.body.append(header);
    const { container, portalRoot } = renderStatus();
    act(() => summary(container).click());
    const dialog = portalRoot.querySelector(
      '[data-web-shell-session-details-content]',
    );
    expect(dialog).not.toBeNull();
    // The wide variant has no sheet, and the tooltip's own unmount fallback
    // needs a `[data-web-shell-session-panel]` ancestor the chat header lacks.
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).toBeNull();
    act(() => mountedRoots.at(-1)!.unmount());
    expect(document.activeElement).toBe(headerButton);
    header.remove();
  });

  it('leaves focus alone when unmounted with no presentation open', () => {
    const header = document.createElement('div');
    header.setAttribute('data-testid', 'chat-context-header');
    const headerButton = document.createElement('button');
    headerButton.type = 'button';
    header.append(headerButton);
    document.body.append(header);
    const composer = document.createElement('button');
    composer.type = 'button';
    document.body.append(composer);
    // Revealing the sidebar or unbinding unmounts the pill with nothing open;
    // the handoff must not yank focus out of the composer then.
    for (const compact of [true, false]) {
      renderStatus({ compact });
      act(() => composer.focus());
      expect(document.activeElement).toBe(composer);
      act(() => mountedRoots.at(-1)!.unmount());
      expect(document.activeElement).toBe(composer);
    }
    header.remove();
    composer.remove();
  });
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
