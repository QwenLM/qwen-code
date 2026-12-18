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
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { derivePrAttention } from '../../utils/prAttention';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
import { useSessionPrRowActions } from './SessionPrActionControls';
import type { SessionPrActionHandlers } from './session-pr-actions';

vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const roots: Root[] = [];
const nowIso = '2026-12-14T02:00:00Z';

afterEach(() => {
  vi.useRealTimers();
  while (roots.length > 0) {
    const root = roots.pop()!;
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
});

function makePr(
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    state: 'open',
    activity: {
      observedAt: nowIso,
      headSha: 'a'.repeat(40),
      mergeable: 'mergeable',
      mergeStateStatus: 'behind',
      reviewDecision: 'changes_requested',
      ...overrides.activity,
    },
    ...overrides,
  };
}

function makeActions(
  overrides: Partial<SessionPrActionHandlers> = {},
): SessionPrActionHandlers {
  return {
    updateBranch: vi.fn(async () => ({
      updated: true,
      message: 'Updating pull request branch.',
    })),
    listBlockingReviews: vi.fn(async () => ({
      state: 'open' as const,
      headSha: 'a'.repeat(40),
      viewerLogin: 'wenshao',
      reviews: [
        {
          id: '6311345541',
          author: 'bot',
          submittedAt: nowIso,
          commitSha: 'a'.repeat(40),
          bodyExcerpt: 'Fix lint',
        },
      ],
    })),
    dismissReview: vi.fn(async () => ({
      dismissed: true,
      reviewId: '6311345541',
    })),
    ...overrides,
  };
}

function openRadixMenu(trigger: HTMLButtonElement) {
  act(() => {
    trigger.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: 'mouse',
      }),
    );
    trigger.click();
  });
}

function clickRadixMenuItem(item: HTMLElement) {
  act(() => {
    item.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: 'mouse',
      }),
    );
    item.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: 'mouse',
      }),
    );
    item.click();
  });
}

function MenuHarness(props: {
  pr: DaemonSessionPrInfo;
  prActions: SessionPrActionHandlers;
  onPrUpdated?: () => void;
}) {
  const actions = useSessionPrRowActions({
    sessionId: 'sess-menu-harness',
    pr: props.pr,
    catalogPr: props.pr,
    attention: derivePrAttention('sess-menu-harness', props.pr),
    prActions: props.prActions,
    onPrUpdated: props.onPrUpdated ?? vi.fn(),
  });
  return (
    <div>
      {actions.menuTrigger}
      {actions.footer}
    </div>
  );
}

