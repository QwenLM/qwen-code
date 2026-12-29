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
      'left · Unknown: ambiguous-pr',
      'right · Satisfied: merged',
      'left · Blocked: closed',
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

  it('omits an empty group', () => {
    render({ ...props, members: [] });
    expect(host.childElementCount).toBe(0);
  });
});
