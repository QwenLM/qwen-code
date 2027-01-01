// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { STACK_ACTIVITY_HISTORY_LIMIT } from '../autofixPr/watch-stack-conflict';
import { PrLinkGroup, usePrGroups } from './PrLinkGroup';
import type { Row } from './AutofixPrWatchesDialog';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const load = vi.hoisted(() => vi.fn());
const changeLifecycle = vi.hoisted(() => vi.fn());
const journalUrl = vi.hoisted(() => vi.fn());
vi.mock('../channels/channel-platform', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../channels/channel-platform')>();
  return {
    ...actual,
    githubEventWebUrl: (
      ...args: Parameters<typeof actual.githubEventWebUrl>
    ) => {
      journalUrl(...args);
      return actual.githubEventWebUrl(...args);
    },
  };
});
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => ({
    listPrLinks: load,
    changePrLifecycle: changeLifecycle,
  }),
}));
function View({ ids }: { ids: string[] }) {
  const workspaces = ids.map((id) => ({
    id,
    cwd: `/${id}`,
    trusted: true,
    primary: false,
    kind: 'ordinary' as const,
  }));
  const refresh = useMemo(() => new Map(ids.map((id) => [id, true])), [ids]);
  const { groups } = usePrGroups(
    [],
    workspaces,
    refresh,
    'https://github.com/o/r/pull/2',
  );
  return <>{groups.map((g) => g.key).join(',')}</>;
}
const noRows: Row[] = [];
function MemoView() {
  const [, bump] = useState(0);
  const workspaces = useMemo(
    () => [
      {
        id: 'w1',
        cwd: '/w1',
        trusted: true,
        primary: false,
        kind: 'ordinary' as const,
      },
    ],
    [],
  );
  const refresh = useMemo(() => new Map([['w1', true]]), []);
  const { groups } = usePrGroups(noRows, workspaces, refresh);
  return (
    <button type="button" onClick={() => bump((n) => n + 1)}>
      {groups.map((g) => `${g.key}:${[...g.channels].join('|')}`).join(',')}
    </button>
  );
}
const stateWorkspaces = [
  {
    id: 'w1',
    cwd: '/w1',
    trusted: true,
    primary: true,
    kind: 'ordinary' as const,
  },
];
let captured: ReturnType<typeof usePrGroups> | undefined;
function Probe({ version }: { version: number }) {
  const refresh = useMemo(() => new Map([['w1', version]]), [version]);
  captured = usePrGroups([], stateWorkspaces, refresh);
  return null;
}
function viewState() {
  const { groups, confirmedCwds } = captured!;
  const links = groups
    .flatMap((g) => g.links)
    .map((l) => {
      const a = l.activity;
      return `${l.sessionId}:${
        a?.verification?.status ??
        (a?.reviewDecision === null
          ? 'cleared'
          : (a?.reviewDecision ?? a?.checks ?? 'none'))
      }`;
    });
  return {
    confirmed: String(confirmedCwds.has('/w1')),
    links: links.join(','),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
it('merges partial binding snapshots, preserves uncovered links, and withholds confirmation until complete', async () => {
  load.mockReset();
  const at = '2026-12-21T10:00:00Z';
  const link = (sessionId: string, activity: object) => ({
    url: 'https://github.com/o/r/pull/1',
    kind: 'binding' as const,
    sessionId,
    activity: { observedAt: at, checks: 'passing', ...activity },
  });
  load
    .mockResolvedValueOnce({
      partial: false,
      links: [
        link('verify', {
          verification: { status: 'failed', updatedAt: at },
        }),
        link('bind', { reviewDecision: null }),
      ],
    })
    .mockResolvedValueOnce({
      partial: true,
      bindingsPartial: true,
      links: [],
    })
    .mockResolvedValueOnce({
      partial: false,
      links: [link('verify', { reviewDecision: 'approved' })],
    });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<Probe version={0} />));
    expect(viewState()).toEqual({
      confirmed: 'true',
      links: 'verify:failed,bind:cleared',
    });
    await act(async () => root.render(<Probe version={1} />));
    expect(viewState()).toEqual({
      confirmed: 'false',
      links: 'verify:failed,bind:cleared',
    });
    await act(async () => root.render(<Probe version={2} />));
    expect(viewState()).toEqual({
      confirmed: 'true',
      links: 'verify:approved',
    });
  } finally {
    act(() => root.unmount());
  }
});
it('drops removed binding links while retaining verify state on verify-only partial refreshes', async () => {
  load.mockReset();
  const at = '2026-12-21T10:00:00Z';
  const later = '2026-12-21T10:05:00Z';
  const link = (
    sessionId: string,
    kind: 'binding' | 'verify',
    activity: object,
  ) => ({
    url: 'https://github.com/o/r/pull/1',
    kind,
    sessionId,
    activity: { observedAt: at, ...activity },
  });
  load
    .mockResolvedValueOnce({
      partial: false,
      links: [
        link('verify', 'verify', {
          verification: { status: 'failed', updatedAt: at },
        }),
        link('bind', 'binding', { reviewDecision: null }),
      ],
    })
    .mockResolvedValueOnce({
      partial: true,
      linksPartial: true,
      bindingsPartial: false,
      links: [
        link('verify', 'verify', {
          observedAt: later,
          verification: { status: 'passed', updatedAt: later },
        }),
      ],
    });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<Probe version={0} />));
    expect(viewState()).toEqual({
      confirmed: 'true',
      links: 'verify:failed,bind:cleared',
    });
    await act(async () => root.render(<Probe version={1} />));
    expect(viewState()).toEqual({
      confirmed: 'false',
      links: 'verify:passed',
    });
  } finally {
    act(() => root.unmount());
  }
});

