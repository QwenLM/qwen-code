// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { SessionCard } from './overview-model';
import { supervisorNames, workspaceSuffix } from './SupervisorIdentity';
import { SupervisorResults } from './SupervisorResults';

function card(
  sessionId: string,
  parentSessionId?: string,
  repo?: string,
): SessionCard {
  return {
    sessionId,
    parentSessionId,
    workspaceCwd: '/sample',
    label: 'Review',
    status: 'idle',
    isCurrent: false,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: false,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    prs: repo
      ? [{ number: 42, url: `https://github.com/${repo}/pull/42` }]
      : [],
  };
}

it('distinguishes paths and identical labels independently of ordering', () => {
  const paths = ['/tmp/team/app', '/tmp/demo/app', '/tmp/team/doc'].map(
    (cwd) => ({ cwd }),
  );
  expect(paths.map(({ cwd }) => workspaceSuffix(cwd, paths))).toEqual([
    '…/team/app',
    '…/demo/app',
    '…/doc',
  ]);
  const ids = ['abc000000', 'def000000', 'ab000000'];
  const names = () =>
    supervisorNames(new Map(ids.map((id) => [id, card(id)])), [], 'missing');
  const first = names();
  expect(new Set(first.values()).size).toBe(3);
  ids.reverse();
  expect(names()).toEqual(first);
  const cards = new Map(ids.map((id) => [id, card(id)]));
  cards.set('literal', { ...card('literal'), label: 'Review · 000000' });
  expect(new Set(supervisorNames(cards, [], 'missing').values()).size).toBe(4);
});

it('keeps each target and status through cycles, PR overlap, stale and absent rows', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const cards = new Map(
    [
      card('a', 'b', 'Org/App'),
      card('b', 'a'),
      card('c', undefined, 'org/app'),
      card('d', undefined, 'other/app'),
      card('e', 'b'),
      card('f', 'c'),
      card('outside', 'a'),
    ].map((row) => [row.sessionId, row]),
  );
  const ids = ['d', 'a', 'b', 'c', 'e', 'f', 'lost'];
  const result = (
    ['running', 'followup', 'decision', 'waiting', 'completed'] as const
  ).map((category, i) => ({
    category,
    workspaceId: 'w',
    sessionId: ids[i]!,
    version: 'v1',
    reason: `reason-${ids[i]}`,
    ...(['b', 'e'].includes(ids[i]!) ? { excerpted: true as const } : {}),
  }));
  const onOpen = vi.fn();
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SupervisorResults
            workspaceId="w"
            ids={ids}
            cards={cards}
            names={supervisorNames(cards, ['lost'], 'missing')}
            snapshot={
              new Map(['a', 'b', 'c', 'd', 'f'].map((id) => [id, 'fresh']))
            }
            result={result}
            onOpen={onOpen}
          />
        </I18nProvider>,
      ),
    );
    const sections = host.querySelectorAll('section');
    expect(Array.from(sections, (s) => s.dataset['supervisorGroup'])).toEqual([
      'decision',
      'running',
      'stale',
    ]);
    expect(host.querySelectorAll('button')).toHaveLength(ids.length);
    const related = sections[0]!;
    expect(related.querySelectorAll('button')).toHaveLength(5);
    for (const status of [
      'Needs your decision',
      'Suggested follow-up',
      'Waiting',
      'Stale evidence',
      'Not covered',
    ])
      expect(related.textContent).toContain(status);
    expect(related.textContent).not.toContain('reason-e');
    expect(related.textContent).toContain('w / e (v1)');
    expect(related.textContent).not.toContain('reason-d');
    expect(sections[1]!.textContent).toContain('reason-d');
    expect(sections[2]!.querySelector('button')!.disabled).toBe(true);
    expect(host.textContent?.match(/Based on excerpts/g)).toHaveLength(1);
    const original = related.querySelector('button')!;
    expect(original.textContent).toContain('View original session');
    original.click();
    expect(onOpen).toHaveBeenCalledWith(cards.get('b'));
  } finally {
    act(() => root.unmount());
  }
});

