// @vitest-environment jsdom

import {
  act,
  createRef,
  forwardRef,
  useState,
  type ComponentProps,
} from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  SessionDetailsContent,
  SessionDetailsTooltip,
} from './SessionDetailsTooltip';
import { SessionPrBadge } from '../SessionPrBadge';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import { Button } from '../ui/button';
import { WebShellPortalRootContext } from '../../portalRoot';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import styles from '../SessionPrStateIcon.module.css';
import { SidebarHoverSuppressionContext } from './sidebar-hover-suppression';

const openerState = vi.hoisted(() => ({ handle: false, callOnOpened: false }));
vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener:
    () =>
    (
      _event: unknown,
      _url: string | undefined,
      options?: { onOpened?: () => void },
    ) => {
      if (!openerState.handle) return false;
      if (openerState.callOnOpened) options?.onOpened?.();
      return true;
    },
}));

const popoverContentProps = vi.hoisted(() => vi.fn());
vi.mock('../ui/popover', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ui/popover')>();
  return {
    ...actual,
    PopoverContent: forwardRef<
      HTMLDivElement,
      ComponentProps<typeof actual.PopoverContent>
    >(function ObservedPopoverContent(props, ref) {
      popoverContentProps(props);
      return <actual.PopoverContent {...props} ref={ref} />;
    }),
  };
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function openDetails(container: HTMLElement) {
  const trigger = container.querySelector('button');
  if (!trigger) throw new Error('trigger was not rendered');
  await act(async () => {
    trigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, 'clipboard');
  document.body.replaceChildren();
});

describe('SessionDetailsTooltip', () => {
  it.each([
    [
      {
        hasActivePrompt: true,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: true,
      },
      'Needs approval',
    ],
    [
      { hasActivePrompt: true, isWaitingForUserQuestion: true },
      'User input needed',
    ],
    [{ hasActivePrompt: true, activeWorkState: 'active' as const }, 'Running'],
    // A plain running turn must not claim background work: `toContain` alone
    // cannot catch an unconditional composition, so this row also rejects it.
    [{ hasActivePrompt: true, hasRunningBackgroundTasks: false }, 'Running'],
    [
      { isWaitingForPermission: true, hasRunningBackgroundTasks: true },
      'Needs approval · Background tasks running',
    ],
    [
      { isWaitingForUserQuestion: true, hasRunningBackgroundTasks: true },
      'User input needed · Background tasks running',
    ],
    [{ activeWorkState: 'active' as const }, 'Active work'],
    [{ activeWorkState: 'unknown' as const }, 'Background activity unknown'],
  ])(
    'prioritizes blocked states over an active prompt: %s',
    async (flags, expected) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() =>
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'status',
                  workspaceCwd: '/workspace',
                  ...flags,
                }}
                label="Session"
                time=""
                completedUnread={false}
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          ),
        );
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details?.textContent).toContain(expected);
        if (expected !== 'Running')
          expect(details?.textContent).not.toContain('Running');
        if (flags.hasRunningBackgroundTasks === false)
          expect(details?.textContent).not.toContain('Background');
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it.each([
    // The row shows the unread dot instead of the running dot once a turn
    // completes unread, even if a new prompt is already in flight.
    [{ hasActivePrompt: true }, 'Finished', 'Running'],
    [{ activeWorkState: 'active' as const }, 'Finished', 'Active work'],
    [
      { activeWorkState: 'unknown' as const },
      'Finished',
      'Background activity unknown',
    ],
    // The background dot outranks the unread dot on the row.
    [
      { hasRunningBackgroundTasks: true },
      'Background tasks running',
      'Finished',
    ],
    // Unread dot with a turn in flight: the hidden background dot is named
    // by the suffix, exactly as in the running arm.
    [
      { hasActivePrompt: true, hasRunningBackgroundTasks: true },
      'Finished · Background tasks running',
      undefined,
    ],
    // Blocked states stay pinned above the unread dot.
    [{ isWaitingForPermission: true }, 'Needs approval', 'Finished'],
    [{ isWaitingForUserQuestion: true }, 'User input needed', 'Finished'],
    [{}, 'Finished', 'Idle'],
  ])(
    'mirrors the row unread-dot precedence: %s',
    async (flags, expected, rejected) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() =>
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'status',
                  workspaceCwd: '/workspace',
                  ...flags,
                }}
                label="Session"
                time=""
                completedUnread
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          ),
        );
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details?.textContent).toContain(expected);
        if (rejected) expect(details?.textContent).not.toContain(rejected);
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it.each([
    [
      { hasActivePrompt: true },
      false,
      'Running',
      'running',
      'sessionStatusDotRunning',
    ],
    [
      { hasRunningBackgroundTasks: true },
      false,
      'Background tasks running',
      'background',
      'sessionBackgroundRunning',
    ],
    // A turn in flight takes precedence over the background-only glyph, so the
    // combined label carries the running spinner while naming background work.
    [
      { hasActivePrompt: true, hasRunningBackgroundTasks: true },
      false,
      'Running · Background tasks running',
      'running',
      'sessionStatusDotRunning',
    ],
    [
      { hasActivePrompt: true, isWaitingForPermission: true },
      false,
      'Needs approval',
      'approval',
      'sessionApprovalDot',
    ],
    [
      { hasRunningBackgroundTasks: true, isWaitingForUserQuestion: true },
      false,
      'User input needed · Background tasks running',
      'question',
      'sessionQuestionDot',
    ],
    [{ hasTurnError: true }, false, 'Error', 'error', 'sessionErrorDot'],
    [{}, false, 'Idle', null, null],
    // The unread dot outranks a stale running cue and echoes the static blue dot.
    [{ hasActivePrompt: true }, true, 'Finished', 'unread', 'sessionStatusDot'],
    // The background icon outranks the unread dot, in the popover as on the row.
    [
      { hasRunningBackgroundTasks: true },
      true,
      'Background tasks running',
      'background',
      'sessionBackgroundRunning',
    ],
  ])(
    'mirrors the sidebar row status icon: %s',
    async (flags, unread, expected, expectedKind, expectedClass) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() =>
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'status-dot',
                  workspaceCwd: '/workspace',
                  ...flags,
                }}
                label="Session"
                time=""
                completedUnread={unread}
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          ),
        );
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details?.textContent).toContain(expected);
        const slot = details?.querySelector(
          '[class*="sessionDetailsStatusDot"]',
        );
        if (expectedKind && expectedClass) {
          expect(slot).not.toBeNull();
          const icon = slot?.querySelector(
            `[data-web-shell-session-status-icon="${expectedKind}"]`,
          );
          expect(icon).not.toBeNull();
          expect(
            slot?.querySelector(`[class*="${expectedClass}"]`),
          ).not.toBeNull();
          if (expectedKind === 'running') {
            expect(
              slot?.querySelector('[class*="sessionBackgroundRunning"]'),
            ).toBeNull();
          } else if (expectedKind === 'background') {
            expect(
              slot?.querySelector('[class*="sessionStatusDotRunning"]'),
            ).toBeNull();
          }
          expect(details?.querySelector('svg.lucide-radio-tower')).toBeNull();
        } else {
          expect(slot).toBeNull();
          expect(
            details?.querySelector('svg.lucide-radio-tower'),
          ).not.toBeNull();
        }
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it.each([
    [true, 'Custom · Background tasks running'],
    [false, 'Custom'],
  ])(
    'override label keeps the hidden-background suffix (background=%s)',
    async (background, expected) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() =>
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'override',
                  workspaceCwd: '/workspace',
                  hasRunningBackgroundTasks: background,
                }}
                label="Session"
                time=""
                completedUnread={false}
                statusLabel="Custom"
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          ),
        );
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details?.textContent).toContain(expected);
        if (!background)
          expect(details?.textContent).not.toContain(
            'Background tasks running',
          );
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it('renders shared PR attention signals in session details rows (R1-8)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:07:00Z'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'pr-details-attention',
                workspaceCwd: '/workspace',
                prs: [
                  {
                    number: 17417,
                    url: 'https://github.com/QwenLM/qwen-code/pull/17417',
                    state: 'open',
                    activity: {
                      observedAt: '2026-12-01T10:05:00Z',
                      commentsObservedAt: '2026-12-01T10:05:00Z',
                      headSha: 'a'.repeat(40),
                      mergeable: 'conflicting',
                      checks: 'failing',
                      failingChecks: ['CI / unit'],
                      failingChecksTotal: 6,
                      pendingChecks: ['CI / e2e'],
                      pendingChecksTotal: 3,
                      reviewDecision: 'changes_requested',
                      unresolvedReviewThreads: 2,
                    },
                  },
                ],
              }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      await openDetails(container);
      const details = document.querySelector('[role="dialog"]')!;
      expect(
        details.querySelector('[data-pr-signal="conflict"]')?.textContent,
      ).toContain('Merge conflict');
      expect(
        details.querySelector('[data-pr-signal="ci"]')?.textContent,
      ).toContain('Checks failing (6)');
      expect(
        details.querySelector('[data-pr-signal="ci"]')?.textContent,
      ).toContain('CI / unit (+5 more)');
      expect(
        details.querySelector('[data-pr-signal="ci_pending"]')?.textContent,
      ).toContain('Checks pending (3)');
      expect(
        details.querySelector('[data-pr-signal="ci_pending"]')?.textContent,
      ).toContain('CI / e2e (+2 more)');
      expect(
        details.querySelector('[data-web-shell-session-pr-primary]'),
      ).toBeNull();
      expect(
        details.querySelector('[data-pr-signal="unresolved_threads"]')
          ?.textContent,
      ).toContain('2 unresolved review threads');
      expect(
        details.querySelector('[data-pr-signal="changes_requested"]')
          ?.textContent,
      ).toContain('Changes requested');
      expect(details.querySelector('[data-pr-meta]')?.textContent).toContain(
        'Remote head aaaaaaa',
      );
      expect(details.querySelector('[data-pr-meta]')?.textContent).toContain(
        'Synced 2 min ago',
      );
      const link = details.querySelector(
        'a[href="https://github.com/QwenLM/qwen-code/pull/17417"]',
      );
      expect(link?.getAttribute('title')).toBe(
        'https://github.com/QwenLM/qwen-code/pull/17417',
      );

      // Re-render with newer headSha and latestComment, then click the details anchor to acknowledge (R2-8).
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'pr-details-attention',
                workspaceCwd: '/workspace',
                prs: [
                  {
                    number: 17417,
                    url: 'https://github.com/QwenLM/qwen-code/pull/17417',
                    state: 'open',
                    activity: {
                      observedAt: '2026-12-01T10:06:00Z',
                      commentsObservedAt: '2026-12-01T10:06:00Z',
                      headSha: 'b'.repeat(40),
                      mergeable: 'conflicting',
                      checks: 'failing',
                      failingChecks: ['CI / unit'],
                      failingChecksTotal: 6,
                      reviewDecision: 'changes_requested',
                      latestComment: {
                        id: 'IC_details_new',
                        createdAt: '2026-12-01T10:05:30Z',
                        author: 'octocat',
                      },
                    },
                  },
                ],
              }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      expect(
        details.querySelector('[data-pr-signal="comment"]')?.textContent,
      ).toContain('New comment by @octocat');
      expect(
        details.querySelector('[data-pr-signal="remote"]')?.textContent,
      ).toContain('Remote head bbbbbbb');

      act(() => {
        link?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(details.querySelector('[data-pr-signal="comment"]')).toBeNull();
      expect(details.querySelector('[data-pr-signal="remote"]')).toBeNull();
      expect(
        details.querySelector('[data-pr-signal="conflict"]'),
      ).not.toBeNull();
      expect(
        details.querySelector('[data-pr-signal="changes_requested"]'),
      ).not.toBeNull();

      // Pending CI renders with matching CircleDotDashed icon in the details list.
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'pr-details-attention',
                workspaceCwd: '/workspace',
                prs: [
                  {
                    number: 17417,
                    url: 'https://github.com/QwenLM/qwen-code/pull/17417',
                    state: 'open',
                    activity: {
                      observedAt: '2026-12-01T10:06:30Z',
                      commentsObservedAt: '2026-12-01T10:06:30Z',
                      headSha: 'b'.repeat(40),
                      mergeable: 'mergeable',
                      checks: 'pending',
                      reviewDecision: 'approved',
                    },
                  },
                ],
              }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      expect(
        details.querySelector('[data-pr-signal="ci_pending"]')?.textContent,
      ).toContain('Checks pending');
      expect(
        details
          .querySelector('[data-pr-signal="ci_pending"] svg')
          ?.classList.contains('lucide-circle-dot-dashed'),
      ).toBe(true);
      expect(details.querySelector('[data-pr-signal="ci"]')).toBeNull();

      // Ready to merge shows both Ready to merge and Approved in details.
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'pr-details-attention',
                workspaceCwd: '/workspace',
                prs: [
                  {
                    number: 17417,
                    url: 'https://github.com/QwenLM/qwen-code/pull/17417',
                    state: 'open',
                    activity: {
                      observedAt: '2026-12-01T10:06:30Z',
                      commentsObservedAt: '2026-12-01T10:06:30Z',
                      headSha: 'b'.repeat(40),
                      mergeable: 'mergeable',
                      mergeStateStatus: 'clean',
                      checks: 'passing',
                      reviewDecision: 'approved',
                    },
                  },
                  {
                    number: 17418,
                    url: 'https://github.com/QwenLM/qwen-code/pull/17418',
                    state: 'open',
                    activity: {
                      observedAt: '2026-12-01T10:06:30Z',
                      commentsObservedAt: '2026-12-01T10:06:30Z',
                      isDraft: true,
                      mergeStateStatus: 'draft',
                      checks: 'passing',
                    },
                  },
                ],
              }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      const readyGroup = details.querySelector(
        '[data-web-shell-session-pr-group="17417"]',
      )!;
      expect(
        readyGroup.querySelector('[data-pr-signal="ready_to_merge"]')
          ?.textContent,
      ).toContain('Ready to merge');
      expect(
        readyGroup.querySelector('[data-pr-signal="approved"]')?.textContent,
      ).toContain('Approved');
      const draftGroup = details.querySelector(
        '[data-web-shell-session-pr-group="17418"]',
      )!;
      expect(
        draftGroup.querySelector(`svg.${styles.sessionPrStateDraft}`),
      ).not.toBeNull();
      expect(draftGroup.textContent).toContain('Draft');
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('keeps the details signal when the desktop opener fails, clears it once opened (F3)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:07:00Z'));
    resetPrAttentionAckForTests();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const base = {
      number: 17417,
      url: 'https://github.com/QwenLM/qwen-code/pull/17417',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        commentsObservedAt: '2026-12-01T10:00:00Z',
        headSha: 'a'.repeat(40),
        checks: 'passing' as const,
      },
    };
    const active = {
      ...base,
      activity: {
        ...base.activity,
        observedAt: '2026-12-01T10:06:00Z',
        commentsObservedAt: '2026-12-01T10:06:00Z',
        latestComment: {
          id: 'IC_f3',
          createdAt: '2026-12-01T10:05:30Z',
          author: 'octocat',
        },
      },
    };
    const render = (sessionId: string, pr: typeof base) =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{ sessionId, workspaceCwd: '/workspace', prs: [pr] }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
    try {
      openerState.handle = true;
      openerState.callOnOpened = false;
      render('f3-fail', base);
      await openDetails(container);
      let details = document.querySelector('[role="dialog"]')!;
      render('f3-fail', active);
      expect(
        details.querySelector('[data-pr-signal="comment"]'),
      ).not.toBeNull();
      act(() => {
        details
          .querySelector(
            'a[href="https://github.com/QwenLM/qwen-code/pull/17417"]',
          )!
          .dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true }),
          );
      });
      // The opener took over but never opened: the signal must survive.
      expect(
        details.querySelector('[data-pr-signal="comment"]'),
      ).not.toBeNull();

      // Control arm: the open succeeds, so the signal clears.
      openerState.callOnOpened = true;
      render('f3-ok', base);
      await openDetails(container);
      details = document.querySelector('[role="dialog"]')!;
      render('f3-ok', active);
      act(() => {
        details
          .querySelector(
            'a[href="https://github.com/QwenLM/qwen-code/pull/17417"]',
          )!
          .dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true }),
          );
      });
      expect(details.querySelector('[data-pr-signal="comment"]')).toBeNull();
    } finally {
      openerState.handle = false;
      openerState.callOnOpened = false;
      act(() => root.unmount());
      container.remove();
      vi.useRealTimers();
    }
  });

  it('baselines non-latest PRs on badge render so a comment before first tooltip open still alerts (R3-14)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    resetPrAttentionAckForTests();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const prA = {
      number: 101,
      url: 'https://github.com/QwenLM/qwen-code/pull/101',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        commentsObservedAt: '2026-12-01T10:00:00Z',
        headSha: 'a'.repeat(40),
        checks: 'passing' as const,
      },
    };
    const prB = {
      number: 102,
      url: 'https://github.com/QwenLM/qwen-code/pull/102',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        commentsObservedAt: '2026-12-01T10:00:00Z',
        headSha: 'b'.repeat(40),
        checks: 'passing' as const,
      },
    };
    try {
      // Initial sidebar render displays SessionPrBadge without opening the tooltip.
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge sessionId="r3-14-session" prs={[prA, prB]} />
          </I18nProvider>,
        ),
      );

      // PR A (non-latest) receives a new comment before the user ever opens the tooltip.
      const prAWithComment = {
        ...prA,
        activity: {
          ...prA.activity,
          observedAt: '2026-12-01T10:05:00Z',
          commentsObservedAt: '2026-12-01T10:05:00Z',
          latestComment: {
            id: 'IC_prA_new',
            createdAt: '2026-12-01T10:04:00Z',
            author: 'reviewer',
          },
        },
      };

      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'r3-14-session',
                workspaceCwd: '/workspace',
                prs: [prAWithComment, prB],
              }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      await openDetails(container);
      const details = document.querySelector('[role="dialog"]')!;
      const prAGroup = details.querySelector(
        '[data-web-shell-session-pr-group="101"]',
      );
      const prBGroup = details.querySelector(
        '[data-web-shell-session-pr-group="102"]',
      );
      expect(prAGroup).not.toBeNull();
      expect(
        prAGroup!.querySelector('[data-pr-signal="comment"]')?.textContent,
      ).toContain('New comment by @reviewer');
      expect(prBGroup?.querySelector('[data-pr-signal="comment"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('keeps the same details dialog when crossing between badge and row', async () => {
    vi.useFakeTimers();
    resetPrAttentionAckForTests();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const sessionPr = {
      number: 17417,
      url: 'https://github.com/QwenLM/qwen-code/pull/17417',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-01T10:05:00Z',
        commentsObservedAt: '2026-12-01T10:05:00Z',
        headSha: 'a'.repeat(40),
        mergeable: 'conflicting' as const,
        checks: 'failing' as const,
        failingChecks: ['CI / unit'],
      },
    };
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              sidebarRow
              session={{
                sessionId: 'pr-badge-avoid-overlap',
                workspaceCwd: '/workspace',
                prs: [sessionPr],
              }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <div data-test-row="">
                <span data-test-title="">Session title</span>
                <SessionPrBadge
                  sessionId="pr-badge-avoid-overlap"
                  prs={[sessionPr]}
                  compact
                />
              </div>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      const title = container.querySelector('[data-test-title]')!;
      const badge = container.querySelector('a[data-web-shell-pr-badge]')!;

      // Enter the badge directly, without first crossing the title.
      act(() => {
        badge.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(400);
      });
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.querySelector('[data-pr-signal="conflict"]')).toBeTruthy();
      expect(
        document.querySelector('[data-web-shell-pr-badge-tooltip]'),
      ).toBeNull();
      act(() => {
        title.dispatchEvent(
          new MouseEvent('pointerover', {
            bubbles: true,
            cancelable: true,
            relatedTarget: badge,
          }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(document.querySelector('[role="dialog"]')).toBe(dialog);
      act(() => {
        badge.dispatchEvent(
          new MouseEvent('pointerover', {
            bubbles: true,
            cancelable: true,
            relatedTarget: title,
          }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBe(dialog);
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      // Moving between ordinary row children after dismissal must not re-open the popover.
      const row = container.querySelector('[data-test-row]')!;
      act(() => {
        title.dispatchEvent(
          new MouseEvent('pointerover', {
            bubbles: true,
            cancelable: true,
            relatedTarget: row,
          }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(400);
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('shares keyboard badge focus and hover without a second legend', async () => {
    vi.useFakeTimers();
    resetPrAttentionAckForTests();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const sessionPr = {
      number: 17417,
      url: 'https://github.com/QwenLM/qwen-code/pull/17417',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-01T10:05:00Z',
        commentsObservedAt: '2026-12-01T10:05:00Z',
        headSha: 'a'.repeat(40),
        mergeable: 'conflicting' as const,
        checks: 'failing' as const,
        failingChecks: ['CI / unit'],
      },
    };
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <div>
              <SessionDetailsTooltip
                sidebarRow
                session={{
                  sessionId: 'row-a',
                  workspaceCwd: '/workspace',
                  prs: [sessionPr],
                }}
                label="Row A"
                time=""
                completedUnread={false}
              >
                <div data-test-row="a">
                  <span data-test-title="a">Row A</span>
                  <SessionPrBadge sessionId="row-a" prs={[sessionPr]} compact />
                </div>
              </SessionDetailsTooltip>
              <SessionDetailsTooltip
                sidebarRow
                session={{
                  sessionId: 'row-b',
                  workspaceCwd: '/workspace',
                  prs: [],
                }}
                label="Row B"
                time=""
                completedUnread={false}
              >
                <div data-test-row="b">
                  <span data-test-title="b">Row B</span>
                </div>
              </SessionDetailsTooltip>
            </div>
          </I18nProvider>,
        ),
      );

      const titleA = container.querySelector('[data-test-title="a"]')!;
      const titleB = container.querySelector('[data-test-title="b"]')!;
      const badgeA = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      )!;

      const rowADialog = () =>
        document.querySelector('[role="dialog"][aria-label="Row A"]');
      act(() => {
        badgeA.focus();
      });
      expect(
        document.querySelector('[data-web-shell-pr-badge-tooltip]'),
      ).toBeNull();
      expect(rowADialog()).not.toBeNull();

      act(() => {
        titleA.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(
        document.querySelector('[data-web-shell-pr-badge-tooltip]'),
      ).toBeNull();

      const dialog = rowADialog();
      act(() => {
        badgeA.blur();
        badgeA.focus();
      });
      expect(rowADialog()).toBe(dialog);
      act(() => {
        titleA.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
      });
      act(() => {
        titleB.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(
        document.querySelector('[data-web-shell-pr-badge-tooltip]'),
      ).toBeNull();

      expect(rowADialog()).toBeNull();
      act(() => {
        titleB.dispatchEvent(
          new MouseEvent('pointerout', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(150);
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      act(() => {
        titleA.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(150);
      });
      act(() => {
        badgeA.blur();
        badgeA.focus();
      });
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(
        document.querySelector('[data-web-shell-pr-badge-tooltip]'),
      ).toBeNull();
      expect(rowADialog()).not.toBeNull();
      act(() => {
        badgeA.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      const focusedLink = rowADialog()?.querySelector<HTMLAnchorElement>(
        '[data-web-shell-session-pr-group] a',
      );
      expect(document.activeElement).toBe(focusedLink);
      expect(focusedLink?.matches(':focus-visible')).toBe(true);

      act(() => {
        titleA.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
        titleB.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      expect(rowADialog()).not.toBeNull();
      expect(document.activeElement).toBe(focusedLink);

      act(() => {
        focusedLink!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(badgeA);
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('keeps a focused terminal PR link visible when an active PR arrives', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const mergedPr = {
      number: 101,
      url: 'https://github.com/QwenLM/qwen-code/pull/101',
      state: 'merged' as const,
    };
    const openPr = {
      number: 102,
      url: 'https://github.com/QwenLM/qwen-code/pull/102',
      state: 'open' as const,
    };
    const render = (prs: Array<typeof mergedPr | typeof openPr>) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              sidebarRow
              session={{
                sessionId: 'terminal-focus-refresh',
                workspaceCwd: '/workspace',
                prs,
              }}
              label="Refresh focus"
              time=""
              completedUnread={false}
            >
              <div>
                <span data-test-title="">Refresh focus</span>
                <SessionPrBadge
                  sessionId="terminal-focus-refresh"
                  prs={prs}
                  compact
                />
              </div>
            </SessionDetailsTooltip>
          </I18nProvider>,
        );
      });
    };
    try {
      render([mergedPr]);
      const badge = container.querySelector<HTMLAnchorElement>(
        '[data-web-shell-pr-badge]',
      )!;
      act(() => {
        badge.focus();
      });
      const link = document.querySelector<HTMLAnchorElement>(
        '[role="dialog"] [data-web-shell-session-pr-group="101"] a',
      )!;
      expect(link).not.toBeNull();
      act(() => {
        link.focus();
      });
      expect(document.activeElement).toBe(link);

      render([mergedPr, openPr]);
      expect(
        document.querySelector('[data-web-shell-session-pr-group="101"] a'),
      ).toBe(link);
      expect(
        document.querySelector('[data-web-shell-session-pr-group="102"] a'),
      ).not.toBeNull();
      expect(document.activeElement).toBe(link);

      act(() => {
        link.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(badge);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('names the background-only arm exactly once', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'background-only',
                workspaceCwd: '/workspace',
                hasRunningBackgroundTasks: true,
              }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      await openDetails(container);
      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain('Background tasks running');
      expect(details?.textContent).not.toContain('· Background tasks running');
      expect(
        (details?.textContent ?? '').split('Background tasks running').length -
          1,
      ).toBe(1);
    } finally {
      act(() => root.unmount());
    }
  });

  it.each([
    [{ isWaitingForPermission: true }, false, 'Needs approval'],
    [{ isWaitingForUserQuestion: true }, false, 'User input needed'],
    [{ hasActivePrompt: true }, false, 'Running'],
    [{ hasActivePrompt: true }, true, 'Finished'],
  ])(
    'composes the background suffix exactly once on every suffixed arm: %s',
    async (flags, unread, label) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() =>
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'suffix-count',
                  workspaceCwd: '/workspace',
                  hasRunningBackgroundTasks: true,
                  ...flags,
                }}
                label="Session"
                time=""
                completedUnread={unread}
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          ),
        );
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details?.textContent).toContain(
          `${label} · Background tasks running`,
        );
        expect(
          (details?.textContent ?? '').split('Background tasks running')
            .length - 1,
        ).toBe(1);
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it('composes the background suffix exactly once under an override label', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'override-count',
                workspaceCwd: '/workspace',
                hasRunningBackgroundTasks: true,
              }}
              label="Session"
              time=""
              completedUnread={false}
              statusLabel="Custom"
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      await openDetails(container);
      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain(
        'Custom · Background tasks running',
      );
      expect(
        (details?.textContent ?? '').split('Background tasks running').length -
          1,
      ).toBe(1);
    } finally {
      act(() => root.unmount());
    }
  });

  it('names background work alongside a running turn', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'status',
                workspaceCwd: '/workspace',
                hasActivePrompt: true,
                hasRunningBackgroundTasks: true,
                activeWorkState: 'active',
              }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      await openDetails(container);
      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain(
        'Running · Background tasks running',
      );
    } finally {
      act(() => root.unmount());
    }
  });

  it('supports a ref-forwarding click trigger, keyboard dismissal and the host portal', async () => {
    const container = document.createElement('div');
    container.setAttribute('data-web-shell-root', '');
    const portal = document.createElement('div');
    document.body.append(container, portal);
    const root = createRoot(container);
    const ref = createRef<HTMLButtonElement>();
    const onRowClick = vi.fn();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <div onClick={onRowClick}>
                <SessionDetailsTooltip
                  session={{
                    sessionId: 'click-details',
                    workspaceCwd: '/workspace',
                  }}
                  label="Session"
                  time=""
                  completedUnread={false}
                  openOnClick
                >
                  <Button ref={ref}>Details</Button>
                </SessionDetailsTooltip>
              </div>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        ),
      );
      expect(ref.current).toBe(container.querySelector('button'));
      expect(ref.current?.getAttribute('aria-expanded')).toBe('false');
      await act(async () => ref.current!.click());
      onRowClick.mockClear();
      const details = portal.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(details).not.toBeNull();
      expect(ref.current?.getAttribute('aria-expanded')).toBe('true');
      const copy = details.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-id-copy]',
      )!;
      expect(copy.tabIndex).toBe(0);
      expect(document.activeElement).toBe(copy);
      await act(async () => {
        details.dispatchEvent(new Event('pointerout', { bubbles: true }));
        copy.click();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
      });
      expect(writeText).toHaveBeenCalledExactlyOnceWith('click-details');
      expect(onRowClick).not.toHaveBeenCalled();
      expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
      await act(async () => {
        copy.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(portal.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(ref.current);
    } finally {
      act(() => root.unmount());
    }
  });

  it("leaves another owner's pinned details open and focused on hover", async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{ sessionId: 'a', workspaceCwd: '/w' }}
              label="Alpha"
              time=""
              completedUnread={false}
              openOnClick
            >
              <button type="button">Alpha details</button>
            </SessionDetailsTooltip>
            <SessionDetailsTooltip
              session={{ sessionId: 'b', workspaceCwd: '/w' }}
              label="Bravo"
              time=""
              completedUnread={false}
            >
              <button type="button">Bravo title</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      const [detailsButton, hoverTitle] = container.querySelectorAll('button');
      await act(async () => detailsButton!.click());
      const alpha = document.querySelector(
        '[role="dialog"][aria-label="Alpha"]',
      );
      const copy = alpha?.querySelector('[data-web-shell-session-id-copy]');
      expect(document.activeElement).toBe(copy);
      await act(async () => {
        hoverTitle!.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
      });
      await act(async () => vi.advanceTimersByTime(0));
      // A hover from a different owner must not steal focus from — or
      // dismiss — this pinned popover.
      expect(
        document.querySelector('[role="dialog"][aria-label="Bravo"]'),
      ).not.toBeNull();
      expect(alpha?.getAttribute('data-state')).toBe('open');
      expect(document.activeElement).toBe(copy);
    } finally {
      act(() => root.unmount());
    }
  });

  it('suppresses stale focus restoration after reopening shared-owner details', async () => {
    vi.useFakeTimers();
    popoverContentProps.mockClear();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    function SharedDetails() {
      const [open, setOpen] = useState<string | null>(null);
      return (
        <I18nProvider language="en">
          {['Alpha', 'Bravo'].map((label) => (
            <SessionDetailsTooltip
              key={label}
              session={{ sessionId: label, workspaceCwd: '/w' }}
              label={label}
              time=""
              completedUnread={false}
              ownerToken="overview"
              openOnClick={label === 'Alpha'}
              open={open === label}
              onOpenChange={(next) =>
                setOpen((current) =>
                  next ? label : current === label ? null : current,
                )
              }
            >
              <button type="button">
                {label === 'Alpha' ? 'Alpha details' : 'Bravo title'}
              </button>
            </SessionDetailsTooltip>
          ))}
        </I18nProvider>
      );
    }
    try {
      await act(async () => root.render(<SharedDetails />));
      const [detailsButton, hoverTitle] = container.querySelectorAll('button');
      await act(async () => detailsButton!.click());
      const copy = document.querySelector<HTMLElement>(
        '[role="dialog"] [data-web-shell-session-id-copy]',
      )!;
      expect(document.activeElement).toBe(copy);
      await act(async () =>
        copy.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        ),
      );
      await act(async () => vi.advanceTimersByTime(0));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(detailsButton);
      await act(async () => detailsButton!.click());
      expect(document.activeElement).toBe(
        document.querySelector('[data-web-shell-session-id-copy]'),
      );
      const outgoingProps = popoverContentProps.mock.calls
        .filter(([props]) => props['aria-label'] === 'Alpha')
        .at(-1)![0];
      // Check our cancellation independently of Radix's outside-focus guard.
      const closeEvent = new Event('closeAutoFocus', { cancelable: true });
      outgoingProps.onCloseAutoFocus(closeEvent);
      expect(closeEvent.defaultPrevented).toBe(true);
      await act(async () => {
        hoverTitle!.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
      });
      await act(async () => vi.advanceTimersByTime(0));
      expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      expect(
        document.querySelector('[role="dialog"]')?.getAttribute('aria-label'),
      ).toBe('Bravo');
      expect(document.activeElement).toBe(hoverTitle);
    } finally {
      act(() => root.unmount());
    }
  });

  it('shows the same structured details on row hover', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'session-1',
              workspaceCwd: '/work/qwen-code',
              clientCount: 2,
              branch: { name: 'codex/sidebar', baseBranch: 'main' },
            }}
            label="Improve sidebar"
            time="2 weeks ago"
            completedUnread={false}
          >
            <button type="button">Improve sidebar</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);

    expect(popoverContentProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ side: 'right' }),
    );
    const details = document.querySelector('[role="dialog"]');
    expect(details?.textContent).toContain('Improve sidebar');
    expect(details?.textContent).toContain('2 weeks ago');
    expect(details?.textContent).toContain('qwen-code');
    expect(details?.querySelector('[title="/work/qwen-code"]')).not.toBeNull();
    expect(details?.textContent).toContain('codex/sidebar');
    expect(details?.textContent).toContain('2 client(s)');
    expect(details?.querySelector('svg path.fill-popover')).not.toBeNull();

    act(() => root.unmount());
  });

  it('shows the worktree slug when a detached worktree has no branch', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'session-wt',
                workspaceCwd: '/work/repo',
                worktree: {
                  slug: 'swift-fox',
                  path: '/wt/swift-fox',
                  branch: '',
                },
              }}
              label="Detached worktree"
              time=""
              completedUnread={false}
            >
              <button type="button">Detached worktree</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        );
      });

      await openDetails(container);

      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain('swift-fox');
    } finally {
      act(() => root.unmount());
    }
  });

  it('preserves the standalone workspace label from the sidebar', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'standalone',
                workspaceCwd: '/internal/fallback',
              }}
              label="Standalone"
              time=""
              completedUnread={false}
              workspaceLabel="No workspace"
            >
              <button type="button">Standalone</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      await openDetails(container);
      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain('No workspace');
      expect(details?.textContent).not.toContain('/internal/fallback');
    } finally {
      act(() => root.unmount());
    }
  });

  it('shows the bound pull request as a link', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'session-1',
              workspaceCwd: '/work/qwen-code',
              clientCount: 1,
              prs: [
                { number: 9500, url: 'https://github.com/o/r/pull/9500' },
                { number: 9517, url: 'https://github.com/o/r/pull/9517' },
                // A hand-edited sidecar can carry non-openable schemes; the
                // tooltip must filter them exactly like SessionPrBadge does.
                { number: 9999, url: 'javascript:alert(1)' },
              ],
            }}
            label="Fix CI"
            time=""
            completedUnread={false}
          >
            <button type="button">Fix CI</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);

    const details = document.querySelector('[role="dialog"]');
    expect(details?.textContent).toContain('Pull Request #9517');
    expect(details?.textContent).toContain('Pull Request #9500');
    const link = details?.querySelector(
      'a[href="https://github.com/o/r/pull/9517"]',
    );
    expect(link).not.toBeNull();
    expect(link?.getAttribute('target')).toBe('_blank');
    // Latest binding listed first.
    const links = details?.querySelectorAll('a[href*="/pull/"]');
    expect(links?.[0]?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/9517',
    );
    // Non-http(s) bindings are dropped, matching the badge surface.
    expect(details?.querySelector('a[href="javascript:alert(1)"]')).toBeNull();
    expect(details?.textContent).not.toContain('#9999');

    act(() => root.unmount());
  });

  it('marks pull request state with GitHub-style icons', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'session-1',
              workspaceCwd: '/work/qwen-code',
              clientCount: 1,
              prs: [
                {
                  number: 9500,
                  url: 'https://github.com/o/r/pull/9500',
                  state: 'merged',
                },
                {
                  number: 9501,
                  url: 'https://github.com/o/r/pull/9501',
                  state: 'closed',
                },
                {
                  number: 9502,
                  url: 'https://github.com/o/r/pull/9502',
                  state: 'open',
                },
                { number: 9503, url: 'https://github.com/o/r/pull/9503' },
              ],
            }}
            label="Fix CI"
            time=""
            completedUnread={false}
          >
            <button type="button">Fix CI</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);

    const details = document.querySelector('[role="dialog"]');
    const byNumber = (number: number) =>
      details?.querySelector(`a[href="https://github.com/o/r/pull/${number}"]`);
    const rowIcon = (number: number) =>
      byNumber(number)?.parentElement?.querySelector('svg');
    // Active PRs render immediately at the top (newest-bound active first);
    // 2+ terminal PRs collapse behind a toggle when active PRs are present.
    expect(rowIcon(9502)?.classList.contains('lucide-git-pull-request')).toBe(
      true,
    );
    expect(rowIcon(9502)?.classList.contains(styles.sessionPrStateOpen)).toBe(
      true,
    );
    // A state-less binding keeps the neutral icon without a state color;
    // swapped or dropped state branches are the exact regression this pins.
    expect(rowIcon(9503)?.classList.contains('lucide-git-pull-request')).toBe(
      true,
    );
    expect(rowIcon(9503)?.className).not.toContain('sessionPrState');
    expect(byNumber(9500)).toBeNull();
    expect(byNumber(9501)).toBeNull();

    const terminalToggle = details?.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-terminal-toggle]',
    );
    expect(terminalToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(terminalToggle?.textContent).toContain('Merged / closed PRs (2)');
    act(() => {
      terminalToggle?.click();
    });
    expect(terminalToggle?.getAttribute('aria-expanded')).toBe('true');

    expect(rowIcon(9500)?.classList.contains('lucide-git-merge')).toBe(true);
    expect(rowIcon(9500)?.classList.contains(styles.sessionPrStateMerged)).toBe(
      true,
    );
    expect(
      rowIcon(9501)?.classList.contains('lucide-git-pull-request-closed'),
    ).toBe(true);
    expect(rowIcon(9501)?.classList.contains(styles.sessionPrStateClosed)).toBe(
      true,
    );

    // State lives in the icon; visible text stays the bare PR label, with an
    // sr-only " · State" suffix so screen readers keep the information.
    expect(byNumber(9500)?.textContent).toBe('Pull Request #9500 · Merged');
    expect(byNumber(9501)?.textContent).toBe('Pull Request #9501 · Closed');
    expect(byNumber(9502)?.textContent).toBe('Pull Request #9502');

    act(() => root.unmount());
  });

  it('lists the issues the bound pull requests close, once each, with state icons', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'session-1',
              workspaceCwd: '/work/qwen-code',
              clientCount: 1,
              // Binding order, not number order: the lower-numbered PR
              // was bound last and is therefore the newest.
              prs: [
                {
                  number: 9517,
                  url: 'https://github.com/o/r/pull/9517',
                  state: 'open',
                  issues: [
                    // The older PR's copy of #7 carries a stale state.
                    {
                      number: 7,
                      url: 'https://github.com/o/r/issues/7',
                      state: 'open',
                    },
                    // Same number in another repository: a distinct issue.
                    {
                      number: 7,
                      url: 'https://github.com/other-org/other-repo/issues/7',
                    },
                    {
                      number: 8,
                      url: 'https://github.com/o/r/issues/8',
                      state: 'not_planned',
                    },
                    { number: 9, url: 'https://github.com/o/r/issues/9' },
                    {
                      number: 10,
                      url: 'https://github.com/o/r/issues/10',
                      state: 'open',
                    },
                  ],
                },
                // A hand-edited sidecar can carry non-openable schemes; a
                // filtered PR takes its issues with it.
                {
                  number: 9998,
                  url: 'javascript:alert(1)',
                  issues: [
                    {
                      number: 5,
                      url: 'https://github.com/o/r/issues/5',
                      state: 'open',
                    },
                  ],
                },
                {
                  number: 9500,
                  url: 'https://github.com/o/r/pull/9500',
                  state: 'merged',
                  issues: [
                    // Newest PR: its copy of #7 wins the dedupe.
                    {
                      number: 7,
                      url: 'https://github.com/o/r/issues/7',
                      state: 'completed',
                    },
                    { number: 99, url: 'javascript:alert(1)' },
                    {
                      number: 11,
                      url: 'https://github.com/o/r/issues/11',
                      state: 'completed',
                    },
                  ],
                },
              ],
            }}
            label="Fix CI"
            time=""
            completedUnread={false}
          >
            <button type="button">Fix CI</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);

    const details = document.querySelector('[role="dialog"]');
    const issueLinks = details?.querySelectorAll('a[href*="/issues/"]');
    // Newest PR's issues first (binding order, not number order), then the
    // older PR's, minus the url-deduped copy of #7.
    expect(
      [...(issueLinks ?? [])].map((link) => link.getAttribute('href')),
    ).toEqual([
      'https://github.com/o/r/issues/7',
      'https://github.com/o/r/issues/11',
      'https://github.com/other-org/other-repo/issues/7',
      'https://github.com/o/r/issues/8',
      'https://github.com/o/r/issues/9',
      'https://github.com/o/r/issues/10',
    ]);
    expect(details?.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(details?.textContent).not.toContain('Issue #99');
    expect(details?.textContent).not.toContain('Issue #5');
    const byNumber = (number: number) =>
      details?.querySelector(
        `a[href="https://github.com/o/r/issues/${number}"]`,
      );
    const rowIcon = (number: number) =>
      byNumber(number)?.parentElement?.querySelector('svg');
    expect(rowIcon(7)?.classList.contains('lucide-circle-check')).toBe(true);
    expect(
      rowIcon(7)?.classList.contains(styles.sessionIssueStateCompleted),
    ).toBe(true);
    expect(rowIcon(8)?.classList.contains('lucide-circle-slash')).toBe(true);
    expect(
      rowIcon(8)?.classList.contains(styles.sessionIssueStateNotPlanned),
    ).toBe(true);
    // State-less: the neutral glyph with no state color (an SVG's
    // className is an SVGAnimatedString in jsdom, so check the token list).
    expect(rowIcon(9)?.classList.contains('lucide-circle-dot')).toBe(true);
    for (const stateClass of [
      styles.sessionIssueStateOpen,
      styles.sessionIssueStateCompleted,
      styles.sessionIssueStateNotPlanned,
    ]) {
      expect(rowIcon(9)?.classList.contains(stateClass)).toBe(false);
    }
    // Open is the dominant live state: green circle-dot, no sr-only suffix.
    expect(rowIcon(10)?.classList.contains('lucide-circle-dot')).toBe(true);
    expect(rowIcon(10)?.classList.contains(styles.sessionIssueStateOpen)).toBe(
      true,
    );
    expect(byNumber(7)?.textContent).toBe('Issue #7 · Completed');
    expect(byNumber(8)?.textContent).toBe('Issue #8 · Not planned');
    expect(byNumber(9)?.textContent).toBe('Issue #9');
    expect(byNumber(10)?.textContent).toBe('Issue #10');
    expect(byNumber(11)?.textContent).toBe('Issue #11 · Completed');
    // Active PRs precede terminal PRs, while issue deduplication still takes
    // the newest bound PR's state (#9500 completed wins over #9517 open).
    const links = [...(details?.querySelectorAll('a[href^="https://"]') ?? [])];
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://github.com/o/r/pull/9517',
      'https://github.com/o/r/pull/9500',
      'https://github.com/o/r/issues/7',
      'https://github.com/o/r/issues/11',
      'https://github.com/other-org/other-repo/issues/7',
      'https://github.com/o/r/issues/8',
      'https://github.com/o/r/issues/9',
      'https://github.com/o/r/issues/10',
    ]);

    act(() => root.unmount());
  });

  it('suppresses queued and existing hover without blocking click details', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = async (suppressed: boolean, clickTriggered = false) => {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <SidebarHoverSuppressionContext.Provider value={suppressed}>
              <SessionDetailsTooltip
                session={{
                  sessionId: 'hover-suppression',
                  workspaceCwd: '/workspace',
                }}
                label="Session"
                time=""
                completedUnread={false}
                openOnClick={clickTriggered}
              >
                <button type="button">Session row</button>
              </SessionDetailsTooltip>
            </SidebarHoverSuppressionContext.Provider>
          </I18nProvider>,
        ),
      );
    };
    try {
      await render(false);
      const row = container.querySelector('button')!;
      act(() => {
        row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      });
      await render(true);
      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      await render(false);
      act(() => {
        row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      });
      await render(true);
      await act(async () => {
        vi.advanceTimersByTime(100);
        await Promise.resolve();
      });
      await render(false);
      await act(async () => {
        vi.advanceTimersByTime(200);
        await Promise.resolve();
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      await openDetails(container);
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();

      await render(true);
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      await render(true, true);
      act(() => {
        container.querySelector('button')!.click();
      });
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('does not reopen after a row action opens its menu', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'session-1', workspaceCwd: '/work/repo' }}
            label="Session"
            time=""
            completedUnread={false}
          >
            <div>
              <button
                type="button"
                onClick={(event) => event.stopPropagation()}
              >
                More
              </button>
              {createPortal(<button type="button">Rename</button>, portalRoot)}
            </div>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    const row = container.firstElementChild;
    const action = container.querySelector('button');
    const menuItem = portalRoot.querySelector('button');
    act(() => {
      row?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      action?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      action?.click();
      vi.advanceTimersByTime(100);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    act(() => {
      menuItem?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() => root.unmount());
  });

  it('copies the complete session ID from the pointer-only panel', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'complete-session-id',
              workspaceCwd: '/work/qwen-code',
            }}
            label="Session"
            time=""
            completedUnread={false}
          >
            <button type="button">Session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button');
    await act(async () => {
      trigger?.focus();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await openDetails(container);
    const copy = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy session ID"]',
    );
    expect(copy?.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    await act(async () => {
      copy?.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('complete-session-id');
    expect(copy?.querySelector('.lucide-check')).not.toBeNull();
    expect(document.querySelector('[aria-live="polite"]')?.className).toBe(
      'sr-only',
    );
    act(() => vi.advanceTimersByTime(2000));
    expect(copy?.querySelector('.lucide-copy')).not.toBeNull();
    act(() => root.unmount());
  });

  it('keeps only the latest copy result', async () => {
    vi.useFakeTimers();
    const first = deferred<void>();
    const second = deferred<void>();
    const writeText = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'session-id', workspaceCwd: '/work/repo' }}
            label="Session"
            time=""
            completedUnread={false}
          >
            <button type="button">Session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });
    await openDetails(container);
    const copy = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy session ID"]',
    );
    await act(async () => {
      copy?.click();
      copy?.click();
      second.resolve(undefined);
      await second.promise;
    });
    expect(copy?.querySelector('.lucide-check')).not.toBeNull();

    await act(async () => {
      first.reject(new Error('stale failure'));
      await first.promise.catch(() => undefined);
    });
    expect(copy?.querySelector('.lucide-check')).not.toBeNull();
    act(() => root.unmount());
  });

  it('ignores a pending copy result after the details close', async () => {
    vi.useFakeTimers();
    const pending = deferred<void>();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockReturnValue(pending.promise) },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'session-id', workspaceCwd: '/work/repo' }}
            label="Session"
            time=""
            completedUnread={false}
          >
            <button type="button">Session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });
    await openDetails(container);
    const trigger = container.querySelector<HTMLButtonElement>('button');
    const copy = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy session ID"]',
    );
    await act(async () => {
      copy?.click();
      trigger?.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      pending.resolve(undefined);
      await pending.promise;
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() => root.unmount());
  });

  it('reports clipboard failures', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'session-id', workspaceCwd: '/work/repo' }}
            label="Session"
            time=""
            completedUnread={false}
          >
            <button type="button">Session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Copy session ID"]',
        )
        ?.click();
    });

    expect(document.body.textContent).toContain('Failed to copy session ID');
    act(() => root.unmount());
  });

  it('ignores touch pointerenter while keeping pen and mouse hover working', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'touch-session', workspaceCwd: '/work/repo' }}
            label="Touch Session"
            time=""
            completedUnread={false}
          >
            <button type="button">Touch Session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector('button')!;
    const touchEnter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(touchEnter, 'pointerType', { value: 'touch' });
    await act(async () => {
      trigger.dispatchEvent(touchEnter);
      vi.advanceTimersByTime(400);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const penEnter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(penEnter, 'pointerType', { value: 'pen' });
    await act(async () => {
      trigger.dispatchEvent(penEnter);
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // Close and confirm mouse hover also opens.
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const mouseEnter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(mouseEnter, 'pointerType', { value: 'mouse' });
    await act(async () => {
      trigger.dispatchEvent(mouseEnter);
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => root.unmount());
    container.remove();
  });

  it('shows autofix-pr actions on open PR rows and hides them for merged or read-only rows', async () => {
    vi.useFakeTimers();
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const openWatch = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 9517,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/9517',
              headRefName: 'feat',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'watch-session',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee12',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([['', '/work/qwen-code']]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      startInSession,
      openWatch,
      openPrLinks: vi.fn(),
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <SessionDetailsTooltip
              session={{
                sessionId: 'session-1',
                workspaceCwd: '/work/qwen-code',
                clientCount: 1,
                prs: [
                  {
                    number: 9500,
                    url: 'https://github.com/o/r/pull/9500',
                    state: 'merged',
                  },
                  {
                    number: 9501,
                    url: 'https://github.com/o/r/pull/9501',
                    state: 'open',
                  },
                  {
                    number: 9517,
                    url: 'https://github.com/o/r/pull/9517',
                    state: 'open',
                  },
                ],
              }}
              label="Fix CI"
              time=""
              completedUnread={false}
            >
              <button type="button">Fix CI</button>
            </SessionDetailsTooltip>
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });

    await openDetails(container);
    const links = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-session-pr-group="9501"] button',
      ),
    ).find((button) => button.textContent === 'PR watches');
    act(() => links!.click());
    expect(ctx.openPrLinks).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/9501',
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await openDetails(container);
    const actions = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="autofix-pr-action"]',
      ),
    );
    expect(actions).toHaveLength(2);
    expect(actions[0]?.textContent).toBe('Watching');
    expect(actions[1]?.textContent).toBe('Watch and fix');

    await act(async () => {
      actions[1]!.click();
      await Promise.resolve();
    });
    expect(startInSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/9501 --in-place --watch',
      sessionId: 'session-1',
      workspaceCwd: '/work/qwen-code',
      surfaceFailure: true,
      failureFallback: expect.any(String),
    });
    expect(startInNewSession).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await openDetails(container);
    const watchPill = document.querySelector<HTMLButtonElement>(
      '[data-testid="autofix-pr-action"][data-autofix-pr-state="watching"]',
    );
    await act(async () => {
      watchPill!.click();
      await Promise.resolve();
    });
    expect(openWatch).not.toHaveBeenCalled();
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-details"] [data-testid="autofix-pr-watch"] button',
        )!
        .click(),
    );
    expect(openWatch).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'watching' }),
    );

    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <SessionDetailsTooltip
              session={{
                sessionId: 'session-1',
                workspaceCwd: '/work/qwen-code',
                clientCount: 1,
                prs: [
                  {
                    number: 9501,
                    url: 'https://github.com/o/r/pull/9501',
                    state: 'open',
                  },
                ],
              }}
              label="Fix CI"
              time=""
              completedUnread={false}
              readOnly
            >
              <button type="button">Fix CI</button>
            </SessionDetailsTooltip>
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await openDetails(container);
    expect(
      document.querySelector('[data-testid="autofix-pr-action"]'),
    ).toBeNull();

    act(() => root.unmount());
  });

  it('keeps click-opened focus on Copy Session ID even when open PR autofix buttons precede it', () => {
    const lists = new Map([['', { available: true, watches: [] }]]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([['', '/work/qwen-code']]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <SessionDetailsTooltip
              session={{
                sessionId: 'session-focus-1',
                workspaceCwd: '/work/qwen-code',
                clientCount: 1,
                prs: [
                  {
                    number: 9501,
                    url: 'https://github.com/o/r/pull/9501',
                    state: 'open',
                  },
                ],
              }}
              label="Fix CI"
              time=""
              completedUnread={false}
              openOnClick
            >
              <button type="button">Fix CI</button>
            </SessionDetailsTooltip>
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button')!;
    act(() => {
      trigger.click();
    });
    expect(
      document.querySelector('[data-testid="autofix-pr-action"]'),
    ).not.toBeNull();
    expect(
      document.activeElement?.hasAttribute('data-web-shell-session-id-copy'),
    ).toBe(true);
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'Copy session ID',
    );
    act(() => root.unmount());
  });

  it('enforces session ownership, archived, and removed-worktree rules inside SessionDetailsTooltip', async () => {
    vi.useFakeTimers();
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const openWatch = vi.fn().mockResolvedValue(undefined);
    const idleOwn = {
      pr: 9502,
      repo: 'o/r',
      host: 'github.com',
      url: 'https://github.com/o/r/pull/9502',
      headRefName: 'feat/idle',
      headSha: 'b'.repeat(40),
      pushes: 1,
      maxPushes: 10,
      session: 'session-owner',
      preparedAt: null,
      lastCheck: null,
      checkedRecently: false,
      lastRound: null,
      stopped: null,
      watch: { every: 5, reply: true, instructions: '', task: null },
      ended: null,
      needsHuman: [],
      worktreeExists: true,
      fix: null,
    };
    const activeOther = {
      ...idleOwn,
      pr: 9503,
      url: 'https://github.com/o/r/pull/9503',
      session: 'session-live-owner',
      checkedRecently: true,
      watch: { every: 2, reply: true, instructions: '', task: 'task-1' },
    };
    const lists = new Map([
      ['', { available: true, watches: [idleOwn, activeOther] }],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([['', '/work/qwen-code']]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      startInSession,
      openWatch,
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderWithSession = (
      session: Parameters<typeof SessionDetailsTooltip>[0]['session'],
    ) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <AutofixPrContext.Provider value={ctx}>
              <SessionDetailsTooltip
                session={session}
                label="Session"
                time=""
                completedUnread={false}
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </AutofixPrContext.Provider>
          </I18nProvider>,
        );
      });
    };

    // Owner session gets Resume and dispatches into itself.
    renderWithSession({
      sessionId: 'session-owner',
      workspaceCwd: '/work/qwen-code',
      clientCount: 1,
      prs: [
        {
          number: 9502,
          url: 'https://github.com/o/r/pull/9502',
          state: 'open',
        },
      ],
    });
    await openDetails(container);
    const resumeBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="autofix-pr-action"]',
    );
    expect(resumeBtn?.textContent).toBe('Resume');
    await act(async () => {
      resumeBtn!.click();
      await Promise.resolve();
    });
    expect(startInSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr resume 9502',
      sessionId: 'session-owner',
      workspaceCwd: '/work/qwen-code',
      failureFallback: 'Could not resume the watch',
      surfaceFailure: true,
    });
    expect(startInNewSession).not.toHaveBeenCalled();

    // Non-owner session does not get Resume for somebody else's idle watch.
    renderWithSession({
      sessionId: 'session-sibling',
      workspaceCwd: '/work/qwen-code',
      clientCount: 1,
      prs: [
        {
          number: 9502,
          url: 'https://github.com/o/r/pull/9502',
          state: 'open',
        },
      ],
    });
    await openDetails(container);
    expect(
      document.querySelector('[data-testid="autofix-pr-action"]'),
    ).toBeNull();

    // Archived session hides fresh start but keeps active status jump to a
    // different live owner.
    renderWithSession({
      sessionId: 'session-archived',
      workspaceCwd: '/work/qwen-code',
      isArchived: true,
      clientCount: 1,
      prs: [
        {
          number: 9504,
          url: 'https://github.com/o/r/pull/9504',
          state: 'open',
        },
        {
          number: 9503,
          url: 'https://github.com/o/r/pull/9503',
          state: 'open',
        },
      ],
    });
    await openDetails(container);
    const archivedActions = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="autofix-pr-action"]',
      ),
    );
    expect(archivedActions).toHaveLength(1);
    expect(archivedActions[0]?.textContent).toBe('Watching');

    // Session whose worktree was removed hides fresh start too.
    renderWithSession({
      sessionId: 'session-reclaimed',
      workspaceCwd: '/work/qwen-code',
      worktree: {
        slug: 'old',
        path: '/work/qwen-code/.qwen/worktrees/old',
        branch: '',
        worktreeRemoved: { archiveKey: 'snap.tar.gz' },
      },
      clientCount: 1,
      prs: [
        {
          number: 9504,
          url: 'https://github.com/o/r/pull/9504',
          state: 'open',
        },
      ],
    });
    await openDetails(container);
    expect(
      document.querySelector('[data-testid="autofix-pr-action"]'),
    ).toBeNull();

    act(() => root.unmount());
    vi.useRealTimers();
  });

  it('displays the committed PR returned by onRefreshPr immediately before catalog catches up and yields to newer catalog updates', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const initialPr = {
      number: 9510,
      url: 'https://github.com/o/r/pull/9510',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-10T10:00:00Z',
        headSha: 'a'.repeat(40),
        checks: 'pending' as const,
        pendingChecks: ['CI / build'],
      },
    };
    const refreshedPr = {
      ...initialPr,
      activity: {
        observedAt: '2026-12-10T10:05:00Z',
        headSha: 'b'.repeat(40),
        checks: 'failing' as const,
        failingChecks: ['CI / unit'],
        pendingChecks: [],
      },
    };
    const newerCatalogPr = {
      ...initialPr,
      activity: {
        observedAt: '2026-12-10T10:10:00Z',
        headSha: 'c'.repeat(40),
        checks: 'passing' as const,
        failingChecks: [],
        pendingChecks: [],
      },
    };
    const onRefreshPr = vi.fn(async () => refreshedPr);
    const renderPr = (pr: typeof initialPr) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 'session-immediate-refresh',
                workspaceCwd: '/work/qwen-code',
                prs: [pr],
              }}
              label="Immediate Refresh"
              time="1m ago"
              completedUnread={false}
              variant="sheet"
              onRefreshPr={onRefreshPr}
            />
          </I18nProvider>,
        );
      });
    };
    try {
      renderPr(initialPr);
      expect(container.textContent).toContain('Remote head aaaaaaa');
      expect(container.textContent).toContain('CI / build');

      const btn = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-refresh]',
      )!;
      await act(async () => {
        btn.click();
        await Promise.resolve();
      });
      // Even without re-rendering with updated catalog props, the returned PR
      // snapshot is shown immediately.
      expect(container.textContent).toContain('Remote head bbbbbbb');
      expect(container.textContent).toContain('CI / unit');

      // When a newer catalog snapshot arrives later, it supersedes the local override.
      renderPr(newerCatalogPr);
      expect(container.textContent).toContain('Remote head ccccccc');
      expect(container.textContent).not.toContain('CI / unit');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('ignores late refresh completion/error from a previous session and preserves consecutive open-to-closed overrides while catalog lags', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const prA = {
      number: 9511,
      url: 'https://github.com/o/r/pull/9511',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-10T10:00:00Z',
        headSha: 'a'.repeat(40),
        checks: 'pending' as const,
        pendingChecks: ['CI / build'],
      },
    };
    const prB = {
      ...prA,
      activity: {
        observedAt: '2026-12-10T10:00:00Z',
        headSha: 'd'.repeat(40),
        checks: 'passing' as const,
      },
    };
    let rejectSessionA!: (err: Error) => void;
    const sessionARequest = new Promise<typeof prA>((_resolve, reject) => {
      rejectSessionA = reject;
    });
    const sessionBRefresh = vi.fn<(pr: typeof prB) => Promise<typeof prB>>();
    const renderSession = (
      sessionId: string,
      pr: typeof prA | typeof prB,
      onRefreshPr: (p: typeof prA) => Promise<typeof prA>,
    ) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId,
                workspaceCwd: '/work/qwen-code',
                prs: [pr],
              }}
              label={sessionId}
              time="1m ago"
              completedUnread={false}
              variant="sheet"
              onRefreshPr={onRefreshPr}
            />
          </I18nProvider>,
        );
      });
    };

    try {
      renderSession('session-a', prA, () => sessionARequest);
      const btnA = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-refresh]',
      )!;
      act(() => btnA.click());
      expect(btnA.disabled).toBe(true);

      // Switch to session-b sharing the same PR URL before session-a finishes.
      renderSession('session-b', prB, sessionBRefresh);
      const btnB = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-refresh]',
      )!;
      expect(btnB.disabled).toBe(false);

      // Late failure from session-a must not leak an error into session-b.
      await act(async () => {
        rejectSessionA(new Error('stale session A error'));
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-web-shell-session-pr-refresh-error]'),
      ).toBeNull();

      // Consecutive refreshes while catalog stays on T1: T1 -> open T2 -> closed.
      sessionBRefresh
        .mockResolvedValueOnce({
          ...prB,
          activity: {
            observedAt: '2026-12-10T10:05:00Z',
            headSha: 'e'.repeat(40),
            checks: 'failing',
            failingChecks: ['CI / lint'],
          },
        })
        .mockResolvedValueOnce({
          number: prB.number,
          url: prB.url,
          state: 'closed',
        } as unknown as typeof prB);
      await act(async () => {
        btnB.click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Remote head eeeeeee');
      const btnBSecond = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-refresh]',
      )!;
      await act(async () => {
        btnBSecond.click();
        await Promise.resolve();
      });
      // Closed snapshot must stick (not revert to catalog's stale open T1) and
      // hide the refresh button.
      expect(
        container.querySelector('[data-web-shell-session-pr-refresh]'),
      ).toBeNull();
      expect(container.textContent).toContain('Closed');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('sanitizes non-JSON HTTP 502 errors without leaking internal route paths and accepts /files and trailing-slash PR URLs', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const filesPr = {
      number: 91,
      url: 'https://github.com/octo/demo/pull/91/files',
      state: 'open' as const,
    };
    const trailingSlashPr = {
      number: 92,
      url: 'https://github.com/octo/demo/pull/92/',
      state: 'open' as const,
    };
    const http502 = Object.assign(
      new Error(
        'POST /workspaces/:workspace/session/:id/prs/:number/refresh: HTTP 502',
      ),
      { status: 502, body: 'Bad Gateway' },
    );
    const http503Json = Object.assign(
      new Error(
        'POST /workspaces/:workspace/session/:id/prs/:number/refresh: HTTP 503',
      ),
      { status: 503, body: { error: 'Fake GitHub unavailable' } },
    );
    const onRefreshPr = vi
      .fn()
      .mockRejectedValueOnce(http502)
      .mockRejectedValueOnce(http503Json);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 'session-http-502',
                workspaceCwd: '/work/qwen-code',
                prs: [filesPr, trailingSlashPr],
              }}
              label="Subpath PRs"
              time="1m ago"
              completedUnread={false}
              variant="sheet"
              onRefreshPr={onRefreshPr}
            />
          </I18nProvider>,
        );
      });
      const buttons = container.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-session-pr-refresh]',
      );
      expect(buttons).toHaveLength(2);

      // Non-JSON 502 must display "HTTP 502" and NEVER leak the route path.
      await act(async () => {
        buttons[0]!.click();
        await Promise.resolve();
      });
      const err502 = container.querySelector(
        '[data-web-shell-session-pr-refresh-error]',
      )?.textContent;
      expect(err502).toContain('HTTP 502');
      expect(err502).not.toContain('/workspaces/');

      // JSON 503 error body stays verbatim.
      await act(async () => {
        buttons[1]!.click();
        await Promise.resolve();
      });
      const err503 = container.querySelector(
        '[data-web-shell-session-pr-refresh-error]',
      )?.textContent;
      expect(err503).toContain('Fake GitHub unavailable');
      expect(err503).not.toContain('/workspaces/');

      // Re-opening the sheet (resetSignal toggle) clears stale transient errors.
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 'session-http-502',
                workspaceCwd: '/work/qwen-code',
                prs: [filesPr, trailingSlashPr],
              }}
              label="Subpath PRs"
              time="1m ago"
              completedUnread={false}
              variant="sheet"
              resetSignal={false}
              onRefreshPr={onRefreshPr}
            />
          </I18nProvider>,
        );
      });
      expect(
        container.querySelector('[data-web-shell-session-pr-refresh-error]'),
      ).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('folds desktop history, keeps the sheet threshold and resets expansion on reopen or session switch', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderContent = (
      sessionId: string,
      prs: Array<{
        number: number;
        url: string;
        state?: 'open' | 'merged' | 'closed';
      }>,
      options?: { variant?: 'popover' | 'sheet'; resetSignal?: boolean },
    ) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId,
                workspaceCwd: '/work/qwen-code',
                prs,
              }}
              label={sessionId}
              time="1m ago"
              completedUnread={false}
              variant={options?.variant ?? 'sidebar'}
              resetSignal={options?.resetSignal ?? true}
            />
          </I18nProvider>,
        );
      });
    };
    const prGroupNumbers = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-web-shell-session-pr-group]',
        ),
      ).map((el) => el.getAttribute('data-web-shell-session-pr-group'));

    try {
      // Even a single historical PR is folded behind active desktop rows.
      renderContent('s-one-terminal', [
        { number: 101, url: 'https://github.com/o/r/pull/101', state: 'open' },
        { number: 102, url: 'https://github.com/o/r/pull/102', state: 'open' },
        {
          number: 103,
          url: 'https://github.com/o/r/pull/103',
          state: 'merged',
        },
      ]);
      expect(prGroupNumbers()).toEqual(['102', '101']);
      expect(
        container.querySelector('[data-web-shell-session-pr-terminal-toggle]')
          ?.textContent,
      ).toBe('Merged / closed PRs (1)');

      // Boundary positive: 1 active + 2 terminal collapses the terminal PRs.
      const mixedPrs = [
        {
          number: 201,
          url: 'https://github.com/o/r/pull/201',
          state: 'open' as const,
        },
        {
          number: 202,
          url: 'https://github.com/o/r/pull/202',
          state: 'merged' as const,
        },
        {
          number: 203,
          url: 'https://github.com/o/r/pull/203',
          state: 'closed' as const,
        },
      ];
      renderContent('s-collapse', mixedPrs, {
        variant: 'sheet',
        resetSignal: true,
      });
      expect(prGroupNumbers()).toEqual(['201']);
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-terminal-toggle]',
      )!;
      expect(toggle).not.toBeNull();
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.textContent).toBe('Merged / closed PRs (2)');

      act(() => {
        toggle.click();
      });
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(prGroupNumbers()).toEqual(['201', '203', '202']);

      // Re-opening resets collapsed state.
      renderContent('s-collapse', mixedPrs, {
        variant: 'sheet',
        resetSignal: false,
      });
      expect(prGroupNumbers()).toEqual(['201']);
      expect(
        container
          .querySelector('[data-web-shell-session-pr-terminal-toggle]')
          ?.getAttribute('aria-expanded'),
      ).toBe('false');

      // Expand again, then switch sessions: expansion resets for the new session.
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-session-pr-terminal-toggle]',
          )
          ?.click();
      });
      expect(prGroupNumbers()).toEqual(['201', '203', '202']);
      renderContent('s-collapse-other', mixedPrs, {
        variant: 'sheet',
        resetSignal: false,
      });
      expect(prGroupNumbers()).toEqual(['201']);

      // Keep the badge's primary PR visible even without an active PR.
      renderContent('s-all-terminal', [
        {
          number: 301,
          url: 'https://github.com/o/r/pull/301',
          state: 'merged',
        },
        {
          number: 302,
          url: 'https://github.com/o/r/pull/302',
          state: 'closed',
        },
        {
          number: 303,
          url: 'https://github.com/o/r/pull/303',
          state: 'merged',
        },
      ]);
      expect(prGroupNumbers()).toEqual(['303']);
      const history = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-terminal-toggle]',
      )!;
      expect(history.textContent).toBe('Merged / closed PRs (2)');
      act(() => history.click());
      expect(prGroupNumbers()).toEqual(['303', '302', '301']);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps catalogPr paired with its reordered active PR during refresh and moves a newly merged PR into the collapsed terminal section', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const activeFirst = {
      number: 401,
      url: 'https://github.com/o/r/pull/401',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-11T10:00:00Z',
        headSha: 'a'.repeat(40),
        checks: 'pending' as const,
      },
    };
    const activeSecond = {
      number: 402,
      url: 'https://github.com/o/r/pull/402',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-11T10:00:00Z',
        headSha: 'b'.repeat(40),
        checks: 'passing' as const,
      },
    };
    const mergedTail = {
      number: 403,
      url: 'https://github.com/o/r/pull/403',
      state: 'merged' as const,
    };
    const onRefreshPr =
      vi.fn<(pr: typeof activeFirst) => Promise<typeof activeFirst>>();
    const renderContent = () => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 's-reordered-refresh',
                workspaceCwd: '/work/qwen-code',
                prs: [activeFirst, activeSecond, mergedTail],
              }}
              label="Reordered refresh"
              time="1m ago"
              completedUnread={false}
              variant="sheet"
              onRefreshPr={onRefreshPr}
            />
          </I18nProvider>,
        );
      });
    };
    const prGroupNumbers = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-web-shell-session-pr-group]',
        ),
      ).map((el) => el.getAttribute('data-web-shell-session-pr-group'));

    try {
      renderContent();
      // Active PRs #402 and #401 precede merged tail #403 (1 terminal = inline).
      expect(prGroupNumbers()).toEqual(['402', '401', '403']);

      // Refresh #401 (which moved from reverse index 2 to display index 1).
      // Returning an updated open snapshot must stick immediately (would drop
      // back to stale catalog if catalogPr were mis-paired with #403).
      onRefreshPr.mockResolvedValueOnce({
        ...activeFirst,
        activity: {
          observedAt: '2026-12-11T10:05:00Z',
          headSha: 'c'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / build'],
        },
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-session-pr-refresh="https://github.com/o/r/pull/401"]',
          )
          ?.click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Remote head ccccccc');
      expect(container.textContent).toContain('CI / build');

      // Refresh #402 and observe it merged: now 1 active (#401) + 2 terminal
      // (#403, #402), so terminal PRs collapse behind the count toggle.
      onRefreshPr.mockResolvedValueOnce({
        number: 402,
        url: activeSecond.url,
        state: 'merged',
      } as unknown as typeof activeFirst);
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-session-pr-refresh="https://github.com/o/r/pull/402"]',
          )
          ?.click();
        await Promise.resolve();
      });
      expect(prGroupNumbers()).toEqual(['401']);
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-terminal-toggle]',
      );
      expect(toggle?.textContent).toBe('Merged / closed PRs (2)');
      act(() => {
        toggle?.click();
      });
      expect(prGroupNumbers()).toEqual(['401', '403', '402']);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
