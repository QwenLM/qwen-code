// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider, getTranslator } from '../../i18n';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  SessionTreeCountBadge,
  SessionTreeToggleButton,
  canOpenParentWorkspace,
  resolveHeaderParentSession,
  useHeaderParentSession,
  useParentSessionDetails,
} from './SessionTreeControls';
import { useSessionTree } from './useSessionTree';
import {
  readSessionTreeExpanded,
  writeSessionTreeExpanded,
} from './sessionTree';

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

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  window.localStorage.clear();
});

function mount(element: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{element}</I18nProvider>);
  });
  return container;
}

describe('useSessionTree active child auto-expansion', () => {
  const sessions = [
    makeSession('parent', { displayName: 'Parent' }),
    makeSession('child', { displayName: 'Child', parentSessionId: 'parent' }),
    makeSession('other', { displayName: 'Other' }),
  ];

  function Harness({ activeSessionId }: { activeSessionId?: string }) {
    const tree = useSessionTree('ws-1', sessions, false, { activeSessionId });
    const rows = tree.buildRows(sessions);
    return (
      <div>
        {rows.map((row) => {
          const opts = tree.renderOptions(row);
          return (
            <div
              key={row.session.sessionId}
              data-row={row.session.sessionId}
              data-depth={row.depth}
            >
              <SessionTreeToggleButton tree={opts} className="toggle" />
              <SessionTreeCountBadge
                tree={opts}
                className="badge"
                dotClassName="dot"
              />
            </div>
          );
        })}
      </div>
    );
  }

  it('auto-expands the active child parent without writing storage and still lets manual collapse work', () => {
    mount(<Harness activeSessionId="child" />);

    expect(container!.querySelector('[data-row="child"]')).not.toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);

    const toggle = container!.querySelector<HTMLButtonElement>('.toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    // Manual collapse while staying on the same child holds immediately.
    act(() => toggle.click());
    expect(container!.querySelector('[data-row="child"]')).toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);

    // Re-opening persists the explicit user toggle.
    act(() => container!.querySelector<HTMLButtonElement>('.toggle')!.click());
    expect(container!.querySelector('[data-row="child"]')).not.toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual(['parent']);
  });

  it('re-expands when navigating away and back to the child after manual collapse', () => {
    mount(<Harness activeSessionId="child" />);
    act(() => container!.querySelector<HTMLButtonElement>('.toggle')!.click());
    expect(container!.querySelector('[data-row="child"]')).toBeNull();

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <Harness activeSessionId="other" />
        </I18nProvider>,
      );
    });
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <Harness activeSessionId="child" />
        </I18nProvider>,
      );
    });
    expect(container!.querySelector('[data-row="child"]')).not.toBeNull();
  });

  it('collapses a stored-expanded parent when toggled while viewing its child', () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    mount(<Harness activeSessionId="child" />);
    expect(container!.querySelector('[data-row="child"]')).not.toBeNull();

    act(() => container!.querySelector<HTMLButtonElement>('.toggle')!.click());
    expect(container!.querySelector('[data-row="child"]')).toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);
  });
});

