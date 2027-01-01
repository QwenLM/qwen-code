// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getTranslator } from '../../i18n';
import prStateStyles from '../SessionPrStateIcon.module.css';
import type { SessionCard } from './overview-model';
import { OverviewStackGroup } from './OverviewStackGroup';

const chain = ['base', 'left', 'right', 'join'];
function member(
  sessionId: string,
  upstreamSessionIds: string[],
  downstreamSessionIds: string[],
): SessionCard {
  return {
    sessionId,
    label: sessionId,
    workspaceCwd: '/fixture',
    status: 'idle',
    isCurrent: false,
    isLive: false,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    stack: {
      stackChain: chain,
      stackSize: chain.length,
      stackMembers: [],
      stackPosition: chain.indexOf(sessionId) + 1,
      upstreamSessionIds,
      downstreamSessionIds,
    },
  };
}

const props = {
  title: 'Stack A',
  upstreamLabel: 'Depends on',
  downstreamLabel: 'Required by',
  dependencies: () => undefined,
  stateLabels: {
    unknown: 'Unknown',
    blocked: 'Blocked',
    satisfied: 'Satisfied',
  },
  reasonLabel: (reason: string) => reason,
  t: getTranslator('en'),
};

describe('OverviewStackGroup', () => {
  const host = document.createElement('div');
  let root: ReturnType<typeof createRoot>;
  function render(options: React.ComponentProps<typeof OverviewStackGroup>) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(host);
    act(() => root.render(<OverviewStackGroup {...options} />));
  }
  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it('shows the fork and join without connecting parallel siblings', () => {
    render({
      ...props,
      members: [
        member('base', [], ['left', 'right']),
        member('left', ['base'], ['join']),
        member('right', ['base'], ['join']),
        member('join', ['left', 'right'], []),
      ],
    });
    expect(host.querySelector('h3')?.textContent).toContain(
      '4 stacked sessions',
    );
    expect(
      Array.from(host.querySelectorAll('li'), (row) =>
        Array.from(row.querySelectorAll('p'), (p) => p.textContent),
      ),
    ).toEqual([
      ['Required by: left · right'],
      ['Depends on: base', 'Required by: join'],
      ['Depends on: base', 'Required by: join'],
      ['Depends on: left · right'],
    ]);
    expect(host.querySelector('button')).toBeNull();
  });

  it('keeps missing and ambiguous edges anonymous and passes the exact card and delivery binding', () => {
    const left = member('left', ['base', 'hidden'], []);
    left.prs = [1, 2, 3].map((number) => ({
      number,
      url: `https://example.invalid/a/b/pull/${number}`,
      source: number === 2 ? 'review' : 'create',
    }));
    const base = member('base', [], []);
    const onOpenSession = vi.fn();
    const onOpenPr = vi.fn();
    render({
      ...props,
      members: [left, base, { ...base, workspaceCwd: '/other' }],
      onOpenSession,
      onOpenPr,
    });
    expect(host.querySelector('p')?.textContent).toBe('Depends on: — · —');
    const buttons = host.querySelectorAll('li:first-child button');
    expect(Array.from(buttons, (button) => button.textContent)).toEqual([
      'left',
      '#1',
      '#3',
    ]);
    host
      .querySelector<HTMLButtonElement>(
        '[aria-label="Open stacked session: left"]',
      )!
      .click();
    host.querySelector<HTMLButtonElement>('[aria-label="Open PR #3"]')!.click();
    expect(onOpenSession.mock.calls[0]?.[0]).toBe(left);
    expect(onOpenPr.mock.calls[0]?.[0]).toBe(left);
    expect(onOpenPr.mock.calls[0]?.[1]).toBe(left.prs[2]);
  });

  it('does not use role-only reviews or verifications as deliveries or session names', () => {
    const card = member('base', [], []);
    card.label = '';
    card.prs = [
      { number: 7, url: 'https://example.invalid/a/b/pull/7', role: 'review' },
      { number: 8, url: 'https://example.invalid/a/b/pull/8', role: 'verify' },
    ];
    render({ ...props, members: [card], onOpenPr: vi.fn() });
    expect(host.querySelector('li')?.textContent).toBe('base');
  });

  it('keeps mixed edge reasons in order even for repeated upstream IDs', () => {
    const join = member('join', ['left', 'right'], []);
    const left = member('left', [], ['join']);
    left.prs = [{ number: 42, url: 'https://example.invalid/a/b/pull/42' }];
    render({
      ...props,
      members: [left, member('right', [], ['join']), join],
      reasonLabel: (reason) => `Reason: ${reason}`,
      dependencies: (card) =>
        card === join
          ? {
              state: 'blocked',
              edges: [
                {
                  upstreamSessionId: 'left',
                  state: 'unknown',
                  reason: 'ambiguous-pr',
                },
                {
                  upstreamSessionId: 'right',
                  state: 'satisfied',
                  reason: 'merged',
                },
                {
                  upstreamSessionId: 'left',
                  state: 'blocked',
                  reason: 'closed',
                },
              ],
            }
          : undefined,
    });
    expect(
      Array.from(
        host.querySelectorAll('li:last-child p'),
        (p) => p.textContent,
      ),
    ).toEqual([
      'Depends on: Blocked',
      'left · Unknown: Reason: ambiguous-pr',
      'right · Satisfied: Reason: merged',
      'left · Blocked: Reason: closed',
    ]);
  });

  it('labels exact prerequisites from the edge alone without exposing hidden or foreign owners', () => {
    const join = member('join', [], []);
    const foreign = { ...member('foreign', [], []), workspaceCwd: '/other' };
    const edge = (
      upstreamSessionId: string,
      number: number,
      url = `https://example.invalid/org/repo/pull/${number}`,
    ) => ({
      upstreamSessionId,
      upstreamPrRef: { number, url },
      state: 'unknown' as const,
      reason: 'missing-state',
    });
    render({
      ...props,
      members: [member('left', [], []), foreign, join],
      onOpenSession: vi.fn(),
      onOpenPr: vi.fn(),
      dependencies: (card) =>
        card === join
          ? {
              state: 'unknown',
              edges: [
                edge('', 11),
                edge('join', 12),
                edge('hidden', 13),
                edge('foreign', 14),
                edge('left', 21),
                edge('left', 22),
                edge('left', 23, 'https://example.invalid/org/repo/pull/24'),
                edge('', 25, 'javascript:void(0)'),
                edge(
                  '',
                  26,
                  'https://example.invalid/org/repo/pull/26?secret=1',
                ),
                edge('', 27, 'http://example.invalid/org/repo/pull/27'),
              ],
            }
          : undefined,
    });
    const row = host.querySelector('li:last-child')!;
    expect(
      Array.from(row.querySelectorAll('p bdi'), (el) => el.textContent),
    ).toEqual([
      '#11',
      '#12',
      '#13',
      '#14',
      'left #21',
      'left #22',
      'left',
      '—',
      '—',
      '—',
    ]);
    expect(row.querySelector('p button, p a')).toBeNull();
    expect(row.innerHTML).not.toMatch(
      /hidden|foreign|other|example.invalid|secret/,
    );
  });

  it('uses stable group-local names in buttons, direct relations and verdicts', () => {
    const base = member('base', [], ['left', 'right']);
    const left = { ...member('left', ['base'], ['join']), label: 'Build' };
    const right = { ...member('right', ['base'], ['join']), label: 'Build' };
    const join = member('join', ['left', 'right'], []);
    const onOpenSession = vi.fn();
    const options: React.ComponentProps<typeof OverviewStackGroup> = {
      ...props,
      members: [base, left, right, join],
      onOpenSession,
      dependencies: (card) =>
        card === join
          ? {
              state: 'blocked',
              edges: [
                {
                  upstreamSessionId: 'right',
                  state: 'blocked',
                  reason: 'open',
                },
                {
                  upstreamSessionId: 'left',
                  state: 'satisfied',
                  reason: 'merged',
                },
              ],
            }
          : undefined,
    };
    render(options);
    const names = () =>
      Array.from(
        host.querySelectorAll('li button'),
        (button) => button.textContent,
      );
    const [, leftName, rightName] = names();
    expect(names()).toEqual(['base', 'Build · left', 'Build · right', 'join']);
    expect(leftName).not.toBe(rightName);
    expect(host.querySelector('li p')?.textContent).toBe(
      `Required by: ${leftName} · ${rightName}`,
    );
    expect(host.querySelector('li:last-child')?.textContent).toContain(
      `${rightName} · Blocked: open`,
    );
    act(() =>
      root.render(
        <OverviewStackGroup {...options} members={[base, right, left, join]} />,
      ),
    );
    expect(names()).toEqual(['base', rightName, leftName, 'join']);
    host
      .querySelector<HTMLButtonElement>(
        `[aria-label="Open stacked session: ${rightName}"]`,
      )!
      .click();
    expect(onOpenSession.mock.calls[0]?.[0]).toBe(right);
    act(() =>
      root.render(
        <OverviewStackGroup {...options} members={[base, left, join]} />,
      ),
    );
    expect(names()).toEqual(['base', 'Build', 'join']);
    expect(host.querySelector('li:last-child')?.textContent).toContain(
      '— · Blocked: open',
    );
    expect(host.innerHTML).not.toContain('right');
  });

  it('announces opening a merged PR in Chinese after filtering non-delivery and mismatched bindings', () => {
    const card = member('base', [], []);
    card.prs = [
      {
        number: 42,
        url: 'https://github.com/org/one/pull/42/',
        state: 'open',
      },
      {
        number: 42,
        url: 'https://github.com/org/one/pull/42',
        state: 'merged',
      },
      { number: 42, url: 'https://github.com/org/one/pull/42', role: 'verify' },
      { number: 43, url: 'https://github.com/org/one/pull/42' },
      { number: 42, url: 'https://github.com/org/two/pull/42', role: 'review' },
      {
        number: 42,
        url: 'https://github.com/org/four/pull/42',
        role: 'verify',
      },
      { number: 42, url: 'https://github.com/org/three/pull/43' },
    ];
    render({
      ...props,
      t: getTranslator('zh-CN'),
      members: [card],
      onOpenPr: vi.fn(),
    });
    expect(host.querySelectorAll('button')).toHaveLength(1);
    const button = host.querySelector('button')!;
    expect(button.getAttribute('aria-label')).toBe('打开 PR #42 · 已合入');
    expect(button.hasAttribute('title')).toBe(false);
    expect(button.querySelector('bdi')?.textContent).toBe('#42');
    expect(
      button
        .querySelector('svg')
        ?.classList.contains(prStateStyles.sessionPrStateMerged),
    ).toBe(true);
    expect(
      button.querySelector('[data-web-shell-overview-stack-pr-status]')
        ?.textContent,
    ).toBe('已合入');
  });

  it('shows PR lifecycle icons and single highest-priority status on interactive and read-only delivery rows', () => {
    const card = member('base', [], []);
    card.prs = [
      {
        number: 10,
        url: 'https://github.com/org/repo/pull/10',
        state: 'open',
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          isDraft: true,
          checks: 'failing',
          failingChecksTotal: 2,
        },
      },
      {
        number: 11,
        url: 'https://github.com/org/repo/pull/11',
        state: 'open',
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          mergeable: 'conflicting',
          reviewDecision: 'approved',
        },
      },
      {
        number: 12,
        url: 'https://github.com/org/repo/pull/12',
        state: 'closed',
      },
      {
        number: 13,
        url: 'https://github.com/org/repo/pull/13',
      },
    ];
    render({ ...props, members: [card], onOpenPr: vi.fn() });
    const buttons = Array.from(host.querySelectorAll('button'));
    expect(buttons).toHaveLength(4);

    // #10: draft icon + failing CI wins compact status label, aria-label carries both
    expect(
      buttons[0]!
        .querySelector('svg')
        ?.classList.contains(prStateStyles.sessionPrStateDraft),
    ).toBe(true);
    expect(
      buttons[0]!.querySelector('[data-web-shell-overview-stack-pr-status]')
        ?.textContent,
    ).toBe('Checks failing (2)');
    expect(
      buttons[0]!
        .querySelector('[data-web-shell-overview-stack-pr-status]')
        ?.getAttribute('data-pr-tone'),
    ).toBe('danger');
    expect(buttons[0]!.getAttribute('aria-label')).toBe(
      'Open PR #10 · Draft · Checks failing (2)',
    );

    // #11: conflict outranks approved
    expect(
      buttons[1]!
        .querySelector('svg')
        ?.classList.contains(prStateStyles.sessionPrStateOpen),
    ).toBe(true);
    expect(
      buttons[1]!.querySelector('[data-web-shell-overview-stack-pr-status]')
        ?.textContent,
    ).toBe('Merge conflict');

    // #12: closed icon + Closed label
    expect(
      buttons[2]!
        .querySelector('svg')
        ?.classList.contains(prStateStyles.sessionPrStateClosed),
    ).toBe(true);
    expect(
      buttons[2]!.querySelector('[data-web-shell-overview-stack-pr-status]')
        ?.textContent,
    ).toBe('Closed');

    // #13: unknown state renders neutral icon and no status label
    expect(
      buttons[3]!.querySelector('svg')?.getAttribute('class') ?? '',
    ).not.toContain('sessionPrState');
    expect(
      buttons[3]!.querySelector('[data-web-shell-overview-stack-pr-status]'),
    ).toBeNull();

    // Read-only mode preserves the same icons and status labels without buttons
    act(() => root.render(<OverviewStackGroup {...props} members={[card]} />));
    expect(host.querySelector('button')).toBeNull();
    expect(
      Array.from(
        host.querySelectorAll('[data-web-shell-overview-stack-pr-status]'),
        (el) => el.textContent,
      ),
    ).toEqual(['Checks failing (2)', 'Merge conflict', 'Closed']);
  });

  it('distinguishes same-number deliveries by validated repository in interactive and read-only rows', () => {
    const card = member('base', [], []);
    card.prs = ['one', 'two'].map((repo) => ({
      number: 42,
      url: `https://github.com/org/${repo}/pull/42?tab=hidden`,
    }));
    card.prs.push({
      number: 42,
      url: 'https://code.example.invalid/org/one/pull/42',
    });
    const onOpenPr = vi.fn();
    render({ ...props, members: [card], onOpenPr });
    const labels = [
      'github.com/org/one#42',
      'github.com/org/two#42',
      'code.example.invalid/org/one#42',
    ];
    expect(
      Array.from(host.querySelectorAll('button'), (el) => el.textContent),
    ).toEqual(labels);
    labels.forEach((label, i) => {
      host
        .querySelector<HTMLButtonElement>(`[aria-label="Open PR ${label}"]`)!
        .click();
      expect(onOpenPr.mock.calls[i]?.[0]).toBe(card);
      expect(onOpenPr.mock.calls[i]?.[1]).toBe(card.prs![i]);
    });
    act(() => root.render(<OverviewStackGroup {...props} members={[card]} />));
    expect(host.querySelector('button')).toBeNull();
    expect(
      Array.from(
        host.querySelectorAll('li bdi[dir="ltr"]'),
        (el) => el.textContent,
      ),
    ).toEqual(labels);
    expect(host.innerHTML).not.toContain('tab=hidden');
  });

  it('disambiguates repository numbers across visible members only', () => {
    const left = member('left', [], []);
    const right = member('right', [], []);
    left.prs = [{ number: 42, url: 'https://github.com/org/one/pull/42' }];
    right.prs = [{ number: 42, url: 'https://github.com/org/two/pull/42' }];
    const members = [left, right];
    const onOpenPr = vi.fn();
    render({ ...props, members, onOpenPr });
    const labels = ['github.com/org/one#42', 'github.com/org/two#42'];
    const buttons = Array.from(host.querySelectorAll('button'));
    expect(buttons.map((button) => button.textContent)).toEqual(labels);
    buttons.forEach((button, i) => {
      expect(button.getAttribute('aria-label')).toBe(`Open PR ${labels[i]}`);
      button.click();
      expect(onOpenPr.mock.calls[i]?.[0]).toBe(members[i]);
      expect(onOpenPr.mock.calls[i]?.[1]).toBe(members[i]!.prs![0]);
    });
    act(() => root.render(<OverviewStackGroup {...props} members={members} />));
    expect(
      Array.from(
        host.querySelectorAll('bdi[dir="ltr"]'),
        (el) => el.textContent,
      ),
    ).toEqual(labels);
    act(() =>
      root.render(
        <OverviewStackGroup {...props} members={[left]} onOpenPr={onOpenPr} />,
      ),
    );
    expect(host.querySelector('button')?.textContent).toBe('#42');
    expect(host.innerHTML).not.toContain('org/two');
    const upper = member('upper', [], []);
    const lower = member('lower', [], []);
    upper.prs = [{ number: 42, url: 'https://github.com/Org/One/pull/42' }];
    lower.prs = [{ number: 42, url: 'https://github.com/org/one/pull/42' }];
    act(() =>
      root.render(
        <OverviewStackGroup
          {...props}
          members={[upper, lower]}
          onOpenPr={onOpenPr}
        />,
      ),
    );
    expect(
      Array.from(host.querySelectorAll('button'), (el) => [
        el.textContent,
        el.getAttribute('aria-label'),
      ]),
    ).toEqual([
      ['#42', 'Open PR #42'],
      ['#42', 'Open PR #42'],
    ]);
  });

  it.each([
    '/checks',
    '/files',
    '/commits',
    '.patch',
    '.diff',
    '/files//',
    '.patch//',
    '//',
  ])('keeps one clickable delivery for a newer %s snapshot', (suffix) => {
    const card = member('base', [], []);
    const url = 'https://github.com/org/one/pull/42';
    const latest = {
      number: 42,
      url: url + suffix,
      state: 'merged' as const,
    };
    card.prs = [{ number: 42, url, state: 'open' }, latest];
    const onOpenPr = vi.fn();
    render({ ...props, members: [card], onOpenPr });
    const buttons = host.querySelectorAll('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.getAttribute('aria-label')).toBe('Open PR #42 · Merged');
    buttons[0]!.click();
    expect(onOpenPr).toHaveBeenCalledWith(card, latest);
  });

  it('keeps a saved checks binding without exposing URL details or accepting a wrong number', () => {
    const card = member('base', [], []);
    const url = 'https://github.com/org/one/pull/43/checks?tab=private#details';
    const binding = { url, number: 43 };
    const uppercase = {
      url: 'HTTPS://github.com/org/one/pull/46/checks?tab=ci',
      number: 46,
    };
    const uppercasePath = {
      url: 'https://github.com/org/one/PULL/47/checks?tab=ci',
      number: 47,
    };
    card.prs = [
      binding,
      uppercase,
      uppercasePath,
      { url, number: 44 },
      { url: 'https://github.com/org/three/pull/44', number: 43 },
      { url: 'https://user@github.com/org/one/pull/45/checks', number: 45 },
    ];
    const onOpenPr = vi.fn();
    render({ ...props, members: [card], onOpenPr });
    expect(host.querySelectorAll('button')).toHaveLength(3);
    for (const number of [43, 46, 47]) {
      host
        .querySelector<HTMLButtonElement>(`[aria-label="Open PR #${number}"]`)!
        .click();
    }
    expect(onOpenPr.mock.calls.map((call) => call[1])).toEqual([
      binding,
      uppercase,
      uppercasePath,
    ]);
    expect(host.innerHTML).not.toMatch(/private|details|github\.com/);
  });

  it('omits an empty group', () => {
    render({ ...props, members: [] });
    expect(host.childElementCount).toBe(0);
  });
});
