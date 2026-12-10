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
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { resetPrAttentionAckForTests } from '../utils/prAttention';
import { SessionPrHeaderStatus } from './SessionPrHeaderStatus';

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
      <I18nProvider initialLanguage="en">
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

  it('opens the bottom action sheet on compact layouts and restores summary focus', async () => {
    const { container, portalRoot, onOpen } = renderStatus({ compact: true });
    const trigger = summary(container);

    act(() => trigger.click());

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();
    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet!.textContent).toContain('#42');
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
    expect(document.activeElement).toBe(trigger);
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

    rerender({ session: makeSession([makePr(43)]) });
    const current = summary(container);
    expect(current.textContent).toContain('#43');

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
    expect(trigger.textContent).toContain('Review required');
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
    const { container, rerender } = renderStatus({ session: initialSession });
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

    expect(trigger.querySelector('[data-pr-signal="comment"]')).not.toBeNull();
    expect(trigger.querySelector('[data-pr-signal="remote"]')).not.toBeNull();
  });
});
