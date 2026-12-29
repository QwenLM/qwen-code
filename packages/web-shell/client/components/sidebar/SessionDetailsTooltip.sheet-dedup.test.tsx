// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { SessionDetailsContent } from './SessionDetailsTooltip';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
  true;

type PrActivity = NonNullable<DaemonSessionPrInfo['activity']>;

/**
 * The sheet promotes one primary attention item into an emphasis banner. These
 * cases pin that the promoted item is not repeated in the detail list below it,
 * while metadata lines survive and the desktop popover keeps every signal.
 */
describe('SessionDetailsContent sheet primary dedup', () => {
  it('deduplicates the primary PR attention item from PrAttentionDetailList in sheet variant', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderVariant = (
      variant: 'sheet' | 'popover',
      sessionId: string,
      activity: PrActivity,
    ) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId,
                workspaceCwd: '/tmp/project',
                prs: [
                  {
                    number: 19802,
                    url: 'https://github.com/o/r/pull/19802',
                    state: 'open',
                    activity,
                  },
                ],
              }}
              label="Dedup PR sheet"
              time="08:00"
              completedUnread={false}
              variant={variant}
            />
          </I18nProvider>,
        );
      });
    };

    try {
      // 1. Multiple signals + metaLines: primary goes into the banner only, the
      // secondary signal stays in the detail list together with metaLines.
      renderVariant('sheet', 'sess-dedup-multi', {
        observedAt: '2026-12-11T10:00:00Z',
        headSha: 'b'.repeat(40),
        mergeable: 'mergeable',
        checks: 'failing',
        failingChecks: ['CI / unit'],
        failingChecksTotal: 1,
        pendingChecks: ['CI / e2e'],
        pendingChecksTotal: 1,
      });
      const primary = container.querySelector(
        '[data-web-shell-session-pr-primary="ci"]',
      );
      expect(primary?.textContent).toContain('Checks failing (1)');
      const details = container.querySelector(
        '[data-web-shell-pr-attention-details]',
      );
      expect(details).not.toBeNull();
      expect(details!.querySelector('[data-pr-signal="ci"]')).toBeNull();
      expect(
        details!.querySelector('[data-pr-signal="ci_pending"]')?.textContent,
      ).toContain('Checks pending (1)');
      expect(details!.querySelector('[data-pr-meta]')?.textContent).toContain(
        'Remote head bbbbbbb',
      );
      // The promoted signal is already announced by the banner, so the link's
      // sr-only suffix must not repeat it — filtering only the visible items
      // would leave screen-reader users hearing it twice in adjacent elements.
      const srSuffix = container.querySelector(
        'a[href="https://github.com/o/r/pull/19802"] .sr-only',
      )?.textContent;
      expect(srSuffix).toContain('Checks pending (1)');
      expect(srSuffix).not.toContain('Checks failing (1)');

      // 2. Single signal + metaLines: banner only, zero signal rows below, but
      // the metadata lines are still rendered.
      renderVariant('sheet', 'sess-dedup-meta-only', {
        observedAt: '2026-12-11T10:00:00Z',
        headSha: 'c'.repeat(40),
        mergeable: 'mergeable',
        checks: 'passing',
        unresolvedReviewThreads: 3,
      });
      expect(
        container.querySelector(
          '[data-web-shell-session-pr-primary="unresolved_threads"]',
        )?.textContent,
      ).toContain('3 unresolved review threads');
      const metaOnlyDetails = container.querySelector(
        '[data-web-shell-pr-attention-details]',
      );
      expect(metaOnlyDetails).not.toBeNull();
      expect(
        metaOnlyDetails!.querySelectorAll('[data-pr-signal]'),
      ).toHaveLength(0);
      expect(
        metaOnlyDetails!.querySelector('[data-pr-meta]')?.textContent,
      ).toContain('Remote head ccccccc');

      // 3. Single signal without metaLines: the detail container is omitted.
      renderVariant('sheet', 'sess-dedup-no-meta', {
        observedAt: '',
        mergeable: 'mergeable',
        checks: 'passing',
        unresolvedReviewThreads: 2,
      });
      expect(
        container.querySelector(
          '[data-web-shell-session-pr-primary="unresolved_threads"]',
        ),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-web-shell-pr-attention-details]'),
      ).toBeNull();

      // 4. Desktop popover variant keeps every signal in the detail list and
      // renders no primary banner.
      renderVariant('popover', 'sess-dedup-popover', {
        observedAt: '2026-12-11T10:00:00Z',
        headSha: 'c'.repeat(40),
        mergeable: 'mergeable',
        checks: 'passing',
        unresolvedReviewThreads: 3,
      });
      expect(
        container.querySelector('[data-web-shell-session-pr-primary]'),
      ).toBeNull();
      expect(
        container.querySelector(
          '[data-web-shell-pr-attention-details] [data-pr-signal="unresolved_threads"]',
        )?.textContent,
      ).toContain('3 unresolved review threads');
      // Desktop has no banner, so its suffix keeps the signal — the dedup must
      // not leak into the popover variant.
      expect(
        container.querySelector(
          'a[href="https://github.com/o/r/pull/19802"] .sr-only',
        )?.textContent,
      ).toContain('3 unresolved review threads');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('drops the promoted approval from the sr-only suffix even when its aria label carries approvers', () => {
    // `approved` is the one kind whose two lists differ: the item label is the
    // bare title while the aria label appends the approvers. Filtering by string
    // equality alone would leave the promoted approval announced twice.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (variant: 'sheet' | 'popover', sessionId: string) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId,
                workspaceCwd: '/tmp/project',
                prs: [
                  {
                    number: 19802,
                    url: 'https://github.com/o/r/pull/19802',
                    state: 'open',
                    activity: {
                      observedAt: '2026-12-11T10:00:00Z',
                      headSha: 'c'.repeat(40),
                      mergeable: 'mergeable',
                      checks: 'passing',
                      reviewDecision: 'approved',
                      approvedBy: ['alice', 'bob'],
                    },
                  },
                ],
              }}
              label="Approved PR sheet"
              time="08:00"
              completedUnread={false}
              variant={variant}
            />
          </I18nProvider>,
        );
      });
    };
    const suffix = () =>
      container.querySelector(
        'a[href="https://github.com/o/r/pull/19802"] .sr-only',
      )?.textContent ?? '';
    try {
      render('sheet', 'sess-approved-sheet');
      const banner = container.querySelector(
        '[data-web-shell-session-pr-primary="approved"]',
      );
      expect(banner?.textContent).toContain('Approved');
      expect(suffix()).not.toContain('@alice');
      expect(suffix()).not.toContain('Approved');
      // `approved` is last in the promotion priority, so it is only primary
      // when it is the sole signal; survival of a non-promoted signal is
      // covered by the multi-signal case above.

      // Negative control: the desktop popover has no banner, so it keeps the
      // approver line in its suffix.
      render('popover', 'sess-approved-popover');
      expect(suffix()).toContain('@alice');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