describe('SessionPrActionControls overflow menu, live conflict, and SessionDetailsTooltip overlays', () => {
  it('opens overflow menu items for unapproved direct update, conflict disabled state, and dismiss dialog with focus hand-off', async () => {
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);

    const actions = makeActions();
    const pr = makePr();
    const renderPr = (nextPr: DaemonSessionPrInfo) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <MenuHarness pr={nextPr} prActions={actions} />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
    };

    renderPr(pr);
    const trigger = container.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
    )!;
    trigger.focus();

    // Unapproved behind PR triggers updateBranch directly from menu item.
    openRadixMenu(trigger);
    const updateItem = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-pr-menu-update-branch]',
    )!;
    expect(updateItem).not.toBeNull();
    await act(async () => {
      clickRadixMenuItem(updateItem);
      await Promise.resolve();
    });
    expect(actions.updateBranch).toHaveBeenCalledTimes(1);

    // Selecting Dismiss review opens the dialog and hands focus into it rather
    // than returning focus to the menu trigger.
    openRadixMenu(trigger);
    const dismissItem = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-pr-menu-dismiss-review]',
    )!;
    expect(dismissItem).not.toBeNull();
    await act(async () => {
      clickRadixMenuItem(dismissItem);
      await Promise.resolve();
    });
    const dialog = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-dismiss-review-dialog]',
    );
    expect(dialog).not.toBeNull();
    expect(document.activeElement).not.toBe(trigger);

    // Close dismiss dialog, switch PR to conflicting, and verify disabled item
    // shows conflict sub-label.
    const cancelBtn = Array.from(dialog!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Cancel'),
    )!;
    act(() => cancelBtn.click());

    renderPr(
      makePr({
        activity: {
          observedAt: nowIso,
          headSha: 'a'.repeat(40),
          mergeable: 'conflicting',
          mergeStateStatus: 'dirty',
          reviewDecision: 'changes_requested',
        },
      }),
    );
    openRadixMenu(trigger);
    const disabledUpdate = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-pr-menu-update-branch]',
    )!;
    expect(disabledUpdate.getAttribute('aria-disabled')).toBe('true');
    expect(disabledUpdate.textContent).toContain('conflict');
  });

  it('disables confirmation submit and shows conflict hint if a conflict arrives while Update Branch confirm dialog is open', () => {
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);

    const actions = makeActions();
    const approvedBehind = makePr({
      activity: {
        observedAt: nowIso,
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        mergeStateStatus: 'behind',
        reviewDecision: 'approved',
        approvedBy: ['alice'],
      },
    });
    const renderPr = (nextPr: DaemonSessionPrInfo) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <MenuHarness pr={nextPr} prActions={actions} />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
    };

    renderPr(approvedBehind);
    const trigger = container.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-actions-trigger="${approvedBehind.url}"]`,
    )!;
    openRadixMenu(trigger);
    clickRadixMenuItem(
      portalRoot.querySelector<HTMLElement>(
        '[data-web-shell-pr-menu-update-branch]',
      )!,
    );

    const submitBefore = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-update-branch-confirm-submit]',
    )!;
    expect(submitBefore.disabled).toBe(false);
    expect(
      portalRoot.querySelector(
        '[data-web-shell-update-branch-confirm-conflict]',
      ),
    ).toBeNull();

    // Live PR refresh reports a merge conflict while the dialog is still open.
    renderPr(
      makePr({
        activity: {
          observedAt: nowIso,
          headSha: 'a'.repeat(40),
          mergeable: 'conflicting',
          mergeStateStatus: 'dirty',
          reviewDecision: 'approved',
          approvedBy: ['alice'],
        },
      }),
    );

    const submitAfter = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-update-branch-confirm-submit]',
    )!;
    expect(submitAfter.disabled).toBe(true);
    expect(
      portalRoot.querySelector(
        '[data-web-shell-update-branch-confirm-conflict]',
      )?.textContent,
    ).toContain('conflict');
    act(() => submitAfter.click());
    expect(actions.updateBranch).not.toHaveBeenCalled();
  });

  it('keeps SessionDetailsTooltip mounted across portaled menu-to-dialog clicks and auto-closes hover card after overlay closes', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);

    const pr = makePr({
      activity: {
        observedAt: nowIso,
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        mergeStateStatus: 'behind',
        reviewDecision: 'approved',
        approvedBy: ['alice'],
      },
    });
    const session: DaemonSessionSummary = {
      sessionId: 'sess-overlay',
      displayName: 'Overlay Session',
      workspaceCwd: '/work/primary',
      prs: [pr],
    };
    const prActions = makeActions();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionDetailsTooltip
              session={session}
              label="Overlay Session"
              time="now"
              prActions={prActions}
            >
              <button type="button" data-test-anchor="">
                Row
              </button>
            </SessionDetailsTooltip>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const anchor = container.querySelector<HTMLElement>(
      '[data-slot="popover-anchor"]',
    )!;
    act(() => {
      anchor.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(350);
    });
    const detailsContent = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-details-content]',
    )!;
    expect(detailsContent).not.toBeNull();

    // Open overflow menu -> click Update Branch (approved -> confirm dialog).
    const trigger = detailsContent.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
    )!;
    openRadixMenu(trigger);
    const menuItem = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-pr-menu-update-branch]',
    )!;
    clickRadixMenuItem(menuItem);

    // Popover details remain mounted and confirm dialog is mounted above it.
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector('[data-web-shell-update-branch-confirm-dialog]'),
    ).not.toBeNull();

    // Pointer leaves popover while dialog is open: card must stay open well
    // past the 100ms hover-close delay.
    act(() => {
      detailsContent.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
      vi.advanceTimersByTime(500);
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();

    // Close the confirm dialog without re-entering the hover card: the
    // MutationObserver re-arms the 100ms close timer and closes the hover card.
    const confirmDialog = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-update-branch-confirm-dialog]',
    )!;
    const cancelBtn = Array.from(confirmDialog.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Cancel'),
    )!;
    await act(async () => {
      cancelBtn.click();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();
  });

  it('ignores in-flight updateBranch resolution after unmount instead of calling onPrUpdated', async () => {
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);

    let resolveUpdate!: (value: {
      updated: boolean;
      message: string;
      pr: DaemonSessionPrInfo;
    }) => void;
    const onPrUpdated = vi.fn();
    const pr = makePr();
    const actions = makeActions({
      updateBranch: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveUpdate = resolve;
          }),
      ),
    });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <MenuHarness
              pr={pr}
              prActions={actions}
              onPrUpdated={onPrUpdated}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
    )!;
    openRadixMenu(trigger);
    clickRadixMenuItem(
      portalRoot.querySelector<HTMLElement>(
        '[data-web-shell-pr-menu-update-branch]',
      )!,
    );
    expect(actions.updateBranch).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    await act(async () => {
      resolveUpdate({
        updated: true,
        message: 'Done',
        pr: makePr({
          activity: {
            observedAt: nowIso,
            headSha: 'b'.repeat(40),
            mergeStateStatus: 'clean',
          },
        }),
      });
      await Promise.resolve();
    });

    expect(onPrUpdated).not.toHaveBeenCalled();
  });

  it('auto-closes hover SessionDetailsTooltip after modal overlay closes even when body pointer-events:none suppressed pointerleave', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);

    const pr = makePr({
      activity: {
        observedAt: nowIso,
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        mergeStateStatus: 'behind',
        reviewDecision: 'approved',
        approvedBy: ['alice'],
      },
    });
    const session: DaemonSessionSummary = {
      sessionId: 'sess-modal-pointer',
      displayName: 'Modal Pointer Session',
      workspaceCwd: '/work/primary',
      prs: [pr],
    };

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionDetailsTooltip
              session={session}
              label="Modal Pointer Session"
              time="now"
              prActions={makeActions()}
            >
              <button type="button" data-test-anchor="">
                Row
              </button>
            </SessionDetailsTooltip>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const anchor = container.querySelector<HTMLElement>(
      '[data-slot="popover-anchor"]',
    )!;
    act(() => {
      anchor.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(350);
    });
    const detailsContent = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-details-content]',
    )!;
    expect(detailsContent).not.toBeNull();
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(10, 40, 200, 32),
    );
    vi.spyOn(detailsContent, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(220, 40, 280, 180),
    );

    const trigger = detailsContent.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
    )!;
    openRadixMenu(trigger);
    clickRadixMenuItem(
      portalRoot.querySelector<HTMLElement>(
        '[data-web-shell-pr-menu-update-branch]',
      )!,
    );
    // Flush MutationObserver microtask after overlay mounts.
    await act(async () => {
      await Promise.resolve();
    });

    // Simulate real Chromium modal dialog: NO pointerleave fires on detailsContent,
    // only a window pointermove at the centered dialog (outside anchor & popover).
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          clientX: 640,
          clientY: 400,
        }),
      );
    });

    const confirmDialog = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-update-branch-confirm-dialog]',
    )!;
    const cancelBtn = Array.from(confirmDialog.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Cancel'),
    )!;
    await act(async () => {
      cancelBtn.click();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();
  });

  it.each([
    {
      outcome: 'resolved' as const,
      feedbackKind: 'success' as const,
      expectedSnippet: 'Branch updated',
    },
    {
      outcome: 'rejected' as const,
      feedbackKind: 'error' as const,
      expectedSnippet: 'Branch protection rejected update',
    },
  ])(
    'keeps hover SessionDetailsTooltip mounted to show $outcome update feedback after an in-flight pointer-leave, then releases the keep-alive',
    async ({ outcome, feedbackKind, expectedSnippet }) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      const portalRoot = document.createElement('div');
      document.body.append(container, portalRoot);
      const root = createRoot(container);
      roots.push(root);

      let resolveUpdate!: (value: {
        updated: boolean;
        message: string;
      }) => void;
      let rejectUpdate!: (reason?: unknown) => void;
      const pr = makePr({
        activity: {
          observedAt: nowIso,
          headSha: 'a'.repeat(40),
          mergeable: 'mergeable',
          mergeStateStatus: 'behind',
          reviewDecision: 'changes_requested',
        },
      });
      const session: DaemonSessionSummary = {
        sessionId: `sess-feedback-keepalive-${outcome}`,
        displayName: 'Feedback Keepalive Session',
        workspaceCwd: '/work/primary',
        prs: [pr],
      };
      const prActions = makeActions({
        updateBranch: vi.fn(
          () =>
            new Promise((resolve, reject) => {
              resolveUpdate = resolve;
              rejectUpdate = reject;
            }),
        ),
      });

      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <SessionDetailsTooltip
                session={session}
                label="Feedback Keepalive Session"
                time="now"
                prActions={prActions}
              >
                <button type="button" data-test-anchor="">
                  Row
                </button>
              </SessionDetailsTooltip>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });

      const anchor = container.querySelector<HTMLElement>(
        '[data-slot="popover-anchor"]',
      )!;
      act(() => {
        anchor.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(350);
      });
      const detailsContent = portalRoot.querySelector<HTMLElement>(
        '[data-web-shell-session-details-content]',
      )!;
      expect(detailsContent).not.toBeNull();
      vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(10, 40, 200, 32),
      );
      vi.spyOn(detailsContent, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(220, 40, 280, 180),
      );

      const updateButton = detailsContent.querySelector<HTMLButtonElement>(
        `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
      )!;
      await act(async () => {
        updateButton.click();
        await Promise.resolve();
      });
      expect(prActions.updateBranch).toHaveBeenCalledTimes(1);

      // Pointer leaves while the request is still in flight.
      act(() => {
        detailsContent.dispatchEvent(
          new PointerEvent('pointerout', { bubbles: true }),
        );
        window.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            clientX: 640,
            clientY: 400,
          }),
        );
        vi.advanceTimersByTime(500);
      });
      expect(
        portalRoot.querySelector('[data-web-shell-session-details-content]'),
      ).not.toBeNull();

      // Settle while the pointer is already outside.
      await act(async () => {
        if (outcome === 'resolved') {
          resolveUpdate({
            updated: true,
            message: 'Updating pull request branch.',
          });
        } else {
          rejectUpdate(new Error('Branch protection rejected update'));
        }
        await Promise.resolve();
      });
      expect(
        portalRoot.querySelector(
          `[data-web-shell-session-pr-action-feedback="${feedbackKind}"]`,
        )?.textContent,
      ).toContain(expectedSnippet);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(
        portalRoot.querySelector('[data-web-shell-session-details-content]'),
      ).not.toBeNull();
      expect(
        portalRoot.querySelector(
          `[data-web-shell-session-pr-action-feedback="${feedbackKind}"]`,
        )?.textContent,
      ).toContain(expectedSnippet);

      // Once the feedback keep-alive expires, the tooltip closes as usual.
      act(() => {
        vi.advanceTimersByTime(3_800);
      });
      await act(async () => {
        await Promise.resolve();
      });
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(
        portalRoot.querySelector('[data-web-shell-session-details-content]'),
      ).toBeNull();
    },
  );

  it('does not auto-close hover SessionDetailsTooltip when a non-PR-action aria-expanded watch trigger collapses', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);

    const pr = makePr();
    const session: DaemonSessionSummary = {
      sessionId: 'sess-watch-contract',
      displayName: 'Watch Contract Session',
      workspaceCwd: '/work/primary',
      prs: [pr],
    };

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionDetailsTooltip
              session={session}
              label="Watch Contract Session"
              time="now"
              prActions={makeActions()}
            >
              <button type="button" data-test-anchor="">
                Row
              </button>
            </SessionDetailsTooltip>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const anchor = container.querySelector<HTMLElement>(
      '[data-slot="popover-anchor"]',
    )!;
    act(() => {
      anchor.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(350);
    });
    const detailsContent = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-details-content]',
    )!;
    expect(detailsContent).not.toBeNull();

    const fakeWatchBtn = document.createElement('button');
    fakeWatchBtn.setAttribute('data-autofix-pr-state', 'active');
    fakeWatchBtn.setAttribute('aria-expanded', 'true');
    detailsContent.appendChild(fakeWatchBtn);
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      detailsContent.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
      vi.advanceTimersByTime(250);
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();

    await act(async () => {
      fakeWatchBtn.setAttribute('aria-expanded', 'false');
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();
  });
});