it('collapses standalone completed items by default while keeping higher-priority related groups expanded', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const cards = new Map(
    [
      card('parent'),
      card('child', 'parent'),
      card('done-excerpt'),
      card('done-full'),
    ].map((row) => [row.sessionId, row]),
  );
  const ids = ['parent', 'child', 'done-excerpt', 'done-full'];
  const result = [
    {
      workspaceId: 'w',
      sessionId: 'parent',
      version: 'v1',
      category: 'decision' as const,
      reason: 'Approve release window',
    },
    {
      workspaceId: 'w',
      sessionId: 'child',
      version: 'v2',
      category: 'completed' as const,
      reason: 'Subtask shipped',
    },
    {
      workspaceId: 'w',
      sessionId: 'done-excerpt',
      version: 'v3',
      category: 'completed' as const,
      excerpted: true as const,
      reason: 'PR merged with checks green',
    },
    {
      workspaceId: 'w',
      sessionId: 'done-full',
      version: 'v4',
      category: 'completed' as const,
      reason: 'Report delivered',
    },
  ];
  const onOpen = vi.fn();
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SupervisorResults
            workspaceId="w"
            ids={ids}
            cards={cards}
            names={supervisorNames(cards, [], 'missing')}
            snapshot={new Map(ids.map((id) => [id, 'fresh']))}
            result={result}
            onOpen={onOpen}
          />
        </I18nProvider>,
      ),
    );
    const decisionGroup = host.querySelector<HTMLElement>(
      'section[data-supervisor-group="decision"]',
    );
    expect(decisionGroup).not.toBeNull();
    expect(decisionGroup!.querySelectorAll('button')).toHaveLength(2);
    expect(decisionGroup!.textContent).toContain('Approve release window');
    expect(decisionGroup!.textContent).toContain('Completed');
    expect(decisionGroup!.textContent).toContain('Subtask shipped');

    const completedGroup = host.querySelector<HTMLDetailsElement>(
      'details[data-supervisor-group="completed"]',
    );
    expect(completedGroup).not.toBeNull();
    expect(completedGroup!.open).toBe(false);
    expect(completedGroup!.hasAttribute('open')).toBe(false);
    const summary = completedGroup!.querySelector(':scope > summary');
    expect(summary?.textContent).toBe('Completed (2)');
    expect(completedGroup!.textContent).toContain(
      'Based on excerpts · View original session',
    );
    expect(completedGroup!.textContent).toContain(
      'PR merged with checks green',
    );
    expect(completedGroup!.textContent).toContain('Report delivered');
    const buttons = completedGroup!.querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    buttons[0]!.click();
    expect(onOpen).toHaveBeenCalledWith(cards.get('done-excerpt'));
  } finally {
    act(() => root.unmount());
  }
});

it('does not merge PR groups across different hosts or mismatched PR numbers', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const cards = new Map<string, SessionCard>([
    [
      'gh',
      {
        ...card('gh'),
        prs: [{ number: 42, url: 'https://github.com/org/app/pull/42' }],
      },
    ],
    [
      'ghe',
      {
        ...card('ghe'),
        prs: [{ number: 42, url: 'https://ghe.example/org/app/pull/42' }],
      },
    ],
    [
      'mismatch',
      {
        ...card('mismatch'),
        prs: [{ number: 99, url: 'https://github.com/org/app/pull/42' }],
      },
    ],
  ]);
  const ids = ['gh', 'ghe', 'mismatch'];
  const result = [
    {
      workspaceId: 'w',
      sessionId: 'gh',
      version: 'v1',
      category: 'decision' as const,
      reason: 'reason-gh',
    },
    {
      workspaceId: 'w',
      sessionId: 'ghe',
      version: 'v2',
      category: 'waiting' as const,
      reason: 'reason-ghe',
    },
    {
      workspaceId: 'w',
      sessionId: 'mismatch',
      version: 'v3',
      category: 'running' as const,
      reason: 'reason-mismatch',
    },
  ];
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SupervisorResults
            workspaceId="w"
            ids={ids}
            cards={cards}
            names={supervisorNames(cards, [], 'missing')}
            snapshot={new Map(ids.map((id) => [id, 'fresh']))}
            result={result}
            onOpen={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    const sections = host.querySelectorAll('section');
    expect(Array.from(sections, (s) => s.dataset['supervisorGroup'])).toEqual([
      'decision',
      'waiting',
      'running',
    ]);
    expect(sections[0]!.querySelectorAll('button')).toHaveLength(1);
    expect(sections[0]!.textContent).toContain('reason-gh');
    expect(sections[0]!.textContent).not.toContain('reason-ghe');
    expect(sections[0]!.textContent).not.toContain('reason-mismatch');
    expect(sections[1]!.textContent).toContain('reason-ghe');
    expect(sections[2]!.textContent).toContain('reason-mismatch');
  } finally {
    act(() => root.unmount());
  }
});
