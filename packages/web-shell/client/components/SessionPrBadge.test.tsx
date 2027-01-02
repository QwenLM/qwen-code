// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import type { DaemonAutofixPrWatch } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider, type Language } from '../i18n';
import { indexAutofixPrWatches } from '../utils/autofixPrWatches';
import { resetPrAttentionAckForTests } from '../utils/prAttention';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from './autofixPr/AutofixPrContext';
import { SidebarHoverSuppressionContext } from './sidebar/sidebar-hover-suppression';
import {
  PrAttentionSignals,
  SessionPrBadge,
  describePrAttention,
  isTerminalSessionPr,
  openableSessionPrs,
  orderSessionPrsForDisplay,
  partitionSessionPrsForDisplay,
  selectPrimaryPrAttentionItem,
  sessionWatchStatus,
  type DescribedPrAttention,
} from './SessionPrBadge';
import badgeStyles from './SessionPrBadge.module.css';
import styles from './SessionPrStateIcon.module.css';

const openerState = vi.hoisted(() => ({
  // Default mirrors a non-desktop shell: the hook declines and the browser
  // handles the anchor natively.
  handle: false,
  callOnOpened: false,
}));
vi.mock('../hooks/useExternalLinkOpener', () => ({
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

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Root[] = [];

function mountRoot(): { container: HTMLElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  return { container, root };
}

function renderBadge(
  prs: DaemonSessionPrInfo[],
  compact = false,
  autofixCtx?: AutofixPrContextValue,
  sessionId?: string,
  language: Language = 'en',
  watchIconOnly?: boolean,
): HTMLElement {
  const { container, root } = mountRoot();
  const iconOnlyProp = watchIconOnly === undefined ? {} : { watchIconOnly };
  act(() => {
    root.render(
      <I18nProvider language={language}>
        {autofixCtx ? (
          <AutofixPrContext.Provider value={autofixCtx}>
            <SessionPrBadge
              prs={prs}
              compact={compact}
              {...iconOnlyProp}
              sessionId={sessionId}
            />
          </AutofixPrContext.Provider>
        ) : (
          <SessionPrBadge
            prs={prs}
            compact={compact}
            {...iconOnlyProp}
            sessionId={sessionId}
          />
        )}
      </I18nProvider>,
    );
  });
  return container;
}

const makeWatch = (
  over: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch => ({
  pr: 9500,
  repo: 'o/r',
  host: 'github.com',
  url: 'https://github.com/o/r/pull/9500',
  headRefName: 'feat',
  headSha: 'a'.repeat(40),
  pushes: 0,
  maxPushes: 10,
  session: 's1',
  preparedAt: null,
  lastCheck: null,
  checkedRecently: true,
  lastRound: null,
  stopped: null,
  watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
  ended: null,
  needsHuman: [],
  worktreeExists: true,
  fix: null,
  ...over,
});

function makeAutofixCtx(
  watches: DaemonAutofixPrWatch[],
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
  };
}

const pr = (
  number: number,
  state?: DaemonSessionPrInfo['state'],
): DaemonSessionPrInfo => ({
  number,
  url: `https://github.com/o/r/pull/${number}`,
  ...(state ? { state } : {}),
});

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) {
      mountedRoots.pop()?.unmount();
    }
  });
  document.body.replaceChildren();
  resetPrAttentionAckForTests();
});