describe('resolveHeaderParentSession', () => {
  const t = getTranslator('en');

  async function seedCatalog(
    client: DaemonClient,
    workspaceCwd: string,
    sessions: DaemonSessionSummary[],
  ) {
    await getSessionCatalogStore(client).loadOnce(
      { routeKind: 'legacy', workspaceCwd, options: { pageSize: 200 } },
      { fresh: true },
    );
    return sessions;
  }

  it('resolves parent across cached workspaces and respects trust and locked workspace guards', async () => {
    const parent = makeSession('parent-a', {
      workspaceCwd: '/ws-a',
      displayName: 'Workspace A Parent',
      artifactCount: 3,
    });
    const child = makeSession('child-b', {
      workspaceCwd: '/ws-b',
      parentSessionId: 'parent-a',
      displayName: 'Child in B',
    });
    const client = {
      listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
        sessions: cwd === '/ws-a' ? [parent] : [child],
      })),
    } as unknown as DaemonClient;

    await seedCatalog(client, '/ws-a', [parent]);
    await seedCatalog(client, '/ws-b', [child]);

    const onOpen = vi.fn();
    const resolved = resolveHeaderParentSession({
      enabled: true,
      sessionId: 'child-b',
      sessionContextKind: undefined,
      currentSessionSummary: child,
      workspaceCwd: '/ws-b',
      client,
      lockedWorkspaceCwd: undefined,
      ordinaryWorkspaces: [
        { cwd: '/ws-a', trusted: true },
        { cwd: '/ws-b', trusted: true },
      ],
      t,
      onOpen,
    });
    expect(resolved?.label).toBe('Workspace A Parent');
    resolved?.onOpen();
    expect(onOpen).toHaveBeenCalledWith('parent-a', '/ws-a', 3);

    // Locked workspace must block jumping to a parent in another workspace.
    expect(
      resolveHeaderParentSession({
        enabled: true,
        sessionId: 'child-b',
        sessionContextKind: undefined,
        currentSessionSummary: child,
        workspaceCwd: '/ws-b',
        client,
        lockedWorkspaceCwd: '/ws-b',
        ordinaryWorkspaces: [
          { cwd: '/ws-a', trusted: true },
          { cwd: '/ws-b', trusted: true },
        ],
        t,
        onOpen,
      }),
    ).toBeUndefined();

    // Untrusted parent workspace must block direct header navigation.
    expect(
      resolveHeaderParentSession({
        enabled: true,
        sessionId: 'child-b',
        sessionContextKind: undefined,
        currentSessionSummary: child,
        workspaceCwd: '/ws-b',
        client,
        lockedWorkspaceCwd: undefined,
        ordinaryWorkspaces: [
          { cwd: '/ws-a', trusted: false },
          { cwd: '/ws-b', trusted: true },
        ],
        t,
        onOpen,
      }),
    ).toBeUndefined();

    // Standalone and live contexts never render a workspace parent breadcrumb.
    expect(
      resolveHeaderParentSession({
        enabled: true,
        sessionId: 'child-b',
        sessionContextKind: 'standalone',
        currentSessionSummary: child,
        workspaceCwd: '/ws-b',
        client,
        lockedWorkspaceCwd: undefined,
        ordinaryWorkspaces: [{ cwd: '/ws-a', trusted: true }],
        t,
        onOpen,
      }),
    ).toBeUndefined();
  });

  it('falls back to a generic parent label when the parent is outside cached catalogs', () => {
    const child = makeSession('child', {
      workspaceCwd: '/ws-a',
      parentSessionId: 'uncached-parent',
    });
    const onOpen = vi.fn();
    const resolved = resolveHeaderParentSession({
      enabled: true,
      sessionId: 'child',
      sessionContextKind: undefined,
      currentSessionSummary: child,
      workspaceCwd: '/ws-a',
      client: undefined,
      lockedWorkspaceCwd: undefined,
      ordinaryWorkspaces: [{ cwd: '/ws-a', trusted: true }],
      t,
      onOpen,
    });
    expect(resolved?.label).toBe('Parent session');
    resolved?.onOpen();
    expect(onOpen).toHaveBeenCalledWith('uncached-parent', '/ws-a', undefined);
  });

  it('ignores a stale currentSessionSummary belonging to a previous session id', () => {
    const previousChild = makeSession('prev-child', {
      workspaceCwd: '/ws-a',
      parentSessionId: 'prev-parent',
    });
    expect(
      resolveHeaderParentSession({
        enabled: true,
        sessionId: 'new-root-session',
        sessionContextKind: undefined,
        currentSessionSummary: previousChild,
        workspaceCwd: '/ws-a',
        client: undefined,
        lockedWorkspaceCwd: undefined,
        ordinaryWorkspaces: [{ cwd: '/ws-a', trusted: true }],
        t,
        onOpen: vi.fn(),
      }),
    ).toBeUndefined();
  });

  it('refuses an unadvertised parent workspace that is not the current one', () => {
    const child = makeSession('child', {
      workspaceCwd: '/ws-a',
      parentSessionId: 'parent-elsewhere',
    });
    const client = {
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: [
          makeSession('parent-elsewhere', {
            workspaceCwd: '/ws-unknown',
            displayName: 'Unknown workspace parent',
          }),
        ],
      })),
    } as unknown as DaemonClient;
    return getSessionCatalogStore(client)
      .loadOnce(
        {
          routeKind: 'legacy',
          workspaceCwd: '/ws-unknown',
          options: { pageSize: 200 },
        },
        { fresh: true },
      )
      .then(() => {
        expect(
          resolveHeaderParentSession({
            enabled: true,
            sessionId: 'child',
            sessionContextKind: undefined,
            currentSessionSummary: child,
            workspaceCwd: '/ws-a',
            client,
            lockedWorkspaceCwd: undefined,
            // /ws-unknown is absent from the advertised catalog.
            ordinaryWorkspaces: [{ cwd: '/ws-a', trusted: true }],
            t,
            onOpen: vi.fn(),
          }),
        ).toBeUndefined();
      });
  });

  it('still resolves a parent in the current workspace when no catalog is advertised', () => {
    // Negative control for the unadvertised-workspace guard: a catalog-less
    // primary workspace must keep its parent breadcrumb.
    const child = makeSession('child', {
      workspaceCwd: '/ws-a',
      parentSessionId: 'parent-local',
    });
    const onOpen = vi.fn();
    const resolved = resolveHeaderParentSession({
      enabled: true,
      sessionId: 'child',
      sessionContextKind: undefined,
      currentSessionSummary: child,
      workspaceCwd: '/ws-a',
      client: undefined,
      lockedWorkspaceCwd: undefined,
      ordinaryWorkspaces: [],
      t,
      onOpen,
    });
    expect(resolved?.label).toBe('Parent session');
    resolved?.onOpen();
    expect(onOpen).toHaveBeenCalledWith('parent-local', '/ws-a', undefined);
  });
});

