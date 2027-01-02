// @vitest-environment jsdom
import { act } from 'react';
import { fireEvent, getByRole } from '@testing-library/dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store';
import {
  acknowledgePrAttention,
  ensurePrAttentionBaseline,
  resetPrAttentionAckForTests,
} from '../utils/prAttention';
import { SessionStackHeaderEntry } from './SessionStackHeaderEntry';
import prStyles from './SessionPrStateIcon.module.css';

function makeSession(
  sessionId: string,
  patch: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/w',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    displayName: sessionId,
    ...patch,
  };
}

const pr = (number: number, head: string, base?: string) => ({
  number,
  url: `https://github.com/o/r/pull/${number}`,
  headRefName: head,
  ...(base ? { baseRefName: base } : {}),
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  resetPrAttentionAckForTests();
  root = null;
  container?.remove();
  container = null;
});

function mount(element: React.ReactElement): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{element}</I18nProvider>);
  });
  return container;
}

async function seedCatalog(client: DaemonClient, workspaceCwd = '/w') {
  await getSessionCatalogStore(client).loadOnce(
    { routeKind: 'legacy', workspaceCwd, options: { pageSize: 200 } },
    { fresh: true },
  );
}

const stackedClient = (sessions: DaemonSessionSummary[]) =>
  ({
    listWorkspaceSessionsPage: vi.fn(async () => ({ sessions })),
  }) as unknown as DaemonClient;

const TRUSTED = [{ cwd: '/w', trusted: true }];