it('keeps raw observations separate from merged fields over partial refreshes', async () => {
  const link = {
    url: 'https://github.com/o/r/pull/1',
    kind: 'binding',
    sessionId: 'up',
  };
  const old = { observedAt: '2026-12-21T10:00:00Z', mergeable: 'conflicting' };
  const fresh = { observedAt: '2026-12-21T10:11:00Z', checks: 'passing' };
  load
    .mockReset()
    .mockResolvedValueOnce({ links: [{ ...link, activity: old }] })
    .mockResolvedValueOnce({
      links: [{ ...link, activity: fresh }],
      bindingsPartial: true,
    })
    .mockResolvedValueOnce({ links: [], bindingsPartial: true });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<Probe version={0} />));
    for (const version of [1, 2]) {
      await act(async () => root.render(<Probe version={version} />));
      const binding = captured!.groups[0]!.links[0]!;
      expect(binding.activity).toEqual({ ...old, ...fresh });
      expect(binding.observedActivity).toEqual(fresh);
    }
  } finally {
    act(() => root.unmount());
  }
});

it('keeps bounded observation history across partial and full refreshes', async () => {
  const link = {
    url: 'https://github.com/o/r/pull/1',
    kind: 'binding' as const,
    sessionId: 'up',
  };
  const oldConflict = {
    observedAt: '2026-12-21T10:00:00Z',
    mergeable: 'conflicting',
    headSha: 'a'.repeat(40),
  };
  const freshChecks = {
    observedAt: '2026-12-21T10:05:00Z',
    checks: 'passing',
    headSha: 'a'.repeat(40),
  };
  const laterChecks = {
    ...freshChecks,
    observedAt: '2026-12-21T10:06:00Z',
  };
  load
    .mockReset()
    .mockResolvedValueOnce({ links: [{ ...link, activity: oldConflict }] })
    .mockResolvedValueOnce({
      links: [{ ...link, activity: freshChecks }],
      bindingsPartial: true,
    })
    .mockResolvedValueOnce({
      links: [{ ...link, activity: laterChecks }],
    });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<Probe version={0} />));
    for (const version of [1, 2]) {
      await act(async () => root.render(<Probe version={version} />));
      const binding = captured!.groups[0]!.links[0]!;
      expect(binding.activityHistory?.length).toBeLessThanOrEqual(
        STACK_ACTIVITY_HISTORY_LIMIT,
      );
      expect(
        binding.activityHistory?.find(
          (entry) =>
            entry.observedAt === oldConflict.observedAt &&
            entry.mergeable === 'conflicting',
        ),
      ).toMatchObject(oldConflict);
    }
    expect(
      captured!.groups[0]!.links[0]!.activityHistory?.find(
        (entry) => entry.observedAt === laterChecks.observedAt,
      ),
    ).toMatchObject(laterChecks);
  } finally {
    act(() => root.unmount());
  }
});