describe('canOpenParentWorkspace', () => {
  const base = {
    targetCwd: '/ws-a',
    lockedWorkspaceCwd: undefined,
    currentWorkspaceCwd: '/ws-a',
  };

  it('allows known trusted scopes and refuses untrusted ones', () => {
    for (const kind of ['primary', 'locked', 'restricted']) {
      expect(canOpenParentWorkspace({ ...base, kind })).toBe(true);
    }
    expect(canOpenParentWorkspace({ ...base, kind: 'untrusted' })).toBe(false);
  });

  it('refuses an unknown workspace unless it is the current one', () => {
    expect(
      canOpenParentWorkspace({
        ...base,
        kind: 'unknown',
        targetCwd: '/ws-unknown',
      }),
    ).toBe(false);
    expect(canOpenParentWorkspace({ ...base, kind: 'unknown' })).toBe(true);
  });

  it('refuses every cross-workspace target while the sidebar is locked', () => {
    for (const kind of ['primary', 'locked', 'restricted', 'unknown']) {
      expect(
        canOpenParentWorkspace({
          ...base,
          kind,
          targetCwd: '/ws-b',
          lockedWorkspaceCwd: '/ws-a',
        }),
      ).toBe(false);
    }
    // The locked workspace itself stays navigable.
    expect(
      canOpenParentWorkspace({
        ...base,
        kind: 'locked',
        lockedWorkspaceCwd: '/ws-a',
      }),
    ).toBe(true);
  });

  it('refuses a missing target cwd', () => {
    expect(
      canOpenParentWorkspace({
        ...base,
        kind: 'primary',
        targetCwd: undefined,
      }),
    ).toBe(false);
  });
});

