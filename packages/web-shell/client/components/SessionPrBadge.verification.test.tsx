// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider, getTranslator } from '../i18n';
import {
  describePrAttention,
  PrAttentionSignals,
  selectPrimaryPrAttentionItem,
  SessionPrBadge,
  type DescribedPrAttention,
} from './SessionPrBadge';
import { SessionDetailsContent } from './sidebar/SessionDetailsTooltip';
import { SessionPrHeaderStatus } from './SessionPrHeaderStatus';
import {
  derivePrAttention,
  resetPrAttentionAckForTests,
} from '../utils/prAttention';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
  true;

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

function pr(
  number: number,
  activity?: DaemonSessionPrInfo['activity'],
): DaemonSessionPrInfo {
  return {
    number,
    url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
    state: 'open',
    ...(activity ? { activity } : {}),
  };
}

const containers: HTMLDivElement[] = [];

function mountRoot() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  return { container, root: createRoot(container) };
}

beforeEach(() => {
  resetPrAttentionAckForTests();
});

afterEach(() => {
  for (const container of containers.splice(0)) {
    container.remove();
  }
  vi.useRealTimers();
});

describe('SessionPrBadge verification signals and comment excerpts', () => {
  it('ranks verification_failed after changes_requested and before unresolved_threads, ci_pending, and review_required', () => {
    const described: DescribedPrAttention = {
      ariaLabels: [],
      detailLines: [],
      metaLines: [],
      items: [],
    };
    for (const [higher, lower] of [
      ['changes_requested', 'verification_failed'],
      ['verification_failed', 'unresolved_threads'],
      ['verification_failed', 'behind'],
      ['verification_failed', 'merge_blocked'],
      ['verification_failed', 'ci_pending'],
      ['verification_failed', 'review_required'],
    ] as const) {
      expect(
        selectPrimaryPrAttentionItem({
          ...described,
          items: [
            { kind: lower, tone: 'muted', label: lower },
            { kind: higher, tone: 'danger', label: higher },
          ],
        })?.kind,
      ).toBe(higher);
    }
    // Passive read latest_comment and non-failing verification never claim the primary slot.
    expect(
      selectPrimaryPrAttentionItem({
        ...described,
        items: [
          { kind: 'verification', tone: 'success', label: 'Passed' },
          { kind: 'latest_comment', tone: 'muted', label: 'Latest comment' },
        ],
      }),
    ).toBeUndefined();
  });

  it('shows compact verification_failed icon only for current-head failures, not passed or stale-head verifications', () => {
    const { container, root } = mountRoot();
    const renderBadge = (entry: DaemonSessionPrInfo) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={[entry]} sessionId="s-verif-compact" />
          </I18nProvider>,
        );
      });
    };

    try {
      // Current-head failed -> renders compact danger icon.
      renderBadge(
        pr(20308, {
          observedAt: '2026-12-13T10:00:00Z',
          commentsObservedAt: '2026-12-13T10:00:00Z',
          headSha: HEAD_A,
          checks: 'pending',
          verification: {
            status: 'failed',
            reason: 'flaky',
            headSha: HEAD_A,
            assertionsPassed: 4,
            assertionsFailed: 1,
            assertionsTotal: 5,
            updatedAt: '2026-12-13T09:59:00Z',
          },
        }),
      );
      expect(
        container.querySelector(
          '[data-pr-signal="verification_failed"] svg.lucide-flask-conical-off',
        ),
      ).not.toBeNull();
      expect(
        container.querySelector('a')?.getAttribute('aria-label'),
      ).toContain('Sandboxed verification failed');

      // Current-head passed -> no compact verification icon (keeps sidebar uncluttered).
      renderBadge(
        pr(20308, {
          observedAt: '2026-12-13T10:05:00Z',
          commentsObservedAt: '2026-12-13T10:05:00Z',
          headSha: HEAD_A,
          checks: 'passing',
          verification: {
            status: 'passed',
            reason: 'merge_ready',
            headSha: HEAD_A,
            assertionsPassed: 10,
            assertionsFailed: 0,
            assertionsTotal: 10,
            updatedAt: '2026-12-13T10:04:00Z',
          },
        }),
      );
      expect(
        container.querySelector('[data-pr-signal="verification_failed"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-pr-signal="verification"]'),
      ).toBeNull();

      // Stale-head failed -> demoted, no compact danger icon.
      renderBadge(
        pr(20308, {
          observedAt: '2026-12-13T10:10:00Z',
          commentsObservedAt: '2026-12-13T10:10:00Z',
          headSha: HEAD_B,
          checks: 'passing',
          verification: {
            status: 'failed',
            reason: 'blocked',
            headSha: HEAD_A,
            updatedAt: '2026-12-13T09:59:00Z',
          },
        }),
      );
      expect(
        container.querySelector('[data-pr-signal="verification_failed"]'),
      ).toBeNull();
      expect(
        container.querySelector('a')?.getAttribute('aria-label'),
      ).not.toContain('Sandboxed verification failed');
    } finally {
      act(() => root.unmount());
    }
  });

  it('retains a muted latest comment row with excerpt after acknowledging the unread badge', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T10:10:00Z'));
    const { container, root } = mountRoot();
    const base = pr(20309, {
      observedAt: '2026-12-13T10:00:00Z',
      commentsObservedAt: '2026-12-13T10:00:00Z',
      headSha: HEAD_A,
      checks: 'passing',
    });
    const commented = pr(20309, {
      observedAt: '2026-12-13T10:05:00Z',
      commentsObservedAt: '2026-12-13T10:05:00Z',
      headSha: HEAD_A,
      checks: 'passing',
      latestComment: {
        id: 'IC_new_1',
        createdAt: '2026-12-13T10:05:00Z',
        author: 'octocat',
        excerpt: 'Please verify mobile ActionSheet wrapping on 390px screens.',
      },
    });

    const renderBoth = (entry: DaemonSessionPrInfo) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={[entry]} sessionId="s-comment-keep" />
            <SessionDetailsContent
              session={{
                sessionId: 's-comment-keep',
                workspaceCwd: '/tmp/project',
                prs: [entry],
              }}
              label="PR with comment"
              time="10:10"
              completedUnread={false}
              variant="popover"
            />
          </I18nProvider>,
        );
      });
    };

    try {
      renderBoth(base);
      renderBoth(commented);

      // Unread: sidebar badge lights blue comment icon + details shows info comment row with excerpt.
      expect(
        container.querySelector(
          'a[data-web-shell-pr-badge] [data-pr-signal="comment"]',
        ),
      ).not.toBeNull();
      const unreadRow = container.querySelector(
        '[data-web-shell-pr-attention-details] [data-pr-signal="comment"]',
      );
      expect(unreadRow?.getAttribute('data-pr-tone')).toBe('info');
      expect(unreadRow?.textContent).toContain('New comment by @octocat');
      expect(unreadRow?.textContent).toContain(
        'Please verify mobile ActionSheet wrapping on 390px screens.',
      );

      // Click badge to acknowledge -> unread badge dot disappears, but muted latest_comment row + excerpt remains.
      const anchor = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      )!;
      act(() => {
        anchor.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(
        container.querySelector(
          'a[data-web-shell-pr-badge] [data-pr-signal="comment"]',
        ),
      ).toBeNull();
      const readRow = container.querySelector(
        '[data-web-shell-pr-attention-details] [data-pr-signal="latest_comment"]',
      );
      expect(readRow?.getAttribute('data-pr-tone')).toBe('muted');
      expect(readRow?.textContent).toContain('Latest comment by @octocat');
      expect(readRow?.textContent).toContain(
        'Please verify mobile ActionSheet wrapping on 390px screens.',
      );
    } finally {
      act(() => root.unmount());
    }
  });

  it('surfaces verification_failed as primary conclusion in mobile sheet and header ahead of pending CI, and demotes stale heads to muted', () => {
    const { container, root } = mountRoot();
    const failingPr = pr(20310, {
      observedAt: '2026-12-13T10:05:00Z',
      commentsObservedAt: '2026-12-13T10:05:00Z',
      headSha: HEAD_A,
      checks: 'pending',
      pendingChecks: ['CI / unit'],
      pendingChecksTotal: 1,
      verification: {
        status: 'failed',
        reason: 'flaky',
        headSha: HEAD_A,
        assertionsPassed: 4,
        assertionsFailed: 1,
        assertionsTotal: 5,
        updatedAt: '2026-12-13T10:04:00Z',
      },
      latestComment: {
        id: 'IC_bot',
        createdAt: '2026-12-13T10:04:00Z',
        author: 'qwen-code-review-bot',
        excerpt:
          'Sandboxed verification: ❌ not passed — non-deterministic tests',
      },
    });

    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrHeaderStatus
              session={{
                sessionId: 's-mobile-verif',
                workspaceCwd: '/tmp/project',
                prs: [failingPr],
              }}
              compact
              onOpen={() => {}}
            />
            <SessionDetailsContent
              session={{
                sessionId: 's-mobile-verif',
                workspaceCwd: '/tmp/project',
                prs: [failingPr],
              }}
              label="Mobile sheet PR"
              time="10:05"
              completedUnread={false}
              variant="sheet"
            />
          </I18nProvider>,
        );
      });

      // Mobile compact header shows danger dot (not muted pulsing pending CI dot).
      const dot = container.querySelector('[data-pr-attention-dot]');
      expect(dot?.getAttribute('data-pr-attention-tone')).toBe('danger');
      expect(dot?.hasAttribute('data-pr-attention-pulse')).toBe(false);

      // Mobile ActionSheet promotes verification_failed into primary banner and deduplicates it from detail list.
      const primaryBanner = container.querySelector(
        '[data-web-shell-session-pr-primary="verification_failed"]',
      );
      expect(primaryBanner?.textContent).toContain(
        'Sandboxed verification failed',
      );
      expect(primaryBanner?.textContent).toContain('Flaky tests');
      expect(primaryBanner?.textContent).toContain(
        '4 passed · 1 failed · 5 total',
      );
      const details = container.querySelector(
        '[data-web-shell-pr-attention-details]',
      );
      expect(
        details?.querySelector('[data-pr-signal="verification_failed"]'),
      ).toBeNull();
      expect(
        details?.querySelector('[data-pr-signal="ci_pending"]')?.textContent,
      ).toContain('Checks pending (1)');
      // Baselined latest comment still shows in muted style with excerpt!
      expect(
        details?.querySelector('[data-pr-signal="latest_comment"]')
          ?.textContent,
      ).toContain('Sandboxed verification: ❌ not passed');

      // Stale-head verification degrades to muted with previous commit short SHA in zh-CN too.
      const staleAttention = derivePrAttention(
        's-stale',
        pr(20311, {
          observedAt: '2026-12-13T10:10:00Z',
          commentsObservedAt: '2026-12-13T10:10:00Z',
          headSha: HEAD_B,
          checks: 'passing',
          verification: {
            status: 'failed',
            reason: 'findings',
            headSha: HEAD_A,
            assertionsPassed: 3,
            assertionsFailed: 2,
            assertionsTotal: 5,
            updatedAt: '2026-12-13T10:00:00Z',
          },
        }),
      );
      const describedZh = describePrAttention(
        staleAttention,
        getTranslator('zh-CN'),
      );
      const staleItem = describedZh.items.find(
        (item) => item.kind === 'verification',
      );
      expect(staleItem?.tone).toBe('muted');
      expect(staleItem?.label).toBe('沙箱验证未通过 · 旧提交 aaaaaaa');
      expect(staleItem?.detail).toBe('有发现项 · 3 通过 · 2 失败 · 共 5 项');

      // Unattributed running verification stays info without a fake stale SHA.
      const runningAttention = derivePrAttention(
        's-run',
        pr(20312, {
          observedAt: '2026-12-13T10:10:00Z',
          commentsObservedAt: '2026-12-13T10:10:00Z',
          headSha: HEAD_B,
          verification: {
            status: 'running',
            updatedAt: '2026-12-13T10:10:00Z',
          },
        }),
      );
      const runningItem = describePrAttention(
        runningAttention,
        getTranslator('en'),
      ).items.find((item) => item.kind === 'verification');
      expect(runningItem?.tone).toBe('info');
      expect(runningItem?.label).toBe('Sandboxed verification running');

      // When PR headSha is unknown, a verification carrying headSha stays muted
      // with its short SHA without falsely claiming "Previous commit".
      const unknownPrHeadAttention = derivePrAttention(
        's-unknown-head',
        pr(20315, {
          observedAt: '2026-12-13T10:10:00Z',
          commentsObservedAt: '2026-12-13T10:10:00Z',
          verification: {
            status: 'failed',
            reason: 'findings',
            headSha: HEAD_A,
            updatedAt: '2026-12-13T10:00:00Z',
          },
        }),
      );
      const unknownHeadItem = describePrAttention(
        unknownPrHeadAttention,
        getTranslator('en'),
      ).items.find((item) => item.kind === 'verification');
      expect(unknownHeadItem?.tone).toBe('muted');
      expect(unknownHeadItem?.label).toBe(
        'Sandboxed verification failed · aaaaaaa',
      );
      expect(unknownHeadItem?.label).not.toContain('Previous commit');
    } finally {
      act(() => root.unmount());
    }
  });

  it('renders PrAttentionSignals with verification_failed and nothing for non-failing verification', () => {
    const { container, root } = mountRoot();
    try {
      const failing = derivePrAttention(
        's-sig',
        pr(20313, {
          observedAt: '2026-12-13T10:00:00Z',
          commentsObservedAt: '2026-12-13T10:00:00Z',
          headSha: HEAD_A,
          verification: {
            status: 'failed',
            reason: 'build_failed',
            headSha: HEAD_A,
            updatedAt: '2026-12-13T10:00:00Z',
          },
        }),
      );
      act(() => {
        root.render(<PrAttentionSignals attention={failing} />);
      });
      expect(
        container.querySelector('[data-pr-signal="verification_failed"]'),
      ).not.toBeNull();

      // The non-failing arm must actually render a passing verification and
      // show no compact failure icon.
      const passing = derivePrAttention(
        's-sig',
        pr(20313, {
          observedAt: '2026-12-13T10:00:00Z',
          commentsObservedAt: '2026-12-13T10:00:00Z',
          headSha: HEAD_A,
          checks: 'passing',
          verification: {
            status: 'passed',
            reason: 'merge_ready',
            headSha: HEAD_A,
            updatedAt: '2026-12-13T10:00:00Z',
          },
        }),
      );
      act(() => {
        root.render(<PrAttentionSignals attention={passing} />);
      });
      expect(
        container.querySelector('[data-pr-signal="verification_failed"]'),
      ).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('omits passive latest_comment and stale muted verification labels from compact SessionPrHeaderStatus aria-label (R1-10)', () => {
    const { container, root } = mountRoot();
    const passivePr = pr(20314, {
      observedAt: '2026-12-13T10:10:00Z',
      commentsObservedAt: '2026-12-13T10:10:00Z',
      headSha: HEAD_B,
      checks: 'passing',
      verification: {
        status: 'failed',
        reason: 'findings',
        headSha: HEAD_A,
        updatedAt: '2026-12-13T10:00:00Z',
      },
      latestComment: {
        id: 'IC_baselined',
        createdAt: '2026-12-13T10:00:00Z',
        author: 'octocat',
        excerpt: 'Baselined comment excerpt',
      },
    });
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrHeaderStatus
              session={{
                sessionId: 's-passive-header',
                workspaceCwd: '/tmp/project',
                prs: [passivePr],
              }}
              compact
              onOpen={() => {}}
            />
          </I18nProvider>,
        );
      });
      const trigger = container.querySelector(
        '[data-web-shell-session-pr-summary]',
      );
      expect(trigger).not.toBeNull();
      const ariaLabel = trigger?.getAttribute('aria-label') ?? '';
      expect(ariaLabel).not.toContain('Latest comment');
      expect(ariaLabel).not.toContain('Previous commit');
      expect(ariaLabel).not.toContain('Sandboxed verification failed');
    } finally {
      act(() => root.unmount());
    }
  });

  it('falls back to the state label for other PRs whose only attention is passive (R3 deferred)', () => {
    const { container, root } = mountRoot();
    const primary = pr(20320, {
      observedAt: '2026-12-13T10:00:00Z',
      commentsObservedAt: '2026-12-13T10:00:00Z',
      headSha: HEAD_A,
      checks: 'passing',
      verification: {
        status: 'failed',
        reason: 'build_failed',
        headSha: HEAD_A,
        updatedAt: '2026-12-13T10:00:00Z',
      },
    });
    const quiet = pr(20321, {
      observedAt: '2026-12-13T10:00:00Z',
      commentsObservedAt: '2026-12-13T10:00:00Z',
      headSha: HEAD_B,
      checks: 'passing',
    });
    const passiveComment = pr(20322, {
      observedAt: '2026-12-13T10:00:00Z',
      commentsObservedAt: '2026-12-13T10:00:00Z',
      headSha: HEAD_B,
      checks: 'passing',
      latestComment: {
        id: 'IC_baselined_other',
        createdAt: '2026-12-13T09:00:00Z',
        author: 'octocat',
        excerpt: 'Already baselined other-PR comment',
      },
    });
    const mergedOther: DaemonSessionPrInfo = { ...pr(20323), state: 'merged' };
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge
              prs={[quiet, passiveComment, primary, mergedOther]}
              sessionId="s-other-fallback"
            />
          </I18nProvider>,
        );
      });
      const anchor = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      );
      expect(anchor).not.toBeNull();
      act(() => {
        anchor!.focus();
      });
      const tip = document.querySelector(
        '[data-web-shell-pr-badge-tooltip-content]',
      );
      expect(tip).not.toBeNull();
      const rows = Array.from(
        tip!.querySelectorAll<HTMLElement>(
          '[data-web-shell-pr-badge-other-pr]',
        ),
      );
      const byNumber = new Map(
        rows.map((row) => [
          row.getAttribute('data-web-shell-pr-badge-other-pr'),
          row,
        ]),
      );
      const quietRow = byNumber.get('20321');
      const passiveRow = byNumber.get('20322');
      const mergedRow = byNumber.get('20323');
      expect(quietRow).toBeDefined();
      expect(passiveRow).toBeDefined();
      expect(mergedRow).toBeDefined();
      // Open PRs with no primary attention item show no status label at all…
      expect(quietRow!.textContent).toBe('#20321');
      // …and a passive baselined comment must not leak into the other row.
      expect(passiveRow!.textContent).toBe('#20322');
      expect(passiveRow!.textContent).not.toContain('Latest comment');
      expect(passiveRow!.textContent).not.toContain('New comment');
      expect(quietRow!.textContent).not.toContain('Sandboxed verification');
      // Terminal other PRs fall back to their state label.
      expect(mergedRow!.textContent).toContain('Merged');
    } finally {
      act(() => root.unmount());
    }
  });
});
