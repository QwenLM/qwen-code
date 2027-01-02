// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { getByRole } from '@testing-library/dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { getTranslator, I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  acknowledgePrAttention,
  ensurePrAttentionBaseline,
  resetPrAttentionAckForTests,
} from '../../utils/prAttention';
import prStateStyles from '../SessionPrStateIcon.module.css';
import type { SessionCard } from './overview-model';
import { OverviewSideStackBar } from './OverviewSideStackBar';
import { OverviewStackBadge } from './OverviewStackBadge';
import { OverviewStackGroup } from './OverviewStackGroup';

function makeCard(
  sessionId: string,
  chain: string[],
  prs?: DaemonSessionPrInfo[],
): SessionCard {
  const index = chain.indexOf(sessionId);
  return {
    sessionId,
    label: sessionId,
    workspaceCwd: '/work/project',
    status: 'idle',
    isCurrent: false,
    isLive: false,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...(prs ? { prs } : {}),
    stack: {
      stackChain: chain,
      stackSize: chain.length,
      stackMembers: [],
      stackPosition: index + 1,
      upstreamSessionIds: index > 0 ? [chain[index - 1]!] : [],
      downstreamSessionIds: index < chain.length - 1 ? [chain[index + 1]!] : [],
    },
  };
}

describe('OverviewStackBadge & OverviewSideStackBar PR status', () => {
  let host: HTMLDivElement;
  let portalRoot: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.append(host, portalRoot);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    resetPrAttentionAckForTests();
    host.remove();
    portalRoot.remove();
    vi.unstubAllGlobals();
  });

  it('shows PR lifecycle icons and single highest-priority status in the non-grouped stack chain popover', async () => {
    const chain = [
      's-merged',
      's-conflict',
      's-draft',
      's-unknown',
      's-missing',
    ];
    const mergedCard = makeCard('s-merged', chain, [
      {
        number: 201,
        url: 'https://github.com/o/r/pull/201',
        state: 'merged',
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          checks: 'failing',
          failingChecksTotal: 3,
        },
      },
      // Review binding must be ignored for both label and status.
      {
        number: 999,
        url: 'https://github.com/o/r/pull/999',
        role: 'review',
        state: 'closed',
      },
    ]);
    const conflictCard = makeCard('s-conflict', chain, [
      {
        number: 202,
        url: 'https://github.com/o/r/pull/202',
        state: 'open',
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          mergeable: 'conflicting',
          reviewDecision: 'approved',
        },
      },
    ]);
    const draftCard = makeCard('s-draft', chain, [
      {
        number: 203,
        url: 'https://github.com/o/r/pull/203',
        state: 'open',
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          isDraft: true,
        },
      },
    ]);
    const unknownCard = makeCard('s-unknown', chain, [
      {
        number: 204,
        url: 'https://github.com/o/r/pull/204',
      },
    ]);

    const cardsById = new Map<string, SessionCard>([
      [mergedCard.sessionId, mergedCard],
      [conflictCard.sessionId, conflictCard],
      [draftCard.sessionId, draftCard],
      [unknownCard.sessionId, unknownCard],
    ]);
    const t = getTranslator('en');

    act(() => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <OverviewStackBadge
              stack={conflictCard.stack!}
              currentSessionId={conflictCard.sessionId}
              cardsById={cardsById}
              onOpenCard={vi.fn()}
              t={t}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const trigger = getByRole(host, 'button', {
      name: 'Stack 2/5',
      description: '',
    });
    expect(trigger.querySelector('[title="Stack 2/5"]')).not.toBeNull();
    await act(async () => trigger.click());

    const chainEl = portalRoot.querySelector(
      '[data-web-shell-overview-stack-chain]',
    )!;
    const rows = Array.from(
      chainEl.querySelectorAll<HTMLElement>(
        '[data-web-shell-overview-stack-member]',
      ),
    );
    expect(rows).toHaveLength(5);

    // 1: #201 merged (stale CI suppressed, review #999 ignored)
    expect(
      rows[0]!
        .querySelector('svg')
        ?.classList.contains(prStateStyles.sessionPrStateMerged),
    ).toBe(true);
    expect(
      rows[0]!.querySelector('[data-web-shell-overview-stack-pr-status]')
        ?.textContent,
    ).toBe('Merged');
    expect(rows[0]!.getAttribute('aria-label')).toBe(
      'Open stacked session: #201 · Merged',
    );
    expect(rows[0]!.hasAttribute('title')).toBe(false);

    // 2: #202 current, open + conflict outranks approved
    expect(
      rows[1]!
        .querySelector('svg')
        ?.classList.contains(prStateStyles.sessionPrStateOpen),
    ).toBe(true);
    const conflictStatus = rows[1]!.querySelector(
      '[data-web-shell-overview-stack-pr-status]',
    );
    expect(conflictStatus?.textContent).toBe('Merge conflict');
    expect(conflictStatus?.getAttribute('data-pr-tone')).toBe('danger');
    expect(rows[1]!.getAttribute('title')).toBe('#202 · Merge conflict');

    // 3: #203 draft
    expect(
      rows[2]!
        .querySelector('svg')
        ?.classList.contains(prStateStyles.sessionPrStateDraft),
    ).toBe(true);
    expect(
      rows[2]!.querySelector('[data-web-shell-overview-stack-pr-status]')
        ?.textContent,
    ).toBe('Draft');

    // 4: #204 state-less -> neutral icon, no status text
    expect(
      rows[3]!.querySelector('svg')?.getAttribute('class') ?? '',
    ).not.toContain('sessionPrState');
    expect(
      rows[3]!.querySelector('[data-web-shell-overview-stack-pr-status]'),
    ).toBeNull();
    expect(rows[3]!.getAttribute('aria-label')).toBe(
      'Open stacked session: #204',
    );

    // 5: missing card -> em-dash, no icon, no status
    expect(rows[4]!.textContent?.trim()).toBe('—');
    expect(rows[4]!.querySelector('svg')).toBeNull();
  });

  it('shows PR lifecycle icons and blocking signal dots in OverviewSideStackBar', () => {
    const chain = ['s-merged', 's-ci', 's-approved'];
    const mergedCard = makeCard('s-merged', chain, [
      {
        number: 301,
        url: 'https://github.com/o/r/pull/301',
        state: 'merged',
      },
    ]);
    const ciCard = makeCard('s-ci', chain, [
      {
        number: 302,
        url: 'https://github.com/o/r/pull/302',
        state: 'open',
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          checks: 'failing',
          failingChecksTotal: 1,
        },
      },
    ]);
    const approvedCard = makeCard('s-approved', chain, [
      {
        number: 303,
        url: 'https://github.com/o/r/pull/303',
        state: 'open',
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          reviewDecision: 'approved',
        },
      },
    ]);
    const cardsById = new Map<string, SessionCard>([
      [mergedCard.sessionId, mergedCard],
      [ciCard.sessionId, ciCard],
      [approvedCard.sessionId, approvedCard],
    ]);

    act(() => {
      root.render(
        <OverviewSideStackBar
          card={ciCard}
          cardsById={cardsById}
          onNavigate={vi.fn()}
          t={getTranslator('en')}
        />,
      );
    });

    const members = Array.from(
      host.querySelectorAll<HTMLElement>(
        '[data-web-shell-overview-side-stack-member]',
      ),
    );
    expect(members).toHaveLength(3);

    // #301 merged: purple icon, no blocking dot, summary in aria-label
    expect(
      members[0]!
        .querySelector('svg')
        ?.classList.contains(prStateStyles.sessionPrStateMerged),
    ).toBe(true);
    expect(
      members[0]!.querySelector('[data-web-shell-overview-side-stack-signal]'),
    ).toBeNull();
    expect(members[0]!.getAttribute('aria-label')).toBe(
      'Open stacked session: #301 · Merged',
    );

    // #302 current: the dot adds a spoken status without changing visible text.
    const visible = members[1]!.cloneNode(true) as HTMLElement;
    visible.querySelector('.sr-only')?.remove();
    expect(visible.textContent).toBe('#302 (current)');
    expect(
      members[1]!.querySelector(
        '[data-web-shell-overview-side-stack-signal] + .sr-only',
      )?.textContent,
    ).toBe(' · Checks failing (1)');
    expect(
      members[1]!
        .querySelector('svg')
        ?.classList.contains(prStateStyles.sessionPrStateOpen),
    ).toBe(true);
    expect(
      members[1]!
        .querySelector('[data-web-shell-overview-side-stack-signal]')
        ?.getAttribute('data-web-shell-overview-side-stack-signal'),
    ).toBe('ci');
    expect(members[1]!.getAttribute('title')).toBe('#302 · Checks failing (1)');

    // #303 approved: open icon, no blocking dot, summary in title
    expect(
      members[2]!
        .querySelector('svg')
        ?.classList.contains(prStateStyles.sessionPrStateOpen),
    ).toBe(true);
    expect(
      members[2]!.querySelector('[data-web-shell-overview-side-stack-signal]'),
    ).toBeNull();
    expect(
      members[2]!.querySelector('span[title]')?.getAttribute('title'),
    ).toBe('#303 · Approved');
  });

  it('announces blocking dots on non-navigable spans but uses only the aria-label on buttons', () => {
    const chain = ['current', 'live', 'other'];
    const current = makeCard('current', chain);
    const blocked = (sessionId: string, number: number) =>
      makeCard(sessionId, chain, [
        {
          number,
          url: `https://github.com/o/r/pull/${number}`,
          state: 'open',
          activity: {
            observedAt: '2026-12-14T10:00:00Z',
            mergeable: 'conflicting',
          },
        },
      ]);
    const live = blocked('live', 401);
    live.sourceType = 'qwen-live';
    const other = blocked('other', 402);
    act(() => {
      root.render(
        <OverviewSideStackBar
          card={current}
          cardsById={
            new Map([current, live, other].map((c) => [c.sessionId, c]))
          }
          onNavigate={vi.fn()}
          t={getTranslator('en')}
        />,
      );
    });
    const button = host.querySelector('button')!;
    expect(button.getAttribute('aria-label')).toBe(
      'Open stacked session: #402 · Merge conflict',
    );
    expect(button.querySelector('.sr-only')).toBeNull();
    expect(button.hasAttribute('title')).toBe(false);
    expect(button.textContent).toBe('#402');
    const span = host.querySelector(
      'span[data-web-shell-overview-side-stack-member="2"]',
    )!;
    expect(
      span.querySelector(
        '[data-web-shell-overview-side-stack-signal] + .sr-only',
      )?.textContent,
    ).toBe(' · Merge conflict');
  });

  it('clears new comments in the side bar, group and open popover without a parent render', async () => {
    const chain = ['current', 'comment'];
    const current = makeCard('current', chain);
    const baseline: DaemonSessionPrInfo = {
      number: 501,
      url: 'https://github.com/o/r/pull/501',
      state: 'open',
      activity: {
        observedAt: '2026-12-14T10:00:00Z',
        commentsObservedAt: '2026-12-14T10:00:00Z',
      },
    };
    ensurePrAttentionBaseline('comment', baseline);
    const pr: DaemonSessionPrInfo = {
      ...baseline,
      activity: {
        observedAt: '2026-12-14T10:05:00Z',
        commentsObservedAt: '2026-12-14T10:05:00Z',
        latestComment: {
          id: 'c1',
          createdAt: '2026-12-14T10:04:00Z',
          author: 'octocat',
        },
      },
    };
    const cardsById = new Map([
      ['current', current],
      ['comment', makeCard('comment', chain, [pr])],
    ]);
    const t = getTranslator('en');
    act(() => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <OverviewSideStackBar
              card={current}
              cardsById={cardsById}
              onNavigate={vi.fn()}
              t={t}
            />
            <OverviewStackGroup
              title="Stack"
              members={[...cardsById.values()]}
              upstreamLabel="Upstream"
              downstreamLabel="Downstream"
              t={t}
            />
            <OverviewStackBadge
              stack={current.stack!}
              currentSessionId="current"
              cardsById={cardsById}
              onOpenCard={vi.fn()}
              t={t}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('[data-web-shell-overview-stack]')!
        .click();
    });
    const title = () =>
      host.querySelector<HTMLElement>(
        '[data-web-shell-overview-side-stack-member="2"] span[title]',
      )!.title;
    const menu = portalRoot.querySelector(
      '[data-web-shell-overview-stack-chain]',
    )!;
    const status = () =>
      menu.querySelector('[data-web-shell-overview-stack-pr-status]');
    const group = getByRole(host, 'region', { name: 'Stack' });
    expect(title()).toContain('New comment');
    expect(status()?.textContent).toContain('New comment');
    expect(group.textContent).toContain('New comment');
    act(() => acknowledgePrAttention('comment', pr));
    expect(menu.isConnected).toBe(true);
    expect.soft(title()).toBe('#501');
    expect(group.textContent).not.toContain('New comment');
    expect(status()).toBeNull();
  });

  it('shows topological layer numbers in the popover for parallel branches', async () => {
    const t = getTranslator('en');
    const chain = ['base', 'branch-a', 'branch-b'];
    const base = {
      ...makeCard('base', chain, [
        {
          number: 23643,
          url: 'https://github.com/o/r/pull/23643',
          state: 'open',
        },
      ]),
      stack: {
        stackChain: chain,
        stackPosition: 1,
        stackSize: 2,
        stackMembers: [],
        upstreamSessionIds: [],
        downstreamSessionIds: ['branch-a', 'branch-b'],
      },
    };
    const branchA = {
      ...makeCard('branch-a', chain, [
        {
          number: 23649,
          url: 'https://github.com/o/r/pull/23649',
          state: 'open',
        },
      ]),
      stack: {
        stackChain: chain,
        stackPosition: 2,
        stackSize: 2,
        stackMembers: [],
        upstreamSessionIds: ['base'],
        downstreamSessionIds: [],
      },
    };
    const branchB = {
      ...makeCard('branch-b', chain, [
        {
          number: 23652,
          url: 'https://github.com/o/r/pull/23652',
          state: 'open',
        },
      ]),
      stack: {
        stackChain: chain,
        stackPosition: 2,
        stackSize: 2,
        stackMembers: [],
        upstreamSessionIds: ['base'],
        downstreamSessionIds: [],
      },
    };
    const cardsById = new Map([
      ['base', base],
      ['branch-a', branchA],
      ['branch-b', branchB],
    ]);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <OverviewStackBadge
              stack={branchA.stack}
              currentSessionId="branch-a"
              cardsById={cardsById}
              onOpenCard={vi.fn()}
              t={t}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-stack="2/2"]',
    );
    expect(trigger?.textContent).toBe('2/2');
    await act(async () => {
      trigger!.click();
    });

    const rows = [
      ...portalRoot.querySelectorAll(
        '[data-web-shell-overview-stack-chain] > div',
      ),
    ];
    expect(rows.map((row) => row.firstElementChild?.textContent)).toEqual([
      '1',
      '2',
      '2',
    ]);
  });
});
