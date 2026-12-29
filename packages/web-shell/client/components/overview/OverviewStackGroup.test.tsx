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

  it('matches each verdict to the right same-named branch', () => {
    const left = { ...member('left', ['base'], ['join']), label: 'Build' };
    const right = { ...member('right', ['base'], ['join']), label: 'Build' };
    const join = member('join', ['left', 'right'], []);
    const onOpenSession = vi.fn();
    render({
      ...props,
      members: [member('base', [], ['left', 'right']), right, left, join],
      onOpenSession,
      dependencies: (card) =>
        card === join
          ? {
              state: 'blocked',
              edges: [
                {
                  upstreamSessionId: 'left',
                  state: 'satisfied',
                  reason: 'merged',
                },
                {
                  upstreamSessionId: 'right',
                  state: 'blocked',
                  reason: 'open',
                },
              ],
            }
          : undefined,
    });
    expect(host.querySelector('p')?.textContent).toBe(
      'Required by: Build · left · Build · right',
    );
    expect(host.querySelector('li:last-child p:last-child')?.textContent).toBe(
      'Build · right · Blocked: open',
    );
    const button = host.querySelector<HTMLButtonElement>(
      '[aria-label="Open stacked session: Build · right"]',
    )!;
    expect(button.textContent).toBe('Build · right');
    button.click();
    expect(onOpenSession.mock.calls[0]?.[0]).toBe(right);
  });

  it('announces the open action for a merged PR even with a same-numbered review', () => {
    const card = member('base', [], []);
    card.prs = [
      {
        number: 42,
        url: 'https://github.com/org/one/pull/42',
        state: 'merged',
      },
      { number: 42, url: 'https://github.com/org/two/pull/42', role: 'review' },
    ];
    render({
      ...props,
      members: [card],
      t: getTranslator('zh-CN'),
      onOpenPr: vi.fn(),
    });
    const button = host.querySelector('button')!;
    expect(button.textContent).toBe('#42');
    expect(button.getAttribute('aria-label')).toBe('打开 PR #42');
  });

  it('distinguishes same-numbered deliveries in actions and read-only text', () => {
    const card = member('base', [], []);
    card.prs = ['one', 'two'].map((repo) => ({
      number: 42,
      url: `https://github.com/org/${repo}/pull/42`,
    }));
    const onOpenPr = vi.fn();
    const members = [card];
    render({ ...props, members, onOpenPr });
    const labels = ['github.com/org/one#42', 'github.com/org/two#42'];
    for (const [i, label] of labels.entries()) {
      const button = host.querySelector<HTMLButtonElement>(
        `[aria-label="Open PR ${label}"]`,
      )!;
      expect(button?.textContent).toBe(label);
      button.click();
      expect(onOpenPr.mock.calls[i]?.[1]).toBe(card.prs[i]);
    }
    act(() => root.render(<OverviewStackGroup {...props} members={members} />));
    expect(host.querySelector('button')).toBeNull();
    for (const label of labels) expect(host.textContent).toContain(label);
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

  it('omits an empty group', () => {
    render({ ...props, members: [] });
    expect(host.childElementCount).toBe(0);
  });
});
