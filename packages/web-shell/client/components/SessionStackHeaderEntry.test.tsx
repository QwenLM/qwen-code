// @vitest-environment jsdom
import { act } from 'react';
import { fireEvent } from '@testing-library/dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store';
import { SessionStackHeaderEntry } from './SessionStackHeaderEntry';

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

async function seedCatalog(client: DaemonClient): Promise<void> {
  await getSessionCatalogStore(client).loadOnce(
    { routeKind: 'legacy', workspaceCwd: '/w', options: { pageSize: 200 } },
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

  it('offers every upstream when a session has multiple upstreams', async () => {
    const client = stackedClient([
      makeSession('a', { prs: [pr(101, 'feat/a')] }),
      makeSession('b', { prs: [pr(102, 'feat/b')] }),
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
    expect(pill?.textContent).toBe('3/3');
    const label = 'Stack 3/3 · Choose an upstream session';
    expect(pill?.getAttribute('aria-label')).toBe(label);
    expect(pill?.title).toBe(label);
    await act(async () => {
      fireEvent(
        pill!,
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    expect(onOpen).not.toHaveBeenCalled();
    const items = [...document.querySelectorAll('[role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual(['#101', '#102']);
    act(() => (items[1] as HTMLElement).click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(onOpen).toHaveBeenCalledWith('b', '/w', undefined);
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
    await act(async () => {
      fireEvent.keyDown(view.querySelector('button')!, { key: 'Enter' });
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
    expect(pill?.getAttribute('title')).toBe('Stack 2/2');
    expect(
      view.querySelector('[data-testid="chat-header-session-stack"]'),
    ).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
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
    expect(pill?.getAttribute('title')).toBe('Stack 1/2');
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