describe('useParentSessionDetails workspace boundary', () => {
  function DetailsHarness({
    lockedWorkspaceCwd,
    parentCwd,
    kind,
    onOpenSession,
  }: {
    lockedWorkspaceCwd: string | undefined;
    parentCwd: string;
    kind: string;
    onOpenSession: (
      sessionId: string,
      workspaceCwd: string | undefined,
      artifactCount?: number,
    ) => void;
  }) {
    const getParent = useParentSessionDetails({
      client: undefined,
      knownSessions: [
        makeSession('parent', {
          workspaceCwd: parentCwd,
          displayName: 'Parent task',
        }),
      ],
      resolveWorkspaceScope: (session) =>
        session.workspaceCwd === parentCwd ? { kind } : { kind: 'restricted' },
      lockedWorkspaceCwd,
      onOpenSession,
    });
    const details = getParent(
      makeSession('child', {
        workspaceCwd: '/ws-a',
        parentSessionId: 'parent',
      }),
      '/ws-a',
      false,
    );
    return (
      <button
        type="button"
        data-openable={details?.onOpen ? 'true' : 'false'}
        onClick={() => details?.onOpen?.()}
      >
        {details?.label}
      </button>
    );
  }

  it('does not offer a cross-workspace parent link while the sidebar is locked', () => {
    const onOpenSession = vi.fn();
    const view = mount(
      <DetailsHarness
        lockedWorkspaceCwd="/ws-a"
        parentCwd="/ws-b"
        kind="restricted"
        onOpenSession={onOpenSession}
      />,
    );
    const button = view.querySelector('button')!;
    // The label still names the parent, but no navigation is offered.
    expect(button.textContent).toBe('Parent task');
    expect(button.getAttribute('data-openable')).toBe('false');
    act(() => button.click());
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('keeps the same-workspace parent link while locked (negative control)', () => {
    const onOpenSession = vi.fn();
    const view = mount(
      <DetailsHarness
        lockedWorkspaceCwd="/ws-a"
        parentCwd="/ws-a"
        kind="locked"
        onOpenSession={onOpenSession}
      />,
    );
    const button = view.querySelector('button')!;
    expect(button.getAttribute('data-openable')).toBe('true');
    act(() => button.click());
    expect(onOpenSession).toHaveBeenCalledWith('parent', '/ws-a', undefined);
  });

  it('refuses an untrusted parent workspace', () => {
    const view = mount(
      <DetailsHarness
        lockedWorkspaceCwd={undefined}
        parentCwd="/ws-b"
        kind="untrusted"
        onOpenSession={vi.fn()}
      />,
    );
    expect(view.querySelector('button')!.getAttribute('data-openable')).toBe(
      'false',
    );
  });
});

describe('useHeaderParentSession memo stability', () => {
  const child = makeSession('child', {
    workspaceCwd: '/ws-a',
    parentSessionId: 'parent',
  });
  let latest: { label: string; onOpen: () => void } | undefined;
  // Mirror production: the app memoizes both of these, so only the inline
  // onOpen closure changes between renders.
  const stableConnection = { sessionId: 'child', workspaceCwd: '/ws-a' };
  const stableWorkspaces = [{ cwd: '/ws-a', trusted: true }];

  function HeaderHarness({
    onOpen,
  }: {
    onOpen: (
      sessionId: string,
      workspaceCwd: string | undefined,
      artifactCount?: number,
    ) => void;
  }) {
    latest = useHeaderParentSession({
      enabled: true,
      connection: stableConnection,
      currentSessionSummary: child,
      client: undefined,
      lockedWorkspaceCwd: undefined,
      ordinaryWorkspaces: stableWorkspaces,
      onOpen,
    });
    return <span>{latest?.label}</span>;
  }

  it('keeps the resolved breadcrumb identity across renders with a fresh inline closure', () => {
    const first = vi.fn();
    mount(<HeaderHarness onOpen={first} />);
    const firstResult = latest;
    expect(firstResult?.label).toBe('Parent session');

    // A new closure instance each render must not invalidate the memo, which
    // would re-walk every cached catalog page on every app render.
    const second = vi.fn();
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <HeaderHarness onOpen={second} />
        </I18nProvider>,
      );
    });
    expect(latest).toBe(firstResult);

    // The stable wrapper must still dispatch to the newest closure.
    act(() => latest!.onOpen());
    expect(second).toHaveBeenCalledWith('parent', '/ws-a', undefined);
    expect(first).not.toHaveBeenCalled();
  });
});