describe('SessionPrBadge', () => {
  it('shows the GitHub-style state icon of the latest bound PR', () => {
    const iconOf = (state?: DaemonSessionPrInfo['state']) =>
      renderBadge([pr(9517, state)]).querySelector('a svg');
    expect(iconOf('merged')?.classList.contains('lucide-git-merge')).toBe(true);
    expect(
      iconOf('merged')?.classList.contains(styles.sessionPrStateMerged),
    ).toBe(true);
    expect(
      iconOf('closed')?.classList.contains('lucide-git-pull-request-closed'),
    ).toBe(true);
    expect(
      iconOf('closed')?.classList.contains(styles.sessionPrStateClosed),
    ).toBe(true);
    expect(iconOf('open')?.classList.contains('lucide-git-pull-request')).toBe(
      true,
    );
    expect(iconOf('open')?.classList.contains(styles.sessionPrStateOpen)).toBe(
      true,
    );
    // A state-less binding keeps the neutral icon without a state color.
    expect(iconOf()?.classList.contains('lucide-git-pull-request')).toBe(true);
    expect(iconOf()?.className).not.toContain('sessionPrState');
  });

  it('appends the state name to the aria-label for merged and closed PRs', () => {
    const labelOf = (state?: DaemonSessionPrInfo['state']) =>
      renderBadge([pr(9517, state)])
        .querySelector('a')
        ?.getAttribute('aria-label');
    expect(labelOf('merged')).toContain('Merged');
    expect(labelOf('closed')).toContain('Closed');
    expect(labelOf('open')).not.toContain('Open');
    expect(labelOf()).not.toContain('Open');
  });

  it('renders the last openable binding, not the last binding', () => {
    const badge = renderBadge([
      pr(9500),
      { number: 1, url: 'javascript:alert(1)' },
    ]);
    const anchor = badge.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/9500',
    );
    expect(anchor?.textContent).toBe('#9500');
    expect(anchor?.getAttribute('aria-label')).toBe('Pull Request #9500');
  });

  it('renders the latest-bound openable PR even when it is numbered lower', () => {
    // Recency is array position, not number, and the overflow counts only
    // the openable bindings.
    const badge = renderBadge([
      pr(9517, 'merged'),
      { number: 1, url: 'javascript:alert(1)' },
      pr(9500),
    ]);
    const anchor = badge.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/9500',
    );
    expect(anchor?.textContent).toBe('#9500 +1');
    expect(anchor?.getAttribute('aria-label')).toBe(
      'Pull Request #9500 (2 total)',
    );
  });

  it('opts into icon-only watch text only when asked', () => {
    const ctx = makeAutofixCtx([makeWatch()]);
    const { container: defaultCompact, root: defaultRoot } = mountRoot();
    act(() => {
      defaultRoot.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <SessionPrBadge prs={[pr(9500)]} compact />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    expect(
      defaultCompact.querySelector('a')?.className.split(/\s+/),
    ).not.toContain(badgeStyles.sessionPrBadgeWatchIconOnly);
    expect(
      defaultCompact.querySelector('[data-autofix-pr-badge-state="watching"]')
        ?.textContent,
    ).toBe('Watch');

    const iconOnly = renderBadge([pr(9500)], true, ctx, undefined, 'en', true);
    expect(iconOnly.querySelector('a')?.className.split(/\s+/)).toContain(
      badgeStyles.sessionPrBadgeWatchIconOnly,
    );
  });

  it('keeps the state icon and link on a compact merged-PR badge', () => {
    const anchor = renderBadge([pr(9517, 'merged')], true).querySelector('a');
    expect(anchor?.className).toContain(badgeStyles.sessionPrBadgeCompact);
    expect(
      anchor?.querySelector('svg')?.classList.contains('lucide-git-merge'),
    ).toBe(true);
    expect(anchor?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/9517',
    );
    expect(anchor?.getAttribute('aria-label')).toContain('Merged');
  });

  it('marks only compact open non-draft PRs with visible signals for icon compaction', () => {
    const activity = {
      observedAt: '2026-12-01T10:00:00Z',
      commentsObservedAt: '2026-12-01T10:00:00Z',
      mergeable: 'conflicting' as const,
      checks: 'failing' as const,
      failingChecks: ['CI'],
      reviewDecision: 'changes_requested' as const,
    };
    const cases: Array<[string, DaemonSessionPrInfo[], boolean]> = [
      ['open with signals', [{ ...pr(9600, 'open'), activity }], true],
      ['open without signals', [pr(9601, 'open')], false],
      [
        'draft with signals',
        [
          {
            ...pr(9602, 'open'),
            activity: { ...activity, isDraft: true, mergeStateStatus: 'draft' },
          },
        ],
        false,
      ],
      ['merged with activity', [{ ...pr(9603, 'merged'), activity }], false],
      ['closed with activity', [{ ...pr(9604, 'closed'), activity }], false],
      ['unknown state with signals', [{ ...pr(9606), activity }], false],
    ];
    for (const [label, prs, expected] of cases) {
      const anchor = renderBadge(prs, true).querySelector('a');
      expect([
        label,
        Boolean(anchor),
        anchor?.classList.contains(badgeStyles.openWithSignals),
      ]).toEqual([label, true, expected]);
    }
    const nonCompact = renderBadge(
      [{ ...pr(9605, 'open'), activity }],
      false,
    ).querySelector('a');
    expect(nonCompact?.classList.contains(badgeStyles.openWithSignals)).toBe(
      false,
    );
  });

  it('renders nothing when no binding is openable', () => {
    expect(
      renderBadge([{ number: 1, url: 'javascript:alert(1)' }]).querySelector(
        'a',
      ),
    ).toBeNull();
  });

  it('renders scheduled states, rejects stale cache on error, and matches WCAG 2.5.3 Label in Name', () => {
    const overdue = makeWatch({
      checkedRecently: false,
      lastCheck: '2026-01-01T00:00:00Z',
    });
    const fixing = makeWatch({
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
    });
    const retrying = makeWatch({
      fix: { attempt: null, startedAt: null, fresh: false },
    });
    const pending = makeWatch({ checkedRecently: false });
    const human = makeWatch({
      needsHuman: [
        { sha: 'a'.repeat(40), at: 'now', text: 'q1' },
        { sha: 'a'.repeat(40), at: 'now', text: 'q2' },
      ],
    });
    for (const [w, expected] of [
      [pending, 'First check'],
      [overdue, 'Overdue'],
      [retrying, 'Retry due'],
      [makeWatch({ watch: null, checkedRecently: false }), undefined],
      [makeWatch({ stopped: 'merged' }), undefined],
    ] as const) {
      expect(
        renderBadge([pr(9500)], false, makeAutofixCtx([w])).querySelector(
          '[data-autofix-pr-badge-state]',
        )?.textContent,
      ).toBe(expected);
    }
    expect(
      [makeWatch(), fixing, retrying, overdue, pending].map(
        (w) =>
          renderBadge([pr(9500)], true, makeAutofixCtx([w])).querySelector(
            '[data-autofix-pr-badge-state]',
          )?.textContent,
      ),
    ).toEqual(['Watch', 'Fix', 'Retry', 'Late', 'Wait']);

    const errCtx = { ...makeAutofixCtx([makeWatch()]), error: '503' };
    const errBadge = renderBadge([pr(9500)], false, errCtx);
    expect(errBadge.querySelector('a')?.getAttribute('aria-label')).toContain(
      'Watch refresh failed',
    );
    expect(errBadge.textContent).not.toContain('Watching');
    expect(
      sessionWatchStatus(errCtx, [
        { number: 1, url: 'https://example.com/not-a-pr', state: 'open' },
      ]),
    ).toBeNull();
    expect(
      sessionWatchStatus({ ...makeAutofixCtx([makeWatch()]), loaded: false }, [
        pr(9500),
      ]),
    ).toBeNull();

    const contexts = [
      makeAutofixCtx([makeWatch()]),
      makeAutofixCtx([fixing]),
      makeAutofixCtx([retrying]),
      makeAutofixCtx([human]),
      makeAutofixCtx([overdue]),
      makeAutofixCtx([pending]),
      errCtx,
    ];
    for (const lang of ['en', 'zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      for (const compact of [false, true]) {
        for (const ctx of contexts) {
          const dom = renderBadge([pr(9500)], compact, ctx, undefined, lang);
          const visible =
            dom.querySelector('[data-autofix-pr-badge-state]')?.textContent ??
            '';
          const aria = dom.querySelector('a')?.getAttribute('aria-label') ?? '';
          expect(visible.length).toBeGreaterThan(0);
          expect(aria.toLowerCase()).toContain(visible.toLowerCase());
        }
      }
    }
  });

  it('shows a watch icon, text and status suffix for open PRs', () => {
    const watchingBadge = renderBadge(
      [pr(9500, 'open')],
      false,
      makeAutofixCtx([makeWatch()]),
    );
    const watchingDot = watchingBadge.querySelector(
      '[data-autofix-pr-badge-state]',
    );
    expect(watchingDot?.getAttribute('data-autofix-pr-badge-state')).toBe(
      'watching',
    );
    expect(watchingDot?.textContent).toBe('Watching');
    expect(watchingDot?.querySelector('svg')).toBeTruthy();
    expect(
      watchingBadge.querySelector('a')?.getAttribute('aria-label'),
    ).toContain('Watching');

    const fixingBadge = renderBadge(
      [pr(9500, 'open')],
      false,
      makeAutofixCtx([
        makeWatch({
          fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
        }),
      ]),
    );
    const fixingDot = fixingBadge.querySelector(
      '[data-autofix-pr-badge-state]',
    );
    expect(fixingDot?.getAttribute('data-autofix-pr-badge-state')).toBe(
      'fixing',
    );
    expect(fixingDot?.textContent).toBe('Fixing');

    const needsHumanBadge = renderBadge(
      [pr(9500, 'open')],
      false,
      makeAutofixCtx([
        makeWatch({
          needsHuman: [
            {
              sha: 'a'.repeat(40),
              at: '2026-11-28T00:00:00Z',
              text: 'Needs decision',
            },
          ],
        }),
      ]),
    );
    const needsHumanDot = needsHumanBadge.querySelector(
      '[data-autofix-pr-badge-state]',
    );
    expect(needsHumanDot?.getAttribute('data-autofix-pr-badge-state')).toBe(
      'needsHuman',
    );
    expect(needsHumanDot?.textContent).toBe('Human 1');
    expect(
      needsHumanBadge.querySelector('a')?.getAttribute('aria-label'),
    ).toContain('Human 1');

    const mergedBadge = renderBadge(
      [pr(9500, 'merged')],
      false,
      makeAutofixCtx([makeWatch()]),
    );
    expect(
      mergedBadge.querySelector('[data-autofix-pr-badge-state]'),
    ).toBeNull();

    // When the latest bound PR is merged while an earlier bound PR is open &
    // watched, active-first selection promotes #9500 as primary so its watch
    // dot surfaces without ever announcing a merged PR as "Merged · Watching".
    const mixedBadge = renderBadge(
      [pr(9500, 'open'), pr(9501, 'merged')],
      false,
      makeAutofixCtx([makeWatch({ pr: 9500 })]),
    );
    expect(mixedBadge.querySelector('a')?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/9500',
    );
    expect(
      mixedBadge
        .querySelector('[data-autofix-pr-badge-state]')
        ?.getAttribute('data-autofix-pr-badge-state'),
    ).toBe('watching');
    const mixedAria = mixedBadge.querySelector('a')?.getAttribute('aria-label');
    expect(mixedAria).toContain('Watching');
    expect(mixedAria).not.toContain('Merged');

    // When all bound PRs are terminal, stale watch entries must never announce
    // a merged/closed PR as watching.
    const allTerminalWatchedBadge = renderBadge(
      [pr(9500, 'merged'), pr(9501, 'closed')],
      false,
      makeAutofixCtx([makeWatch({ pr: 9500 })]),
    );
    expect(
      allTerminalWatchedBadge.querySelector('[data-autofix-pr-badge-state]'),
    ).toBeNull();
    expect(
      allTerminalWatchedBadge.querySelector('a')?.getAttribute('aria-label'),
    ).not.toContain('Watching');
  });

  it('shows conflict, CI failure, review decision, new comment, and remote update signals with matching legend tooltip and acknowledges on click', () => {
    const { container, root } = mountRoot();
    const renderWith = (
      entry: DaemonSessionPrInfo,
      hoverSuppressed = false,
    ) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SidebarHoverSuppressionContext.Provider value={hoverSuppressed}>
              <SessionPrBadge prs={[entry]} sessionId="session-1" />
            </SidebarHoverSuppressionContext.Provider>
          </I18nProvider>,
        );
      });
    };
    const openBadgeTooltip = () => {
      const anchor = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      )!;
      act(() => {
        anchor.focus();
      });
      return document.querySelector<HTMLElement>(
        '[data-web-shell-pr-badge-tooltip]',
      );
    };
    const closeBadgeTooltip = () => {
      const anchor = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      );
      act(() => {
        anchor?.blur();
      });
    };

    const baseline: DaemonSessionPrInfo = {
      ...pr(17417, 'open'),
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        commentsObservedAt: '2026-12-01T10:00:00Z',
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        checks: 'passing',
        reviewDecision: 'review_required',
      },
    };
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:07:00Z'));
    try {
      renderWith(baseline);
      expect(
        container.querySelector('[data-web-shell-pr-attention]'),
      ).toBeNull();
      // Native title is omitted so it never overlaps the rich Radix tooltip.
      expect(container.querySelector('a')?.getAttribute('title')).toBeNull();
      const baselineTooltip = openBadgeTooltip();
      expect(baselineTooltip).not.toBeNull();
      expect(baselineTooltip?.textContent).toContain('Review required');
      expect(baselineTooltip?.textContent).toContain('Synced 7 min ago');
      closeBadgeTooltip();

      const active: DaemonSessionPrInfo = {
        ...pr(17417, 'open'),
        activity: {
          observedAt: '2026-12-01T10:05:00Z',
          commentsObservedAt: '2026-12-01T10:05:00Z',
          headSha: 'b'.repeat(40),
          mergeable: 'conflicting',
          checks: 'failing',
          failingChecks: ['CI / unit', 'CI / lint'],
          reviewDecision: 'changes_requested',
          latestComment: {
            id: 'PRRC_1',
            createdAt: '2026-12-01T10:02:00Z',
            author: 'octocat',
          },
        },
      };
      renderWith(active);
      const anchor = container.querySelector('a')!;
      expect(
        container.querySelector('[data-pr-signal="conflict"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-pr-signal="ci"]')?.textContent,
      ).toBe('2');
      expect(
        container.querySelector('[data-pr-signal="changes_requested"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-pr-signal="comment"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-pr-signal="remote"]'),
      ).not.toBeNull();

      // Upgraded icons stay distinct and match the legend tooltip 1:1.
      const expectedIconClass: Record<string, string> = {
        conflict: 'lucide-triangle-alert',
        ci: 'lucide-circle-x',
        changes_requested: 'lucide-file-diff',
        comment: 'lucide-message-square-dot',
        remote: 'lucide-git-commit-horizontal',
      };
      const activeTooltip = openBadgeTooltip()!;
      expect(activeTooltip).not.toBeNull();
      for (const [signal, iconClass] of Object.entries(expectedIconClass)) {
        const badgeIcon = container.querySelector(
          `[data-pr-signal="${signal}"] svg`,
        );
        const tooltipIcon = activeTooltip.querySelector(
          `[data-pr-signal="${signal}"] svg`,
        );
        expect(badgeIcon?.classList.contains(iconClass)).toBe(true);
        expect(tooltipIcon?.classList.contains(iconClass)).toBe(true);
      }
      expect(activeTooltip.textContent).toContain('Merge conflict');
      expect(activeTooltip.textContent).toContain('Checks failing (2)');
      expect(activeTooltip.textContent).toContain('CI / unit, CI / lint');
      expect(activeTooltip.textContent).toContain('Changes requested');
      expect(activeTooltip.textContent).toContain(
        'New comment by @octocat · 5 min ago',
      );
      expect(activeTooltip.textContent).toContain('Remote head bbbbbbb');
      expect(activeTooltip.textContent).toContain('Synced 2 min ago');
      expect(activeTooltip.textContent).not.toContain('2026-12-01T10:05:00Z');
      expect(anchor.getAttribute('aria-label')).toContain('Merge conflict');
      expect(anchor.getAttribute('aria-label')).toContain('Checks failing (2)');
      expect(anchor.getAttribute('aria-label')).toContain('Changes requested');
      expect(anchor.getAttribute('aria-label')).toContain(
        'New comment by @octocat · 5 min ago',
      );
      expect(anchor.getAttribute('aria-label')).toContain(
        'Remote head bbbbbbb',
      );

      // Sidebar hover suppression (e.g. open context menu) closes the tooltip.
      renderWith(active, true);
      expect(
        document.querySelector('[data-web-shell-pr-badge-tooltip]'),
      ).toBeNull();
      renderWith(active, false);
      closeBadgeTooltip();

      act(() => {
        anchor.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(container.querySelector('[data-pr-signal="comment"]')).toBeNull();
      expect(container.querySelector('[data-pr-signal="remote"]')).toBeNull();
      expect(
        container.querySelector('[data-pr-signal="conflict"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-pr-signal="changes_requested"]'),
      ).not.toBeNull();

      renderWith({
        ...pr(17417, 'open'),
        activity: {
          observedAt: '2026-12-01T10:10:00Z',
          commentsObservedAt: '2026-12-01T10:10:00Z',
          headSha: 'b'.repeat(40),
          mergeable: 'mergeable',
          checks: 'passing',
          reviewDecision: 'approved',
        },
      });
      expect(
        container.querySelector(
          '[data-pr-signal="approved"] svg.lucide-user-check',
        ),
      ).not.toBeNull();
      expect(container.querySelector('[data-pr-signal="conflict"]')).toBeNull();
      const approvedTooltip = openBadgeTooltip();
      expect(approvedTooltip?.textContent).toContain('Approved');
      expect(
        approvedTooltip?.querySelector(
          '[data-pr-signal="approved"] svg.lucide-user-check',
        ),
      ).not.toBeNull();
      closeBadgeTooltip();

      renderWith({
        ...pr(17417, 'open'),
        activity: {
          observedAt: '2026-12-01T10:07:00Z',
          headSha: 'b'.repeat(40),
          mergeable: 'mergeable',
          checks: 'failing',
          failingChecks: ['c1', 'c2', 'c3', 'c4', 'c5'],
          failingChecksTotal: 8,
        },
      });
      expect(
        container.querySelector('[data-pr-signal="ci"]')?.textContent,
      ).toBe('8');
      const truncatedTooltip = openBadgeTooltip();
      expect(truncatedTooltip?.textContent).toContain('+3 more');
      expect(truncatedTooltip?.textContent).toContain('Comments unavailable');
      closeBadgeTooltip();

      // When commentsObservedAt is older than observedAt, show its last-synced timestamp.
      renderWith({
        ...pr(17417, 'open'),
        activity: {
          observedAt: '2026-12-01T10:15:00Z',
          commentsObservedAt: '2026-12-01T10:10:00Z',
          headSha: 'b'.repeat(40),
          checks: 'passing',
        },
      });
      const staleTooltip = openBadgeTooltip();
      expect(staleTooltip?.textContent).toContain('Comments synced');
      closeBadgeTooltip();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['merged', 'closed'] as const)(
    'suppresses attention signals for %s PRs (R1-10)',
    (terminalState) => {
      const badge = renderBadge(
        [
          {
            ...pr(17417, terminalState),
            activity: {
              observedAt: '2026-12-01T10:00:00Z',
              commentsObservedAt: '2026-12-01T10:00:00Z',
              mergeable: 'conflicting',
              checks: 'failing',
              reviewDecision: 'approved',
            },
          },
        ],
        false,
        undefined,
        'session-1',
      );
      expect(badge.querySelector('[data-web-shell-pr-attention]')).toBeNull();
    },
  );
  it('acknowledges on middle-click but not on a right-button auxclick', () => {
    const { container, root } = mountRoot();
    const base: DaemonSessionPrInfo = {
      ...pr(17417, 'open'),
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        commentsObservedAt: '2026-12-01T10:00:00Z',
        headSha: 'a'.repeat(40),
        checks: 'passing',
      },
    };
    const withComment = (id: string): DaemonSessionPrInfo => ({
      ...base,
      activity: {
        ...base.activity!,
        observedAt: '2026-12-01T10:05:00Z',
        commentsObservedAt: '2026-12-01T10:05:00Z',
        latestComment: {
          id,
          createdAt: '2026-12-01T10:04:00Z',
          author: 'octocat',
        },
      },
    });
    const render = (sessionId: string, entry: DaemonSessionPrInfo) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={[entry]} sessionId={sessionId} />
          </I18nProvider>,
        );
      });
    const aux = (button: number) =>
      act(() => {
        container.querySelector('a')!.dispatchEvent(
          new MouseEvent('auxclick', {
            bubbles: true,
            cancelable: true,
            button,
          }),
        );
      });
    try {
      // Middle-click ("open link in new tab") never fires a click event, so it
      // must acknowledge on its own.
      render('session-mid', base);
      render('session-mid', withComment('PRRC_mid'));
      expect(
        container.querySelector('[data-pr-signal="comment"]'),
      ).not.toBeNull();
      aux(1);
      render('session-mid', withComment('PRRC_mid'));
      expect(container.querySelector('[data-pr-signal="comment"]')).toBeNull();

      // Contrastive arm: a right-button auxclick acknowledges nothing.
      render('session-right', base);
      render('session-right', withComment('PRRC_right'));
      expect(
        container.querySelector('[data-pr-signal="comment"]'),
      ).not.toBeNull();
      aux(2);
      render('session-right', withComment('PRRC_right'));
      expect(
        container.querySelector('[data-pr-signal="comment"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('clears the signal only after the desktop opener actually opened the PR', () => {
    const { container, root } = mountRoot();
    const base: DaemonSessionPrInfo = {
      ...pr(17417, 'open'),
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        commentsObservedAt: '2026-12-01T10:00:00Z',
        headSha: 'a'.repeat(40),
        checks: 'passing',
      },
    };
    const active: DaemonSessionPrInfo = {
      ...base,
      activity: {
        ...base.activity!,
        observedAt: '2026-12-01T10:05:00Z',
        commentsObservedAt: '2026-12-01T10:05:00Z',
        latestComment: {
          id: 'PRRC_open',
          createdAt: '2026-12-01T10:04:00Z',
          author: 'octocat',
        },
      },
    };
    const renderEntry = (sessionId: string, entry: DaemonSessionPrInfo) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={[entry]} sessionId={sessionId} />
          </I18nProvider>,
        );
      });
    // Baseline first: a comment already present at first sight is absorbed.
    const render = (sessionId: string) => renderEntry(sessionId, active);
    const baseline = (sessionId: string) => renderEntry(sessionId, base);
    const click = () =>
      act(() => {
        container
          .querySelector('a')!
          .dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true }),
          );
      });
    try {
      // Desktop opener takes over but the open FAILS (no onOpened callback):
      // the attention signal must survive so the user can retry.
      openerState.handle = true;
      openerState.callOnOpened = false;
      baseline('session-open-fail');
      render('session-open-fail');
      expect(
        container.querySelector('[data-pr-signal="comment"]'),
      ).not.toBeNull();
      click();
      render('session-open-fail');
      expect(
        container.querySelector('[data-pr-signal="comment"]'),
      ).not.toBeNull();

      // Control arm: the open succeeds, so the signal clears.
      openerState.callOnOpened = true;
      baseline('session-open-ok');
      render('session-open-ok');
      click();
      render('session-open-ok');
      expect(container.querySelector('[data-pr-signal="comment"]')).toBeNull();
    } finally {
      openerState.handle = false;
      openerState.callOnOpened = false;
      act(() => root.unmount());
    }
  });

  it('keeps only openable bindings, in binding order', () => {
    // Bound later but numbered lower, so a sort by number cannot pass.
    const first = pr(9517, 'merged');
    const latest = pr(9500);
    expect(
      openableSessionPrs([
        { number: 1, url: 'javascript:alert(1)' },
        first,
        { number: 2, url: '   ' },
        latest,
      ]),
    ).toEqual([first, latest]);
  });

  it('keeps badge tooltips mutually exclusive across sibling badges and stops clicks inside the legend from bubbling to the row', () => {
    const { container, root } = mountRoot();
    const rowClick = vi.fn();
    const rowDoubleClick = vi.fn();
    const rowPointerDown = vi.fn();
    const entryA: DaemonSessionPrInfo = {
      ...pr(101, 'open'),
      activity: {
        observedAt: '2026-12-01T10:05:00Z',
        headSha: 'a'.repeat(40),
        mergeable: 'conflicting',
      },
    };
    const entryB: DaemonSessionPrInfo = {
      ...pr(102, 'open'),
      activity: {
        observedAt: '2026-12-01T10:05:00Z',
        headSha: 'b'.repeat(40),
        reviewDecision: 'approved',
      },
    };
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <div>
              <div
                onClick={rowClick}
                onDoubleClick={rowDoubleClick}
                onPointerDown={rowPointerDown}
              >
                <SessionPrBadge prs={[entryA]} sessionId="row-a" compact />
              </div>
              <div>
                <SessionPrBadge prs={[entryB]} sessionId="row-b" compact />
              </div>
            </div>
          </I18nProvider>,
        );
      });

      const anchors = container.querySelectorAll<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      );
      expect(anchors).toHaveLength(2);

      // Focus badge A -> legend A opens; interacting inside the legend must
      // not bubble through the React portal to the surrounding session row.
      act(() => {
        anchors[0]!.focus();
      });
      const tooltipsAfterA = document.querySelectorAll(
        '[data-web-shell-pr-badge-tooltip-content]',
      );
      expect(tooltipsAfterA).toHaveLength(1);
      expect(tooltipsAfterA[0]!.textContent).toContain('#101');

      act(() => {
        tooltipsAfterA[0]!.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, cancelable: true }),
        );
        tooltipsAfterA[0]!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        tooltipsAfterA[0]!.dispatchEvent(
          new MouseEvent('dblclick', { bubbles: true, cancelable: true }),
        );
      });
      expect(rowPointerDown).not.toHaveBeenCalled();
      expect(rowClick).not.toHaveBeenCalled();
      expect(rowDoubleClick).not.toHaveBeenCalled();

      // Opening badge B's legend dismisses badge A's legend so only one stays open.
      act(() => {
        anchors[1]!.focus();
      });
      const tooltipsAfterB = document.querySelectorAll(
        '[data-web-shell-pr-badge-tooltip-content]',
      );
      expect(tooltipsAfterB).toHaveLength(1);
      expect(tooltipsAfterB[0]!.textContent).toContain('#102');
    } finally {
      act(() => root.unmount());
    }
  });

  it('shows a static muted Checks pending indicator and matching legend entry while checks are pending, including alongside approved', () => {
    const { container, root } = mountRoot();
    const renderWith = (entry: DaemonSessionPrInfo) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={[entry]} sessionId="session-ci-pending" />
          </I18nProvider>,
        );
      });
    };

    const pendingApproved: DaemonSessionPrInfo = {
      ...pr(17418, 'open'),
      activity: {
        observedAt: '2026-12-01T10:05:00Z',
        commentsObservedAt: '2026-12-01T10:05:00Z',
        headSha: 'c'.repeat(40),
        mergeable: 'mergeable',
        checks: 'pending',
        pendingChecks: ['CI / e2e'],
        pendingChecksTotal: 3,
        reviewDecision: 'approved',
      },
    };
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:07:00Z'));
    try {
      // Standalone pending CI (with no other signals) still opens the attention group.
      const pendingOnly: DaemonSessionPrInfo = {
        ...pr(17418, 'open'),
        activity: {
          observedAt: '2026-12-01T10:05:00Z',
          commentsObservedAt: '2026-12-01T10:05:00Z',
          headSha: 'c'.repeat(40),
          mergeable: 'mergeable',
          checks: 'pending',
        },
      };
      renderWith(pendingOnly);
      expect(
        container.querySelector('[data-web-shell-pr-attention]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-pr-signal="ci_pending"]'),
      ).not.toBeNull();
      expect(container.querySelector('[data-pr-signal="approved"]')).toBeNull();

      renderWith(pendingApproved);
      const anchor = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      )!;
      const pendingSignal = container.querySelector<HTMLElement>(
        '[data-pr-signal="ci_pending"]',
      );
      expect(pendingSignal).not.toBeNull();
      expect(pendingSignal?.textContent).toBe('3');
      expect(pendingSignal?.className).toContain(badgeStyles.attentionMuted);
      expect(
        pendingSignal
          ?.querySelector('svg')
          ?.classList.contains('lucide-circle-dot-dashed'),
      ).toBe(true);
      expect(
        container.querySelector('[data-pr-signal="approved"]'),
      ).not.toBeNull();
      expect(container.querySelector('[data-pr-signal="ci"]')).toBeNull();
      expect(anchor.getAttribute('aria-label')).toContain('Checks pending');
      expect(anchor.getAttribute('aria-label')).toContain('Approved');

      // Legend tooltip mirrors the exact icon and tone.
      act(() => {
        anchor.focus();
      });
      const tooltip = document.querySelector<HTMLElement>(
        '[data-web-shell-pr-badge-tooltip]',
      );
      expect(tooltip).not.toBeNull();
      const tooltipPendingRow = tooltip?.querySelector<HTMLElement>(
        '[data-pr-signal="ci_pending"]',
      );
      expect(tooltipPendingRow?.textContent).toContain('Checks pending (3)');
      expect(tooltipPendingRow?.textContent).toContain('CI / e2e (+2 more)');
      expect(
        tooltipPendingRow
          ?.querySelector('svg')
          ?.classList.contains('lucide-circle-dot-dashed'),
      ).toBe(true);
      expect(
        tooltipPendingRow
          ?.querySelector('svg')
          ?.classList.contains(badgeStyles.attentionMuted),
      ).toBe(true);
      expect(tooltip?.textContent).toContain('Remote head ccccccc');
      expect(tooltip?.textContent).toContain('Synced 2 min ago');
      act(() => {
        anchor.blur();
      });

      // Clicking the badge does not clear pending CI (it is an absolute PR state).
      act(() => {
        anchor.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(
        container.querySelector('[data-pr-signal="ci_pending"]'),
      ).not.toBeNull();

      // Transitioning to passing removes the pending CI indicator.
      renderWith({
        ...pendingApproved,
        activity: {
          ...pendingApproved.activity!,
          observedAt: '2026-12-01T10:10:00Z',
          checks: 'passing',
          pendingChecks: undefined,
          pendingChecksTotal: undefined,
        },
      });
      expect(
        container.querySelector('[data-pr-signal="ci_pending"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-pr-signal="approved"]'),
      ).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps compact failing priority while detailing pending checks beside a failure', () => {
    const both = {
      isDraft: false,
      hasConflict: false,
      hasFailingCi: true,
      hasPendingCi: false,
      failingChecksCount: 1,
      failingChecks: ['CI / unit'],
      pendingChecksCount: 3,
      pendingChecks: ['CI / e2e'],
      isMergeReady: false,
      isBehind: false,
      isMergeBlocked: false,
      unresolvedReviewThreadsCount: 0,
      unresolvedReviewThreadsTruncated: false,
      unresolvedReviewThreadAuthorsCount: 0,
      unresolvedReviewThreadAuthors: [],
      approvedByCount: 0,
      approvedBy: [],
      changesRequestedByCount: 0,
      changesRequestedBy: [],
      hasNewComment: false,
      verificationMatchesHead: false,
      hasFailingVerification: false,
      hasRemoteUpdate: false,
      commentsStale: false,
    };
    const { container, root } = mountRoot();
    act(() => {
      root.render(<PrAttentionSignals attention={both} />);
    });
    expect(container.querySelector('[data-pr-signal="ci"]')).not.toBeNull();
    expect(container.querySelector('[data-pr-signal="ci_pending"]')).toBeNull();

    const described = describePrAttention(both, (key) => key);
    expect(described.items.map((item) => item.kind)).toEqual([
      'ci',
      'ci_pending',
    ]);
    expect(described.ariaLabels).toEqual([
      'sidebar.sessionPrCiFailedCount',
      'sidebar.sessionPrCiPendingCount',
    ]);
  });

  it('selects the mobile primary conclusion from described items without a second status derivation', () => {
    const described: DescribedPrAttention = {
      ariaLabels: [],
      detailLines: [],
      metaLines: [],
      items: [
        { kind: 'approved', tone: 'success', label: 'Approved' },
        { kind: 'ci_pending', tone: 'muted', label: 'Checks pending' },
        {
          kind: 'changes_requested',
          tone: 'warning',
          label: 'Changes requested',
        },
      ],
    };
    expect(selectPrimaryPrAttentionItem(described)?.kind).toBe(
      'changes_requested',
    );
    expect(
      selectPrimaryPrAttentionItem({
        ...described,
        items: [
          ...described.items,
          { kind: 'ci', tone: 'danger', label: 'Checks failing' } as const,
        ],
      })?.kind,
    ).toBe('ci');
    expect(
      selectPrimaryPrAttentionItem({
        ...described,
        items: [
          { kind: 'approved', tone: 'success', label: 'Approved' } as const,
          {
            kind: 'ready_to_merge',
            tone: 'success',
            label: 'Ready to merge',
          } as const,
        ],
      })?.kind,
    ).toBe('ready_to_merge');

    for (const [priority, lower] of [
      ['conflict', 'ci'],
      ['changes_requested', 'unresolved_threads'],
      ['ci_pending', 'review_required'],
      ['review_required', 'ready_to_merge'],
    ] as const) {
      const ordered: DescribedPrAttention = {
        ...described,
        items: [
          { kind: lower, tone: 'muted', label: lower },
          { kind: priority, tone: 'muted', label: priority },
        ],
      };
      expect(selectPrimaryPrAttentionItem(ordered)?.kind).toBe(priority);
    }
  });

  it('renders pending CI independently alongside conflict and changes_requested', () => {
    const { container, root } = mountRoot();
    const combined: DaemonSessionPrInfo = {
      ...pr(17419, 'open'),
      activity: {
        observedAt: '2026-12-01T10:05:00Z',
        commentsObservedAt: '2026-12-01T10:05:00Z',
        headSha: 'd'.repeat(40),
        mergeable: 'conflicting',
        checks: 'pending',
        reviewDecision: 'changes_requested',
      },
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[combined]} sessionId="session-ci-pending-mix" />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-pr-signal="conflict"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-pr-signal="ci_pending"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-pr-signal="changes_requested"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-pr-signal="ci"]')).toBeNull();

    const anchor = container.querySelector<HTMLAnchorElement>(
      'a[data-web-shell-pr-badge]',
    )!;
    act(() => {
      anchor.focus();
    });
    const tooltip = document.querySelector<HTMLElement>(
      '[data-web-shell-pr-badge-tooltip]',
    );
    expect(
      tooltip?.querySelector('[data-pr-signal="conflict"]')?.textContent,
    ).toContain('Merge conflict');
    expect(
      tooltip?.querySelector('[data-pr-signal="ci_pending"]')?.textContent,
    ).toContain('Checks pending');
    expect(
      tooltip?.querySelector('[data-pr-signal="changes_requested"]')
        ?.textContent,
    ).toContain('Changes requested');
    act(() => {
      anchor.blur();
      root.unmount();
    });
  });

  it('renders unresolved review thread counts (exact and overflow) and keeps them after acknowledging new comments', () => {
    const { container, root } = mountRoot();
    const sessionId = 'session-unresolved-threads';
    const initial: DaemonSessionPrInfo = {
      ...pr(19550, 'open'),
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        commentsObservedAt: '2026-12-01T10:00:00Z',
        headSha: 'a'.repeat(40),
        checks: 'passing',
        unresolvedReviewThreads: 3,
      },
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[initial]} sessionId={sessionId} />
        </I18nProvider>,
      );
    });
    const threadsBadge = container.querySelector(
      '[data-pr-signal="unresolved_threads"]',
    );
    expect(threadsBadge?.textContent).toBe('3');

    // Deliver a new comment alongside truncated unresolved threads (12+).
    const updated: DaemonSessionPrInfo = {
      ...initial,
      activity: {
        ...initial.activity!,
        observedAt: '2026-12-01T10:05:00Z',
        commentsObservedAt: '2026-12-01T10:05:00Z',
        unresolvedReviewThreads: 12,
        unresolvedReviewThreadsTruncated: true,
        latestComment: {
          id: 'PRRC_new',
          createdAt: '2026-12-01T10:04:00Z',
          author: 'reviewer',
        },
      },
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[updated]} sessionId={sessionId} />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-pr-signal="unresolved_threads"]')
        ?.textContent,
    ).toBe('12+');
    expect(
      container.querySelector('[data-pr-signal="comment"]'),
    ).not.toBeNull();

    const anchor = container.querySelector<HTMLAnchorElement>(
      'a[data-web-shell-pr-badge]',
    )!;
    expect(anchor.getAttribute('aria-label')).toContain(
      '12+ unresolved review threads',
    );
    act(() => {
      anchor.focus();
    });
    const tooltip = document.querySelector<HTMLElement>(
      '[data-web-shell-pr-badge-tooltip]',
    )!;
    expect(
      tooltip.querySelector('[data-pr-signal="unresolved_threads"]')
        ?.textContent,
    ).toContain('12+ unresolved review threads');
    // Badge and tooltip icons for unresolved_threads match identically.
    const badgeSvgHtml = container.querySelector(
      '[data-pr-signal="unresolved_threads"] svg',
    )?.innerHTML;
    const tooltipSvgHtml = tooltip.querySelector(
      '[data-pr-signal="unresolved_threads"] svg',
    )?.innerHTML;
    expect(badgeSvgHtml).toBeTruthy();
    expect(tooltipSvgHtml).toBe(badgeSvgHtml);

    // Clicking the badge acknowledges the unread comment dot, but unresolved threads stay visible.
    act(() => {
      anchor.click();
    });
    expect(container.querySelector('[data-pr-signal="comment"]')).toBeNull();
    expect(
      container.querySelector('[data-pr-signal="unresolved_threads"]')
        ?.textContent,
    ).toBe('12+');
    act(() => {
      anchor.blur();
      root.unmount();
    });
  });

  it('collapses Approved into Ready to merge on the compact badge while keeping both in the legend, and distinguishes Approved + Blocked, Behind, and Draft', () => {
    const { container, root } = mountRoot();

    // 1. Ready to merge (CLEAN + Approved): badge shows ready_to_merge only; legend shows both.
    const readyPr: DaemonSessionPrInfo = {
      ...pr(19551, 'open'),
      activity: {
        observedAt: '2026-12-01T10:05:00Z',
        commentsObservedAt: '2026-12-01T10:05:00Z',
        mergeable: 'mergeable',
        mergeStateStatus: 'clean',
        checks: 'passing',
        reviewDecision: 'approved',
      },
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[readyPr]} sessionId="s-ready" />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-pr-signal="ready_to_merge"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-pr-signal="approved"]')).toBeNull();
    const anchor = container.querySelector<HTMLAnchorElement>(
      'a[data-web-shell-pr-badge]',
    )!;
    expect(anchor.getAttribute('aria-label')).toContain('Ready to merge');
    expect(anchor.getAttribute('aria-label')).not.toContain('Approved');
    act(() => {
      anchor.focus();
    });
    const readyTooltip = document.querySelector<HTMLElement>(
      '[data-web-shell-pr-badge-tooltip]',
    )!;
    expect(
      readyTooltip.querySelector('[data-pr-signal="ready_to_merge"]')
        ?.textContent,
    ).toContain('Ready to merge');
    expect(
      readyTooltip.querySelector('[data-pr-signal="approved"]')?.textContent,
    ).toContain('Approved');

    // 2. Approved + BLOCKED: badge shows approved (not ready_to_merge); legend explains merge gate.
    const blockedPr: DaemonSessionPrInfo = {
      ...readyPr,
      activity: { ...readyPr.activity!, mergeStateStatus: 'blocked' },
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[blockedPr]} sessionId="s-ready" />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-pr-signal="ready_to_merge"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-pr-signal="approved"]'),
    ).not.toBeNull();
    expect(
      document.querySelector(
        '[data-web-shell-pr-badge-tooltip] [data-pr-signal="merge_blocked"]',
      )?.textContent,
    ).toContain('Blocked by merge rules');

    // 3. Branch behind base: detail-only signal, no extra compact badge icon.
    const behindPr: DaemonSessionPrInfo = {
      ...readyPr,
      activity: {
        ...readyPr.activity!,
        reviewDecision: undefined,
        mergeStateStatus: 'behind',
      },
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[behindPr]} sessionId="s-ready" />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[data-web-shell-pr-attention]')).toBeNull();
    expect(
      document.querySelector(
        '[data-web-shell-pr-badge-tooltip] [data-pr-signal="behind"]',
      )?.textContent,
    ).toContain('Branch behind base');

    // 4. Draft PR renders muted draft icon and Draft state suffix.
    const draftPr: DaemonSessionPrInfo = {
      ...readyPr,
      activity: {
        ...readyPr.activity!,
        isDraft: true,
        mergeStateStatus: 'draft',
      },
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[draftPr]} sessionId="s-ready" />
        </I18nProvider>,
      );
    });
    const draftSvg = container.querySelector(
      `svg.${styles.sessionPrStateDraft}`,
    );
    expect(draftSvg).not.toBeNull();
    expect(draftSvg?.classList.contains('lucide-git-pull-request-draft')).toBe(
      true,
    );
    expect(anchor.getAttribute('aria-label')).toContain('Draft');
    expect(
      container.querySelector('[data-pr-signal="ready_to_merge"]'),
    ).toBeNull();

    // 5. R1-1: CLEAN + Approved without a comment observation stays conservative
    // (badge keeps Approved, never flashes Ready to merge, legend notes comments unavailable).
    const unobservedCommentsPr: DaemonSessionPrInfo = {
      ...readyPr,
      activity: {
        observedAt: readyPr.activity!.observedAt,
        mergeable: 'mergeable',
        mergeStateStatus: 'clean',
        checks: 'passing',
        reviewDecision: 'approved',
      },
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[unobservedCommentsPr]} sessionId="s-ready" />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-pr-signal="ready_to_merge"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-pr-signal="approved"]'),
    ).not.toBeNull();
    expect(
      document.querySelector(
        '[data-web-shell-pr-badge-tooltip] [data-pr-signal="ready_to_merge"]',
      ),
    ).toBeNull();
    expect(
      document.querySelector('[data-web-shell-pr-badge-tooltip] [data-pr-meta]')
        ?.textContent,
    ).toContain('Comments unavailable');

    // 6. R2-1: CLEAN without reviewDecision (repo without required reviews) still shows Ready to merge.
    const { reviewDecision: _noDecision, ...cleanNoDecisionActivity } =
      readyPr.activity!;
    const readyWithoutDecisionPr: DaemonSessionPrInfo = {
      ...readyPr,
      activity: cleanNoDecisionActivity,
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[readyWithoutDecisionPr]} sessionId="s-ready" />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-pr-signal="ready_to_merge"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-pr-signal="approved"]')).toBeNull();

    act(() => {
      anchor.blur();
      root.unmount();
    });
  });

  it('orders active PRs before terminal PRs with newest-bound first within each group', () => {
    expect(isTerminalSessionPr({ state: 'merged' })).toBe(true);
    expect(isTerminalSessionPr({ state: 'closed' })).toBe(true);
    expect(isTerminalSessionPr({ state: 'open' })).toBe(false);
    expect(isTerminalSessionPr({})).toBe(false);

    const mixed: DaemonSessionPrInfo[] = [
      pr(101, 'open'),
      pr(102, 'merged'),
      { number: 999, url: 'javascript:alert(1)', state: 'open' },
      pr(103, 'open'),
      pr(104, 'closed'),
      pr(105),
      pr(106, 'merged'),
    ];
    const snapshot = [...mixed];
    expect(
      orderSessionPrsForDisplay(mixed).map((entry) => entry.number),
    ).toEqual([105, 103, 101, 106, 104, 102]);
    expect(mixed).toEqual(snapshot);

    const { active, terminal } = partitionSessionPrsForDisplay([
      pr(201, 'open'),
      pr(202, 'open'),
      pr(203, 'merged'),
    ]);
    expect(active.map((entry) => entry.number)).toEqual([202, 201]);
    expect(terminal.map((entry) => entry.number)).toEqual([203]);

    // Draft PRs have state "open" and stay in the active group ahead of merged PRs.
    const draftOpen: DaemonSessionPrInfo = {
      ...pr(301, 'open'),
      activity: {
        observedAt: '2026-12-11T10:00:00Z',
        isDraft: true,
        mergeStateStatus: 'draft',
      },
    };
    expect(
      orderSessionPrsForDisplay([draftOpen, pr(302, 'merged')]).map(
        (entry) => entry.number,
      ),
    ).toEqual([301, 302]);

    // When all bound PRs are terminal, fall back to the latest bound entry.
    expect(
      orderSessionPrsForDisplay([pr(401, 'merged'), pr(402, 'closed')]).map(
        (entry) => entry.number,
      ),
    ).toEqual([402, 401]);
    expect(
      orderSessionPrsForDisplay([{ number: 1, url: 'javascript:alert(1)' }]),
    ).toEqual([]);
  });

  it('promotes the remaining active PR and its signals when the latest bound PR is merged', () => {
    const activePr: DaemonSessionPrInfo = {
      ...pr(101, 'open'),
      activity: {
        observedAt: '2026-12-11T10:05:00Z',
        commentsObservedAt: '2026-12-11T10:05:00Z',
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        checks: 'failing',
        failingChecks: ['CI / unit'],
      },
    };
    const mergedTail = pr(102, 'merged');
    const badge = renderBadge(
      [activePr, mergedTail],
      false,
      undefined,
      's-mix',
    );
    const anchor = badge.querySelector<HTMLAnchorElement>(
      'a[data-web-shell-pr-badge]',
    )!;
    expect(anchor.getAttribute('href')).toBe('https://github.com/o/r/pull/101');
    expect(anchor.textContent).toContain('#101 +1');
    expect(
      anchor
        .querySelector('svg')
        ?.classList.contains(styles.sessionPrStateOpen),
    ).toBe(true);
    expect(anchor.querySelector('[data-pr-signal="ci"]')).not.toBeNull();
    expect(anchor.getAttribute('aria-label')).toContain(
      'Pull Request #101 (2 total)',
    );
    expect(anchor.getAttribute('aria-label')).toContain('Checks failing (1)');
    expect(anchor.getAttribute('aria-label')).not.toContain('Merged');
  });

  it('lists other PR summaries in the badge tooltip and collapses 3+ other terminal PRs', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:10:00Z'));
    const { container, root } = mountRoot();
    const renderPrs = (list: DaemonSessionPrInfo[]) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={list} sessionId="s-tooltip-other" />
          </I18nProvider>,
        );
      });
    };
    const openTooltip = () => {
      const anchor = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      )!;
      act(() => {
        anchor.focus();
      });
      return document.querySelector<HTMLElement>(
        '[data-web-shell-pr-badge-tooltip]',
      )!;
    };
    const closeTooltip = () => {
      const anchor = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      );
      act(() => {
        anchor?.blur();
      });
    };
    try {
      // Single PR: no "Other PRs" section.
      renderPrs([pr(100, 'open')]);
      const singleTip = openTooltip();
      expect(
        singleTip.querySelector('[data-web-shell-pr-badge-other-prs]'),
      ).toBeNull();
      closeTooltip();

      // Establish comment baseline on #102 before it receives a new comment.
      const pr102Base: DaemonSessionPrInfo = {
        ...pr(102, 'open'),
        activity: {
          observedAt: '2026-12-11T10:00:00Z',
          commentsObservedAt: '2026-12-11T10:00:00Z',
          headSha: '2'.repeat(40),
          checks: 'passing',
        },
      };
      renderPrs([pr102Base]);

      // 3 active + 2 terminal (boundary: 2 other terminal PRs stay individual).
      const pr101Failing: DaemonSessionPrInfo = {
        ...pr(101, 'open'),
        activity: {
          observedAt: '2026-12-11T10:05:00Z',
          commentsObservedAt: '2026-12-11T10:05:00Z',
          headSha: '1'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / lint'],
        },
      };
      const pr102Commented: DaemonSessionPrInfo = {
        ...pr102Base,
        activity: {
          ...pr102Base.activity!,
          observedAt: '2026-12-11T10:08:00Z',
          commentsObservedAt: '2026-12-11T10:08:00Z',
          latestComment: {
            id: 'IC_102_new',
            createdAt: '2026-12-11T10:07:00Z',
            author: 'reviewer',
          },
        },
      };
      const pr103Approved: DaemonSessionPrInfo = {
        ...pr(103, 'open'),
        activity: {
          observedAt: '2026-12-11T10:06:00Z',
          commentsObservedAt: '2026-12-11T10:06:00Z',
          headSha: '3'.repeat(40),
          checks: 'passing',
          reviewDecision: 'approved',
        },
      };
      renderPrs([
        pr101Failing,
        pr102Commented,
        pr103Approved,
        pr(104, 'merged'),
        pr(105, 'closed'),
      ]);
      const mixedTip = openTooltip();
      expect(
        mixedTip.querySelector('[data-web-shell-pr-badge-other-prs]'),
      ).not.toBeNull();
      const otherRows = Array.from(
        mixedTip.querySelectorAll<HTMLElement>(
          '[data-web-shell-pr-badge-other-pr]',
        ),
      );
      expect(
        otherRows.map((row) =>
          row.getAttribute('data-web-shell-pr-badge-other-pr'),
        ),
      ).toEqual(['102', '101', '105', '104']);
      expect(otherRows[0]?.textContent).toContain('#102');
      expect(otherRows[0]?.textContent).toContain('New comment by @reviewer');
      expect(
        otherRows[0]?.querySelector(`.${badgeStyles.attentionInfo}`),
      ).not.toBeNull();
      expect(otherRows[1]?.textContent).toContain('#101');
      expect(otherRows[1]?.textContent).toContain('Checks failing (1)');
      expect(
        otherRows[1]?.querySelector(`.${badgeStyles.attentionDanger}`),
      ).not.toBeNull();
      expect(otherRows[2]?.textContent).toContain('#105');
      expect(otherRows[2]?.textContent).toContain('Closed');
      expect(otherRows[3]?.textContent).toContain('#104');
      expect(otherRows[3]?.textContent).toContain('Merged');
      expect(
        mixedTip.querySelector(
          '[data-web-shell-pr-badge-other-terminal-summary]',
        ),
      ).toBeNull();
      closeTooltip();

      // 3 other terminal PRs collapse into a single summary line while other
      // active PRs remain individually listed.
      renderPrs([
        pr101Failing,
        pr103Approved,
        pr(104, 'merged'),
        pr(105, 'closed'),
        pr(106, 'merged'),
      ]);
      const collapsedTip = openTooltip();
      const collapsedRows = Array.from(
        collapsedTip.querySelectorAll<HTMLElement>(
          '[data-web-shell-pr-badge-other-pr]',
        ),
      );
      expect(
        collapsedRows.map((row) =>
          row.getAttribute('data-web-shell-pr-badge-other-pr'),
        ),
      ).toEqual(['101']);
      expect(
        collapsedTip.querySelector(
          '[data-web-shell-pr-badge-other-terminal-summary]',
        )?.textContent,
      ).toBe('Merged / closed PRs (3)');
      closeTooltip();

      // All-terminal session with 4 PRs: primary is latest terminal (#107),
      // remaining 3 terminal PRs collapse into the summary line.
      renderPrs([
        pr(104, 'merged'),
        pr(105, 'closed'),
        pr(106, 'merged'),
        pr(107, 'merged'),
      ]);
      const allTerminalTip = openTooltip();
      expect(
        allTerminalTip.querySelectorAll('[data-web-shell-pr-badge-other-pr]'),
      ).toHaveLength(0);
      expect(
        allTerminalTip.querySelector(
          '[data-web-shell-pr-badge-other-terminal-summary]',
        )?.textContent,
      ).toBe('Merged / closed PRs (3)');
      closeTooltip();
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });
});
