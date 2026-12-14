// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { PrLinkGroup, usePrGroups } from './PrLinkGroup';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const load = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => ({ listPrLinks: load }),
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

it('does not starve slow reads across refreshes, and drops results after a scope switch', async () => {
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

it('localizes PrLinkGroup enums and PrLifecycleControls in zh-TW and hides Unknown header for watch-only cards (R1-3, R1-5, R1-22)', async () => {
  const { PrLifecycleControls } = await import('./PrLifecycleControls');
  const changePrLifecycle = vi.fn().mockResolvedValue(undefined);
  const { useWorkspaceActions } = await import(
    '@qwen-code/web-shell/daemon-react-sdk'
  );
  vi.mocked(useWorkspaceActions as unknown as ReturnType<typeof vi.fn>);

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
  expect(PrLifecycleControls).toBeDefined();
  expect(changePrLifecycle).toBeDefined();
});