it('refetches after a superseded refresh settles and never confirms the stale result as latest', async () => {
  load.mockReset();
  const at = '2026-12-21T10:00:00Z';
  const snapshot = (observedAt: string, reviewDecision: 'approved' | null) => ({
    partial: false,
    links: [
      {
        url: 'https://github.com/o/r/pull/1',
        kind: 'binding' as const,
        sessionId: 's',
        activity: { observedAt, checks: 'passing', reviewDecision },
      },
    ],
  });
  const stale = deferred<ReturnType<typeof snapshot>>();
  const catchUp = deferred<ReturnType<typeof snapshot>>();
  load
    .mockResolvedValueOnce(snapshot(at, 'approved'))
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(catchUp.promise);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<Probe version={0} />));
    expect(viewState().confirmed).toBe('true');
    await act(async () => root.render(<Probe version={1} />));
    expect(viewState().confirmed).toBe('false');
    await act(async () => root.render(<Probe version={2} />));
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => stale.resolve(snapshot(at, 'approved')));
    expect(load).toHaveBeenCalledTimes(3);
    expect(viewState().confirmed).toBe('false');
    await act(async () =>
      catchUp.resolve(snapshot('2026-12-21T10:05:00Z', null)),
    );
    expect(viewState()).toEqual({ confirmed: 'true', links: 's:cleared' });
  } finally {
    act(() => root.unmount());
  }
});
it('does not starve slow reads across refreshes, and drops results after a scope switch', async () => {
  load.mockReset();
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (...ids: string[]) =>
    act(async () => root.render(<View ids={ids} />));
  const snapshot = (pr: number) => ({
    links: [
      {
        url: `https://github.com/o/r/pull/${pr}`,
        kind: 'verify',
        sessionId: 'test',
      },
    ],
    partial: false,
  });
  let finish!: (value: ReturnType<typeof snapshot>) => void;
  load.mockImplementation(async (cwd: string) =>
    cwd === '/slow'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : snapshot(1),
  );
  try {
    await render('fast', 'slow');
    expect(container.textContent).toBe('github.com/o/r#1');
    await render('fast', 'slow');
    expect(load.mock.calls).toEqual([['/fast'], ['/slow'], ['/fast']]);
    await act(async () => finish(snapshot(2)));
    expect(container.textContent).toBe('github.com/o/r#2,github.com/o/r#1');
    await render('fast', 'slow');
    await render('fast');
    await act(async () => finish(snapshot(3)));
    expect(container.textContent).toBe('github.com/o/r#1');
  } finally {
    act(() => root.unmount());
  }
});
it('marks untrusted scopes partial, merges dotted ported hosts with baseUrl channels, and ignores invalid observedAt', async () => {
  load.mockReset();
  load.mockResolvedValue({
    partial: false,
    links: [
      {
        url: 'https://ghe.example.:8443/O/R/pull/7',
        kind: 'binding',
        role: 'review',
        sessionId: 's-bad-ts',
        activity: { observedAt: 'not-a-date', checks: 'failing' },
      },
      {
        url: 'https://ghe.example:8443/o/r/pull/7',
        kind: 'binding',
        role: 'fix',
        sessionId: 's-good-ts',
        activity: {
          observedAt: '2026-12-12T10:00:00Z',
          checks: 'passing',
          mergeable: 'mergeable',
          unresolvedReviewThreads: 1,
        },
      },
    ],
    journal: {
      events: [{ channel: 'ghe-bot', repository: 'o/r', thread: 'pr:7' }],
      channelLinkMeta: {
        'ghe-bot': {
          type: 'github',
          baseUrl: 'https://ghe.example:8443/api/v3',
        },
      },
    },
  });
  function Harness() {
    const workspaces = useMemo(
      () => [
        {
          id: 'trusted',
          cwd: '/trusted',
          trusted: true,
          primary: true,
          kind: 'ordinary' as const,
        },
        {
          id: 'untrusted',
          cwd: '/untrusted',
          trusted: false,
          primary: false,
          kind: 'ordinary' as const,
        },
      ],
      [],
    );
    const refresh = useMemo(() => new Map([['trusted', true]]), []);
    const { groups, partial } = usePrGroups([], workspaces, refresh);
    return (
      <I18nProvider language="en">
        <div data-partial={String(partial)}>
          {groups.map((group) => (
            <section key={group.key} data-group={group.key}>
              <PrLinkGroup group={group} onOpenSession={vi.fn()} />
            </section>
          ))}
        </div>
      </I18nProvider>
    );
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Harness />));
    expect(load.mock.calls).toEqual([['/trusted']]);
    expect(
      container.querySelector('[data-partial]')?.getAttribute('data-partial'),
    ).toBe('true');
    const sections = container.querySelectorAll('[data-group]');
    expect(sections).toHaveLength(1);
    expect(sections[0]!.getAttribute('data-group')).toBe(
      'ghe.example:8443/o/r#7',
    );
    expect(sections[0]!.textContent).toContain(
      'CI passing · Unresolved threads: 1 · Merge status: Mergeable',
    );
    expect(sections[0]!.textContent).toContain('ghe-bot · /trusted');
    expect(sections[0]!.querySelector('a')?.getAttribute('rel')).toBe(
      'noreferrer noopener',
    );
  } finally {
    act(() => root.unmount());
  }
});
it('localizes PrLinkGroup enums in zh-TW and hides Unknown header for watch-only cards (R1-3, R1-5, R1-22)', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    // Watch-only group (links: [], channels: empty) must NOT show "CI: Unknown".
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <PrLinkGroup
            group={{
              key: 'github.com/o/r#9',
              url: 'https://github.com/o/r/pull/9',
              rows: [],
              links: [],
              channels: new Set(),
            }}
            onOpenSession={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).not.toContain('CI: Unknown');
    expect(container.textContent).not.toContain('Recent Channels: Unknown');
    // Linked card in zh-TW renders localized check & mergeable labels (not raw English enums).
    await act(async () =>
      root.render(
        <I18nProvider language="zh-TW">
          <PrLinkGroup
            group={{
              key: 'github.com/o/r#9',
              url: 'https://github.com/o/r/pull/9',
              rows: [],
              links: [
                {
                  url: 'https://github.com/o/r/pull/9',
                  kind: 'binding',
                  role: 'fix',
                  sessionId: 's1',
                  cwd: '/repo',
                  activity: {
                    observedAt: '2026-12-12T10:00:00Z',
                    checks: 'failing',
                    mergeable: 'conflicting',
                    unresolvedReviewThreads: 2,
                  },
                },
              ],
              channels: new Set(),
            }}
            onOpenSession={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('有衝突');
    expect(container.textContent).not.toContain('failing');
    expect(container.textContent).not.toContain('conflicting');
  } finally {
    act(() => root.unmount());
  }
});
it('localizes every bound role enum, including review, instead of printing it raw', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    for (const [role, label] of [
      ['review', '评审'],
      ['verify', '验证'],
      ['fix', '自动修复'],
    ] as const) {
      await act(async () =>
        root.render(
          <I18nProvider language="zh-CN">
            <PrLinkGroup
              group={{
                key: 'github.com/o/r#9',
                url: 'https://github.com/o/r/pull/9',
                rows: [],
                links: [
                  {
                    url: 'https://github.com/o/r/pull/9',
                    kind: 'binding',
                    role,
                    sessionId: 's1',
                    cwd: '/repo',
                  },
                ],
                channels: new Set(),
              }}
              onOpenSession={vi.fn()}
            />
          </I18nProvider>,
        ),
      );
      expect(container.textContent).toContain(`已绑定 · ${label}`);
      expect(container.textContent).not.toContain(role);
    }
    // A role the daemon adds later still prints its own name, not undefined.
    await act(async () =>
      root.render(
        <I18nProvider language="zh-CN">
          <PrLinkGroup
            group={{
              key: 'github.com/o/r#9',
              url: 'https://github.com/o/r/pull/9',
              rows: [],
              links: [
                {
                  url: 'https://github.com/o/r/pull/9',
                  kind: 'binding',
                  role: 'triage' as never,
                  sessionId: 's1',
                  cwd: '/repo',
                },
              ],
              channels: new Set(),
            }}
            onOpenSession={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('已绑定 · triage');
    expect(container.textContent).not.toContain('undefined');
  } finally {
    act(() => root.unmount());
  }
});
it('renders the unlinked state, runs the lifecycle action, and localizes a stale-revision conflict', async () => {
  const { PrLifecycleControls } = await import('./PrLifecycleControls');
  const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
  const task: DaemonScheduledTask = {
    id: 't1',
    name: null,
    cron: '*/2 * * * *',
    prompt: 'tick',
    recurring: true,
    enabled: true,
    createdAt: 1,
    lastFiredAt: null,
    nextRunAt: null,
    sessionId: 's1',
    runs: [],
    lifecycle: { role: 'verify', repo: 'o/r', pr: 7, revision: 'r1' },
  };
  const onError = vi.fn();
  const reload = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = () =>
    act(async () =>
      root.render(
        <I18nProvider language="zh-CN">
          <PrLifecycleControls
            task={task}
            workspaceId="w1"
            reload={reload}
            onError={onError}
          />
        </I18nProvider>,
      ),
    );
  try {
    changeLifecycle.mockReset();
    changeLifecycle.mockResolvedValue(undefined);
    await render();
    expect(container.textContent).toContain('未关联');
    const link = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.startsWith('关联任务'),
    );
    expect(link).toBeDefined();
    await act(async () => link!.click());
    expect(changeLifecycle.mock.calls).toEqual([[task, 'link', 'w1']]);
    expect(onError).not.toHaveBeenCalled();
    changeLifecycle.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'Watch ownership or schedule changed. Refresh the watch.',
          code: 'pr_lifecycle_stale_revision',
        },
        'Watch ownership or schedule changed. Refresh the watch.',
      ),
    );
    await act(async () => link!.click());
    expect(onError.mock.calls).toHaveLength(1);
    expect((onError.mock.calls[0]![0] as Error).message).toBe(
      '任务状态已变更，请刷新后重试。',
    );
    // The same status also means the live owner is gone: that is different
    // guidance and must keep the daemon's own text.
    changeLifecycle.mockRejectedValue(
      new DaemonHttpError(
        409,
        { error: 'Live watch owner unavailable' },
        'Live watch owner unavailable',
      ),
    );
    await act(async () => link!.click());
    expect((onError.mock.calls[1]![0] as Error).message).toBe(
      'Live watch owner unavailable',
    );
    changeLifecycle.mockRejectedValue(new Error('daemon exploded'));
    await act(async () => link!.click());
    expect((onError.mock.calls[2]![0] as Error).message).toBe(
      'daemon exploded',
    );
  } finally {
    act(() => root.unmount());
  }
});
it('groups once per snapshot instead of rescanning the journal on every render', async () => {
  load.mockReset();
  journalUrl.mockReset();
  load.mockResolvedValue({
    links: [
      {
        url: 'https://github.com/o/r/pull/5',
        kind: 'verify',
        sessionId: 's1',
      },
    ],
    partial: false,
    journal: {
      events: [{ channel: 'gh', thread: 'pr:5', repository: 'o/r' }],
      channelLinkMeta: { gh: { type: 'github' } },
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoView />));
    expect(container.textContent).toBe('github.com/o/r#5:gh · /w1');
    expect(journalUrl.mock.calls.length).toBe(1);
    await act(async () => container.querySelector('button')!.click());
    expect(container.textContent).toBe('github.com/o/r#5:gh · /w1');
    expect(journalUrl.mock.calls.length).toBe(1);
  } finally {
    act(() => root.unmount());
  }
});