describe('SessionStackHeaderEntry', () => {
  it('shows the position and jumps to the upstream session', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ]);
    await seedCatalog(client);
    const onOpen = vi.fn();

    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={onOpen}
      />,
    );

    const pill = view.querySelector<HTMLButtonElement>(
      '[data-testid="chat-header-session-stack"]',
    );
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toBe('2/2');
    expect(pill?.getAttribute('aria-label')).toBe(
      'Stack 2/2 · Open upstream session: #101',
    );
    act(() => pill?.click());
    // The jump is wrapped so a rejected load reaches onError, which defers the
    // call to a microtask — the same wrapper the parent breadcrumb uses.
    await act(async () => {
      await Promise.resolve();
    });
    expect(onOpen).toHaveBeenCalledWith('a', '/w', undefined);
  });

  it('shows a single upstream blocker until recovery and keeps the direct jump', async () => {
    const upstream = (checks: 'failing' | 'passing') =>
      makeSession('a', {
        prs: [
          {
            ...pr(101, 'feat/a'),
            state: 'open',
            activity: { observedAt: '2026-01-01T00:00:00Z', checks },
          },
        ],
      });
    const sessions = [
      upstream('failing'),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ];
    const client = stackedClient(sessions);
    await seedCatalog(client);
    const onOpen = vi.fn();
    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={onOpen}
      />,
    );
    const pill = getByRole(view, 'button', {
      name: 'Stack 2/2 · Open upstream session: #101 · Checks failing',
      description: '',
    });
    expect(
      pill.querySelector('[data-web-shell-stack-blocker="ci"]'),
    ).not.toBeNull();
    await act(async () => pill.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith('a', '/w', undefined);

    sessions[0] = upstream('passing');
    await act(async () => seedCatalog(client));
    expect(pill.querySelector('[data-web-shell-stack-blocker]')).toBeNull();
    expect(pill.getAttribute('aria-label')).not.toContain('Checks failing');
  });

  it('offers every upstream when a session has multiple upstreams', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [{ ...pr(101, 'feat/a'), state: 'merged' }] }),
      makeSession('b', {
        prs: [
          {
            ...pr(102, 'feat/b'),
            state: 'open',
            activity: { observedAt: '2026-01-01T00:00:00Z', checks: 'failing' },
          },
        ],
      }),
      makeSession('c', {
        dependsOnSessionIds: ['b', 'a'],
        prs: [pr(103, 'feat/c')],
      }),
    ]);
    await seedCatalog(client);
    const onOpen = vi.fn();

    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="c"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={onOpen}
      />,
    );

    const pill = view.querySelector<HTMLButtonElement>(
      '[data-testid="chat-header-session-stack"]',
    );
    expect(pill?.textContent).toBe('2/2');
    expect(pill!.querySelector('[data-web-shell-stack-blocker]')).toBeNull();
    const label =
      'Stack 2/2 · Choose an upstream session · #101 · Merged, #102 · Checks failing';
    expect(getByRole(view, 'button', { name: label, description: '' })).toBe(
      pill,
    );
    await act(async () => {
      fireEvent(
        pill!,
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    expect(onOpen).not.toHaveBeenCalled();
    const items = [...document.querySelectorAll('[role="menuitem"]')];
    expect(items.map((item) => item.getAttribute('aria-label'))).toEqual([
      '#101 · Merged',
      '#102 · Checks failing',
    ]);
    expect(items.every((item) => !item.hasAttribute('title'))).toBe(true);
    expect(items.map((item) => item.textContent)).toEqual([
      '#101Merged',
      '#102Checks failing',
    ]);
    expect(
      items[0]!
        .querySelector('svg')
        ?.classList.contains(prStyles.sessionPrStateMerged),
    ).toBe(true);
    expect(
      items[1]!
        .querySelector('svg')
        ?.classList.contains(prStyles.sessionPrStateOpen),
    ).toBe(true);
    act(() => (items[1] as HTMLElement).click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(onOpen).toHaveBeenCalledWith('b', '/w', undefined);
  });

  it('keeps every upstream in the trigger when a comment is acknowledged with the menu open', async () => {
    const delivery = { ...pr(102, 'feat/b'), state: 'open' as const };
    const observedAt = '2026-12-14T10:00:00Z';
    ensurePrAttentionBaseline('b', {
      ...delivery,
      activity: { observedAt, commentsObservedAt: observedAt },
    });
    const updated = {
      ...delivery,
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
    const client = stackedClient([
      makeSession('a', { prs: [{ ...pr(101, 'feat/a'), state: 'merged' }] }),
      makeSession('b', { prs: [updated] }),
      makeSession('c', { dependsOnSessionIds: ['a', 'b'] }),
    ]);
    await seedCatalog(client);
    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="c"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn()}
      />,
    );
    const trigger = getByRole(view, 'button', { name: /#102 · New comment/ });
    await act(async () => {
      fireEvent.keyDown(trigger, { key: 'Enter' });
    });
    const menu = getByRole(document.body, 'menu');
    expect(menu.textContent).toContain('New comment');
    act(() => acknowledgePrAttention('b', updated));
    expect(menu.isConnected).toBe(true);
    expect(menu.textContent).not.toContain('New comment');
    expect(getByRole(menu, 'menuitem', { name: '#102' }).textContent).toBe(
      '#102',
    );
    expect(trigger.getAttribute('aria-label')).toBe(
      'Stack 2/2 · Choose an upstream session · #101 · Merged, #102',
    );
  });

  it('distinguishes matching names and reports a failed menu jump', async () => {
    const client = stackedClient([
      makeSession('a', { displayName: 'API' }),
      makeSession('b', { displayName: 'API' }),
      makeSession('c', { dependsOnSessionIds: ['a', 'b'] }),
    ]);
    await seedCatalog(client);
    const failure = new Error('Session unavailable');
    const onError = vi.fn();
    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="c"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn().mockRejectedValue(failure)}
        onError={onError}
      />,
    );
    const trigger = getByRole(view, 'button', {
      name: 'Stack 2/2 · Choose an upstream session · API (a), API (b)',
    });
    await act(async () => {
      fireEvent.keyDown(trigger, { key: 'Enter' });
    });
    const items = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    expect(items.map((item) => item.textContent)).toEqual([
      'API (a)',
      'API (b)',
    ]);
    await act(async () => {
      items[0]!.click();
    });
    expect(onError).toHaveBeenCalledWith(failure);
  });

  it('keeps multiple upstreams read-only in an untrusted workspace', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b')] }),
      makeSession('c', {
        dependsOnSessionIds: ['b', 'a'],
        prs: [pr(103, 'feat/c')],
      }),
    ]);
    await seedCatalog(client);

    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="c"
        workspaceCwd="/w"
        ordinaryWorkspaces={[{ cwd: '/w', trusted: false }]}
        onOpen={vi.fn()}
      />,
    );

    expect(
      view.querySelector('[data-testid="chat-header-session-stack-readonly"]'),
    ).not.toBeNull();
    expect(
      view.querySelector('[data-testid="chat-header-session-stack"]'),
    ).toBeNull();
  });

  it('clears the pill when an upstream is marked deleted', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ]);
    await seedCatalog(client);
    const store = getSessionCatalogStore(client);
    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn()}
      />,
    );
    expect(view.textContent).toBe('2/2');

    act(() => {
      store.markSessionsDeleted(['a'], '/w');
    });
    expect(view.textContent).toBe('');
  });

  it('clears the pill after a background invalidateWorkspace without waiting for a fetch', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ]);
    await seedCatalog(client);
    const store = getSessionCatalogStore(client);
    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn()}
      />,
    );
    expect(view.textContent).toBe('2/2');

    act(() => {
      store.invalidateWorkspace('/w', { background: true });
    });
    expect(view.textContent).toBe('');
  });

  it('keeps the last-known-good pill during a failed refresh of the only listing', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          makeSession('a', { prs: [pr(101, 'feat/a')] }),
          makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
        ],
      })
      .mockRejectedValueOnce(new Error('offline'));
    const client = {
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient;
    await seedCatalog(client);
    const store = getSessionCatalogStore(client);
    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn()}
      />,
    );
    expect(view.textContent).toBe('2/2');

    await act(async () => {
      await expect(
        store.refresh({
          routeKind: 'legacy',
          workspaceCwd: '/w',
          options: { pageSize: 200 },
        }),
      ).rejects.toThrow('offline');
    });
    expect(view.textContent).toBe('2/2');
  });

  it('clears the pill when an unsubscribed cached page is evicted after retention expiry', async () => {
    vi.useFakeTimers();
    try {
      const client = stackedClient([
        makeSession('a', { prs: [pr(101, 'feat/a')] }),
        makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
      ]);
      await seedCatalog(client);
      const view = mount(
        <SessionStackHeaderEntry
          enabled
          client={client}
          sessionId="b"
          workspaceCwd="/w"
          ordinaryWorkspaces={TRUSTED}
          onOpen={vi.fn()}
        />,
      );
      expect(view.textContent).toBe('2/2');

      act(() => {
        vi.advanceTimersByTime(31_000);
      });
      expect(view.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('distinguishes upstream ids that share the first 8 characters in the same name group', async () => {
    const client = stackedClient([
      makeSession('00000000-0000-4000-8000-000000000001', {
        displayName: 'API',
      }),
      makeSession('00000000-0000-4000-8000-000000000002', {
        displayName: 'API',
      }),
      makeSession('c', {
        dependsOnSessionIds: [
          '00000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000002',
        ],
      }),
    ]);
    await seedCatalog(client);
    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="c"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn()}
      />,
    );
    await act(async () => {
      fireEvent.keyDown(view.querySelector('button')!, { key: 'Enter' });
    });
    const texts = [...document.querySelectorAll('[role="menuitem"]')].map(
      (el) => el.textContent,
    );
    expect(texts.length).toBe(2);
    expect(texts[0]).not.toBe(texts[1]);
  });

  it('appends short IDs when labels collide after whitespace collapsing', async () => {
    const client = stackedClient([
      makeSession('a', { displayName: 'Fix  auth' }),
      makeSession('b', { displayName: 'Fix\u00a0auth' }),
      makeSession('c', { dependsOnSessionIds: ['a', 'b'] }),
    ]);
    await seedCatalog(client);
    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="c"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn()}
      />,
    );
    await act(async () => {
      fireEvent.keyDown(view.querySelector('button')!, { key: 'Enter' });
    });
    const items = [...document.querySelectorAll('[role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual([
      'Fix auth (a)',
      'Fix auth (b)',
    ]);
  });

  it('keeps trailing-slash untrusted workspace spellings read-only', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ]);
    await seedCatalog(client);
    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={[{ cwd: '/w/', trusted: false }]}
        onOpen={vi.fn()}
      />,
    );
    const readonly = view.querySelector(
      '[data-testid="chat-header-session-stack-readonly"]',
    );
    expect(readonly).not.toBeNull();
    expect(readonly?.getAttribute('aria-label')).toContain('2/2');
  });

  it('renders nothing when the session is not stacked', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a', 'main')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'main')] }),
    ]);
    await seedCatalog(client);

    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn()}
      />,
    );

    expect(view.textContent).toBe('');
  });

  it('renders nothing when disabled', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ]);
    await seedCatalog(client);

    const view = mount(
      <SessionStackHeaderEntry
        enabled={false}
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn()}
      />,
    );

    expect(view.textContent).toBe('');
  });

  it('keeps the position read-only in an untrusted workspace', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ]);
    await seedCatalog(client);
    const onOpen = vi.fn();

    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={[{ cwd: '/w', trusted: false }]}
        onOpen={onOpen}
      />,
    );

    const pill = view.querySelector(
      '[data-testid="chat-header-session-stack-readonly"]',
    );
    expect(pill).not.toBeNull();
    expect(pill?.tagName).toBe('SPAN');
    expect(pill?.querySelector('[title="Stack 2/2"]')).not.toBeNull();
    expect(
      view.querySelector('[data-testid="chat-header-session-stack"]'),
    ).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it.each(['/w', '/w/', 'C:\\repo'])(
    'removes a missing upstream under the original workspace key %s',
    async (workspaceCwd) => {
      const client = stackedClient([
        makeSession('a', { workspaceCwd }),
        makeSession('b', { workspaceCwd, dependsOnSessionIds: ['a'] }),
      ]);
      await seedCatalog(client, workspaceCwd);
      const missing = { status: 404, body: { code: 'session_not_found' } };
      const onOpen = vi.fn().mockRejectedValue(missing);
      const onError = vi.fn();
      const view = mount(
        <SessionStackHeaderEntry
          enabled
          client={client}
          sessionId="b"
          workspaceCwd={workspaceCwd}
          ordinaryWorkspaces={[{ cwd: workspaceCwd, trusted: true }]}
          onOpen={onOpen}
          onError={onError}
        />,
      );

      await act(async () => view.querySelector('button')!.click());
      expect(onOpen).toHaveBeenCalledWith('a', workspaceCwd, undefined);
      expect(onError).toHaveBeenCalledWith(missing);
      expect(view.textContent).toBe('');
    },
  );

  it('keeps a non-missing failed upstream in the cached stack', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ]);
    await seedCatalog(client);
    const onError = vi.fn();
    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn().mockRejectedValue(new Error('HTTP 500'))}
        onError={onError}
      />,
    );

    await act(async () => {
      (view.querySelector('button') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(view.textContent).toBe('2/2');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('shows a read-only position at the bottom of a stack', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ]);
    await seedCatalog(client);

    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="a"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn()}
      />,
    );

    const pill = view.querySelector(
      '[data-testid="chat-header-session-stack-readonly"]',
    );
    expect(pill?.textContent).toBe('1/2');
    expect(pill?.getAttribute('role')).toBe('img');
    expect(getByRole(view, 'img', { name: 'Stack 1/2', description: '' })).toBe(
      pill,
    );
    expect(pill?.querySelector('[title="Stack 1/2"]')).not.toBeNull();
  });

  it('follows a catalog refresh without remounting', async () => {
    let sessions = [makeSession('b', { prs: [pr(102, 'feat/b', 'main')] })];
    const client = {
      listWorkspaceSessionsPage: vi.fn(async () => ({ sessions })),
    } as unknown as DaemonClient;
    await seedCatalog(client);

    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={vi.fn()}
      />,
    );
    expect(view.textContent).toBe('');

    sessions = [
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ];
    await act(async () => {
      await getSessionCatalogStore(client).loadOnce(
        { routeKind: 'legacy', workspaceCwd: '/w', options: { pageSize: 200 } },
        { fresh: true },
      );
    });

    expect(
      view.querySelector('[data-testid="chat-header-session-stack"]')
        ?.textContent,
    ).toBe('2/2');
  });

  it('reports a failed jump instead of dropping the rejection', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b', 'feat/a')] }),
    ]);
    await seedCatalog(client);
    const failure = new Error('session vanished');
    const onOpen = vi.fn(async () => {
      throw failure;
    });
    const onError = vi.fn();

    const view = mount(
      <SessionStackHeaderEntry
        enabled
        client={client}
        sessionId="b"
        workspaceCwd="/w"
        ordinaryWorkspaces={TRUSTED}
        onOpen={onOpen}
        onError={onError}
      />,
    );
    const pill = view.querySelector<HTMLButtonElement>(
      '[data-testid="chat-header-session-stack"]',
    );
    await act(async () => {
      pill?.click();
      await Promise.resolve();
    });

    expect(onOpen).toHaveBeenCalledWith('a', '/w', undefined);
    expect(onError).toHaveBeenCalledWith(failure);
  });
});
