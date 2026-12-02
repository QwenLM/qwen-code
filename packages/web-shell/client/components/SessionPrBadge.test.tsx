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
import { I18nProvider } from '../i18n';
import { indexAutofixPrWatches } from '../utils/autofixPrWatches';
import { resetPrAttentionAckForTests } from '../utils/prAttention';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from './autofixPr/AutofixPrContext';
import { SessionPrBadge, openableSessionPrs } from './SessionPrBadge';
import badgeStyles from './SessionPrBadge.module.css';
import styles from './SessionPrStateIcon.module.css';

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
): HTMLElement {
  const { container, root } = mountRoot();
  act(() => {
    root.render(
      <I18nProvider language="en">
        {autofixCtx ? (
          <AutofixPrContext.Provider value={autofixCtx}>
            <SessionPrBadge prs={prs} compact={compact} sessionId={sessionId} />
          </AutofixPrContext.Provider>
        ) : (
          <SessionPrBadge prs={prs} compact={compact} sessionId={sessionId} />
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

  it('renders nothing when no binding is openable', () => {
    expect(
      renderBadge([{ number: 1, url: 'javascript:alert(1)' }]).querySelector(
        'a',
      ),
    ).toBeNull();
  });

  it('shows a visible watch indicator dot and status suffix when an open PR is watched, fixing, or needs human input', () => {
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
    expect(watchingDot?.className).toContain(badgeStyles.watchDotWatching);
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
    expect(fixingDot?.className).toContain(badgeStyles.watchDotFixing);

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
    expect(needsHumanDot?.className).toContain(badgeStyles.watchDotAttention);
    expect(
      needsHumanBadge.querySelector('a')?.getAttribute('aria-label'),
    ).toContain('Needs you (1)');

    const mergedBadge = renderBadge(
      [pr(9500, 'merged')],
      false,
      makeAutofixCtx([makeWatch()]),
    );
    expect(
      mergedBadge.querySelector('[data-autofix-pr-badge-state]'),
    ).toBeNull();

    // Deferred #2: when latest is merged and an older bound PR is open & watched,
    // never announce the merged PR as "Merged · Watching".
    const mixedBadge = renderBadge(
      [pr(9500, 'open'), pr(9501, 'merged')],
      false,
      makeAutofixCtx([makeWatch({ pr: 9500 })]),
    );
    expect(
      mixedBadge.querySelector('[data-autofix-pr-badge-state]'),
    ).toBeNull();
    expect(
      mixedBadge.querySelector('a')?.getAttribute('aria-label'),
    ).not.toContain('Watching');
  });

  it('shows conflict, CI failure, review decision, new comment, and remote update signals and acknowledges on click', () => {
    const { container, root } = mountRoot();
    const renderWith = (entry: DaemonSessionPrInfo) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={[entry]} sessionId="session-1" />
          </I18nProvider>,
        );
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
      expect(container.querySelector('a')?.getAttribute('title')).toContain(
        'Review required',
      );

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
      expect(anchor.getAttribute('aria-label')).toContain('Merge conflict');
      expect(anchor.getAttribute('aria-label')).toContain('CI failing (2)');
      expect(anchor.getAttribute('aria-label')).toContain('Changes requested');
      expect(anchor.getAttribute('aria-label')).toContain(
        'New comment by @octocat · 5 min ago',
      );
      expect(anchor.getAttribute('aria-label')).toContain(
        'Remote head bbbbbbb',
      );
      expect(anchor.getAttribute('title')).toContain('CI / unit, CI / lint');
      expect(anchor.getAttribute('title')).toContain(
        'New comment by @octocat · 5 min ago',
      );
      expect(anchor.getAttribute('title')).toContain('Synced 2 min ago');
      expect(anchor.getAttribute('title')).not.toContain(
        '2026-12-01T10:05:00Z',
      );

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
        container.querySelector('[data-pr-signal="approved"]'),
      ).not.toBeNull();
      expect(container.querySelector('[data-pr-signal="conflict"]')).toBeNull();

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
      expect(container.querySelector('a')?.getAttribute('title')).toContain(
        '+3 more',
      );
      expect(container.querySelector('a')?.getAttribute('title')).toContain(
        'Comments unavailable',
      );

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
      expect(container.querySelector('a')?.getAttribute('title')).toContain(
        'Comments synced',
      );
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
});

describe('openableSessionPrs', () => {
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
});
