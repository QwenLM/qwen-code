// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The badge tooltip's "Other PRs" summary and the terminal-state predicate it
 * partitions with.
 *
 * Split out of `SessionPrBadge.test.tsx` so that file stays under the
 * diff-scoped test-size ceiling. Covers three contracts the summary rows must
 * keep: derivation happens only while the portal is mounted, each row draws its
 * own lifecycle glyph, and the partition predicate stays the exact complement
 * of the autofix launch gate.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { resetPrAttentionAckForTests } from '../utils/prAttention';
import {
  SessionPrBadge,
  isTerminalSessionPr,
  openableSessionPrs,
  orderSessionPrsForDisplay,
} from './SessionPrBadge';
import styles from './SessionPrStateIcon.module.css';

vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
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

describe('SessionPrBadge other-PR summary', () => {
  it('dedupes canonical variants of one binding and keeps the newest copy', () => {
    const stale = pr(601, 'open');
    const newest = { ...pr(601, 'merged'), url: stale.url + '/' };
    const kept = openableSessionPrs([stale, newest]);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.state).toBe('merged');
    // Canonical identity is only for comparison: refresh overrides and row
    // identity still use the entry's original catalog URL.
    expect(kept[0]?.url).toBe(newest.url);
  });

  it('collapses a repeated binding the URL parser rejects, as core does', () => {
    // An out-of-range port passes the scheme check but throws in `new URL()`,
    // so both copies take the fallback branch of the canonical key. Core folds
    // such a pair into one binding, and so must every surface that counts.
    const rejected = {
      ...pr(601, 'open'),
      url: 'https://github.com:99999/o/r/pull/601',
    };
    const newest = {
      ...rejected,
      state: 'merged' as const,
      url: rejected.url + '/',
    };
    expect(
      openableSessionPrs([rejected, newest]).map((entry) => entry.url),
    ).toEqual([newest.url]);
  });

  it('collapses query-only variants of a binding the URL parser rejects', () => {
    // The fallback key follows the parse branch's rule: a query or a
    // fragment never changes which PR a URL names, with or without a parser.
    const rejected = {
      ...pr(601, 'open'),
      url: 'https://github.com:99999/o/r/pull/601?cachebust=1',
    };
    const newest = {
      ...rejected,
      state: 'merged' as const,
      url: 'https://github.com:99999/o/r/pull/601',
    };
    expect(
      openableSessionPrs([rejected, newest]).map((entry) => entry.url),
    ).toEqual([newest.url]);
  });

  it('collapses a padded copy of a binding the URL parser rejects', () => {
    // A trailing space passes the daemon's URL validator (it is not a
    // control character), and the parser ignores surrounding whitespace, so
    // the fallback key has to as well.
    const rejected = {
      ...pr(601, 'open'),
      url: 'https://github.com:99999/o/r/pull/601',
    };
    const newest = {
      ...rejected,
      state: 'merged' as const,
      url: `${rejected.url}  `,
    };
    expect(
      openableSessionPrs([rejected, newest]).map((entry) => entry.url),
    ).toEqual([newest.url]);
  });

  it('drops a binding whose url is missing instead of throwing', () => {
    // The daemon's reader refuses such a sidecar; this guards the helper's
    // own contract, which the openability gate upholds before any key is built.
    const missing = { number: 601 } as unknown as DaemonSessionPrInfo;
    expect(
      openableSessionPrs([missing, pr(602, 'open')]).map((e) => e.number),
    ).toEqual([602]);
  });

  it('parses each binding URL once per binding list, not once per render', () => {
    // Deduplication canonicalizes every binding URL. Hover, focus and
    // attention acknowledgements re-render far more often than the catalog
    // changes, so that work has to be keyed to the binding list.
    const entries = [pr(601, 'open'), pr(602, 'open'), pr(603, 'open')];
    const primaryNumber = orderSessionPrsForDisplay(entries)[0]!.number;
    const nonPrimary = entries.filter(
      (entry) => entry.number !== primaryNumber,
    );
    const RealURL = globalThis.URL;
    const constructed: string[] = [];
    class CountingURL extends RealURL {
      constructor(url: string | URL, base?: string | URL) {
        super(url, base);
        constructed.push(String(url));
      }
    }
    vi.stubGlobal('URL', CountingURL);
    try {
      const { root } = mountRoot();
      const renderAt = (tabIndex: number) => {
        act(() => {
          root.render(
            <I18nProvider language="en">
              <SessionPrBadge
                prs={entries}
                sessionId="s-dedupe-once"
                tabIndex={tabIndex}
              />
            </I18nProvider>,
          );
        });
      };
      renderAt(0);
      // The primary PR's own key is derived on every render, so only the
      // non-primary bindings can show whether the dedupe ran again.
      expect(
        constructed.filter((url) => url === nonPrimary[0]!.url),
      ).toHaveLength(1);
      constructed.length = 0;
      renderAt(1);
      for (const entry of nonPrimary) {
        expect(constructed).not.toContain(entry.url);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('pins terminal classification for every state in the SDK union', () => {
    const expected = {
      open: false,
      merged: true,
      closed: true,
    } satisfies Record<NonNullable<DaemonSessionPrInfo['state']>, boolean>;
    for (const [state, terminal] of Object.entries(expected)) {
      expect(
        isTerminalSessionPr({ state: state as DaemonSessionPrInfo['state'] }),
      ).toBe(terminal);
    }
    expect(isTerminalSessionPr({})).toBe(false);
    expect(isTerminalSessionPr({ ...pr(601, 'open'), state: undefined })).toBe(
      false,
    );
  });

  it('derives other-PR attention only while the tooltip portal is mounted', async () => {
    const prAttention = await import('../utils/prAttention');
    const deriveSpy = vi.spyOn(prAttention, 'derivePrAttention');
    const { container, root } = mountRoot();
    const entries = [pr(201, 'open'), pr(202, 'open'), pr(203, 'merged')];
    const renderBadgeTwice = () => {
      for (let i = 0; i < 2; i += 1) {
        act(() => {
          root.render(
            <I18nProvider language="en">
              <SessionPrBadge prs={entries} sessionId="s-lazy-other" />
            </I18nProvider>,
          );
        });
      }
    };
    try {
      // Positive control: the spy must observe the primary PR's derivation,
      // otherwise a zero count below would prove nothing.
      deriveSpy.mockClear();
      renderBadgeTwice();
      expect(deriveSpy.mock.calls.length).toBeGreaterThan(0);
      expect(
        document.querySelector('[data-web-shell-pr-badge-other-prs]'),
      ).toBeNull();
      const primaryNumber = orderSessionPrsForDisplay(entries)[0]!.number;
      expect(primaryNumber).toBe(202);
      const closedOtherCalls = deriveSpy.mock.calls.filter(
        ([, entry]) => entry.number !== primaryNumber,
      ).length;
      expect(closedOtherCalls).toBe(0);

      const anchor = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      )!;
      act(() => {
        anchor.focus();
      });
      const tip = document.querySelector<HTMLElement>(
        '[data-web-shell-pr-badge-tooltip]',
      );
      expect(tip).not.toBeNull();
      expect(
        tip!.querySelectorAll('[data-web-shell-pr-badge-other-pr]'),
      ).toHaveLength(2);
    } finally {
      deriveSpy.mockRestore();
    }
  });

  it('refreshes an open tooltip when a background catalog update changes a non-primary PR', () => {
    const { container, root } = mountRoot();
    const quiet: DaemonSessionPrInfo = {
      ...pr(301, 'open'),
      activity: {
        observedAt: '2026-12-11T10:00:00Z',
        commentsObservedAt: '2026-12-11T10:00:00Z',
        headSha: '1'.repeat(40),
        checks: 'passing',
      },
    };
    const primary: DaemonSessionPrInfo = {
      ...pr(302, 'open'),
      activity: {
        observedAt: '2026-12-11T10:00:00Z',
        commentsObservedAt: '2026-12-11T10:00:00Z',
        headSha: '2'.repeat(40),
        checks: 'passing',
      },
    };
    const renderCatalog = (nonPrimary: DaemonSessionPrInfo) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge
              prs={[nonPrimary, primary]}
              sessionId="s-open-tooltip-refresh"
            />
          </I18nProvider>,
        );
      });
    };
    const openRow = () =>
      document
        .querySelector('[data-web-shell-pr-badge-tooltip]')
        ?.querySelector('[data-web-shell-pr-badge-other-pr="301"]');

    renderCatalog(quiet);
    act(() => {
      container
        .querySelector<HTMLAnchorElement>('a[data-web-shell-pr-badge]')!
        .focus();
    });
    expect(openRow()?.textContent).not.toContain('Checks failing');

    // The catalog, not an acknowledgement, produces the attention. Lazy body
    // mounting must still pick it up while the tooltip stays open.
    renderCatalog({
      ...quiet,
      activity: {
        ...quiet.activity!,
        observedAt: '2026-12-11T10:05:00Z',
        checks: 'failing',
        failingChecks: ['CI / unit'],
      },
    });
    expect(openRow()?.textContent).toContain('Checks failing (1)');
  });

  it('draws each other-PR row its own lifecycle glyph, including a draft row', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:10:00Z'));
    const { container, root } = mountRoot();
    const renderPrs = (list: DaemonSessionPrInfo[]) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={list} sessionId="s-other-glyph" />
          </I18nProvider>,
        );
      });
    };
    const openTooltip = () => {
      act(() => {
        container
          .querySelector<HTMLAnchorElement>('a[data-web-shell-pr-badge]')!
          .focus();
      });
      return document.querySelector<HTMLElement>(
        '[data-web-shell-pr-badge-tooltip]',
      )!;
    };
    const closeTooltip = () => {
      act(() => {
        container
          .querySelector<HTMLAnchorElement>('a[data-web-shell-pr-badge]')
          ?.blur();
      });
    };
    const rowIcon = (tip: HTMLElement, number: number) =>
      tip
        .querySelector(`[data-web-shell-pr-badge-other-pr="${number}"]`)
        ?.querySelector('svg') ?? null;
    try {
      const failing: DaemonSessionPrInfo = {
        ...pr(101, 'open'),
        activity: {
          observedAt: '2026-12-11T10:05:00Z',
          commentsObservedAt: '2026-12-11T10:05:00Z',
          headSha: '1'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / lint'],
        },
      };
      const approved: DaemonSessionPrInfo = {
        ...pr(103, 'open'),
        activity: {
          observedAt: '2026-12-11T10:06:00Z',
          commentsObservedAt: '2026-12-11T10:06:00Z',
          headSha: '3'.repeat(40),
          checks: 'passing',
          reviewDecision: 'approved',
        },
      };
      // Primary is the newest active (#103); the rest land in the summary rows.
      renderPrs([failing, pr(104, 'merged'), pr(105, 'closed'), approved]);
      const tip = openTooltip();
      // The row label comes from the signal/state text, so the glyph needs its
      // own assertion: drawing the primary PR's state on every row would leave
      // the text, attribute map and tone classes untouched.
      expect(
        rowIcon(tip, 101)?.classList.contains('lucide-git-pull-request'),
      ).toBe(true);
      expect(
        rowIcon(tip, 101)?.classList.contains(styles.sessionPrStateOpen),
      ).toBe(true);
      expect(rowIcon(tip, 104)?.classList.contains('lucide-git-merge')).toBe(
        true,
      );
      expect(
        rowIcon(tip, 104)?.classList.contains(styles.sessionPrStateMerged),
      ).toBe(true);
      expect(
        rowIcon(tip, 105)?.classList.contains('lucide-git-pull-request-closed'),
      ).toBe(true);
      expect(
        rowIcon(tip, 105)?.classList.contains(styles.sessionPrStateClosed),
      ).toBe(true);
      closeTooltip();

      const draft: DaemonSessionPrInfo = {
        ...pr(108, 'open'),
        activity: {
          observedAt: '2026-12-11T10:06:00Z',
          commentsObservedAt: '2026-12-11T10:06:00Z',
          headSha: '8'.repeat(40),
          isDraft: true,
          mergeStateStatus: 'draft',
        },
      };
      // Bound before #103 so the draft is a summary row, not the primary badge.
      renderPrs([draft, approved]);
      const draftTip = openTooltip();
      expect(
        draftTip.querySelector('[data-web-shell-pr-badge-other-pr="108"]')
          ?.textContent,
      ).toContain('Draft');
      expect(
        rowIcon(draftTip, 108)?.classList.contains(
          'lucide-git-pull-request-draft',
        ),
      ).toBe(true);
      expect(
        rowIcon(draftTip, 108)?.classList.contains(styles.sessionPrStateDraft),
      ).toBe(true);
      closeTooltip();
    } finally {
      vi.useRealTimers();
    }
  });
});
