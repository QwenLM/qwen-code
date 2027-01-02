// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, getTranslator } from '../../i18n';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  SessionTreeToggleButton,
  buildParentSessionDetails,
  canOpenParentWorkspace,
  resolveHeaderParentSession,
  resolveWorkspaceActiveSessionId,
  useHeaderParentSession,
  useParentSessionDetails,
  type ParentWorkspaceScopeKind,
} from './SessionTreeControls';
import { resolveSessionPrWorkspaceScope } from './session-pr-refresh';
import { useSessionTree } from './useSessionTree';
import {
  readSessionTreeExpanded,
  writeSessionTreeExpanded,
} from './sessionTree';

function ws(cwd: string, trusted = true): DaemonWorkspaceCapability {
  return { id: cwd, cwd, primary: false, trusted };
}

/** Scope facts of an advertised daemon, exactly as the app passes them. */
function advertised(workspaces: readonly DaemonWorkspaceCapability[]) {
  return {
    workspaces,
    workspaceCatalogAdvertised: true,
    primaryWorkspaceCwd: '/ws-a',
  };
}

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
              <SessionTreeToggleButton
                tree={opts}
                className="toggle"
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
  it('stops Enter and Space keydown on the toggle from bubbling to the ancestor row', () => {
    const onRowKeyDown = vi.fn();
    const onToggle = vi.fn();
    mount(
      <div role="button" tabIndex={0} onKeyDown={onRowKeyDown}>
        <SessionTreeToggleButton
          className="toggle"
          dotClassName="dot"
          tree={{
            depth: 0,
            childCount: 2,
            expanded: false,
            isLastChild: false,
            childStatus: null,
            onToggle,
          }}
        />
      </div>,
    );
    const toggle = container!.querySelector<HTMLButtonElement>('.toggle')!;
    act(() => {
      toggle.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      toggle.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
      );
    });
    expect(onRowKeyDown).not.toHaveBeenCalled();

    // Unrelated keys still bubble normally (negative control).
    act(() => {
      toggle.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(onRowKeyDown).toHaveBeenCalledOnce();
  });
});

describe('resolveHeaderParentSession', () => {
  const t = getTranslator('en');

  async function seedCatalog(client: DaemonClient, workspaceCwd: string) {
    await getSessionCatalogStore(client).loadOnce(
      { routeKind: 'legacy', workspaceCwd, options: { pageSize: 200 } },
      { fresh: true },
    );
  }

  it('resolves parent across cached workspaces and keeps read-only labels on refused scopes', async () => {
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
    const sameWsChild = makeSession('child-a', {
      workspaceCwd: '/ws-a',
      parentSessionId: 'parent-a',
      displayName: 'Child in A',
    });
    const client = {
      listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
        sessions: cwd === '/ws-a' ? [parent, sameWsChild] : [child],
      })),
    } as unknown as DaemonClient;

    await seedCatalog(client, '/ws-a');
    await seedCatalog(client, '/ws-b');

    const onOpen = vi.fn();
    const resolved = resolveHeaderParentSession({
      enabled: true,
      sessionId: 'child-b',
      sessionContextKind: undefined,
      currentSessionSummary: child,
      workspaceCwd: '/ws-b',
      client,
      lockedWorkspaceCwd: undefined,
      ...advertised([ws('/ws-a'), ws('/ws-b')]),
      t,
      onOpen,
    });
    expect(resolved?.label).toBe('Workspace A Parent');
    expect(resolved?.hasResolvedName).toBe(true);
    resolved?.onOpen?.();
    expect(onOpen).toHaveBeenCalledWith('parent-a', '/ws-a', 3);

    // Locked workspace allows navigation to a parent inside the locked workspace.
    const onOpenLockedSame = vi.fn();
    const lockedSame = resolveHeaderParentSession({
      enabled: true,
      sessionId: 'child-a',
      sessionContextKind: undefined,
      currentSessionSummary: sameWsChild,
      workspaceCwd: '/ws-a',
      client,
      lockedWorkspaceCwd: '/ws-a',
      ...advertised([ws('/ws-a'), ws('/ws-b')]),
      t,
      onOpen: onOpenLockedSame,
    });
    expect(lockedSame?.onOpen).toBeDefined();
    lockedSame?.onOpen?.();
    expect(onOpenLockedSame).toHaveBeenCalledWith('parent-a', '/ws-a', 3);

    // Locked workspace refuses cross-workspace navigation but keeps the read-only label.
    const lockedCross = resolveHeaderParentSession({
      enabled: true,
      sessionId: 'child-b',
      sessionContextKind: undefined,
      currentSessionSummary: child,
      workspaceCwd: '/ws-b',
      client,
      lockedWorkspaceCwd: '/ws-b',
      ...advertised([ws('/ws-a'), ws('/ws-b')]),
      t,
      onOpen,
    });
    expect(lockedCross).toEqual({
      label: 'Workspace A Parent',
      hasResolvedName: true,
      onOpen: undefined,
    });

    // Untrusted parent workspace refuses navigation but keeps the read-only label.
    const untrusted = resolveHeaderParentSession({
      enabled: true,
      sessionId: 'child-b',
      sessionContextKind: undefined,
      currentSessionSummary: child,
      workspaceCwd: '/ws-b',
      client,
      lockedWorkspaceCwd: undefined,
      ...advertised([ws('/ws-a', false), ws('/ws-b')]),
      t,
      onOpen,
    });
    expect(untrusted).toEqual({
      label: 'Workspace A Parent',
      hasResolvedName: true,
      onOpen: undefined,
    });

    // Disabled, standalone, and live contexts never render a workspace parent breadcrumb.
    for (const override of [
      { enabled: false, sessionContextKind: undefined },
      { enabled: true, sessionContextKind: 'standalone' },
      { enabled: true, sessionContextKind: 'live' },
    ]) {
      expect(
        resolveHeaderParentSession({
          enabled: override.enabled,
          sessionId: 'child-b',
          sessionContextKind: override.sessionContextKind,
          currentSessionSummary: child,
          workspaceCwd: '/ws-b',
          client,
          lockedWorkspaceCwd: undefined,
          ...advertised([ws('/ws-a')]),
          t,
          onOpen,
        }),
      ).toBeUndefined();
    }

    // Falls back to cachedCurrent when currentSessionSummary has not loaded yet.
    const fromCache = resolveHeaderParentSession({
      enabled: true,
      sessionId: 'child-b',
      sessionContextKind: undefined,
      currentSessionSummary: undefined,
      workspaceCwd: '/ws-b',
      client,
      lockedWorkspaceCwd: undefined,
      ...advertised([ws('/ws-a'), ws('/ws-b')]),
      t,
      onOpen,
    });
    expect(fromCache?.label).toBe('Workspace A Parent');
    expect(fromCache?.onOpen).toBeDefined();
  });

  it('falls back to a generic parent label with hasResolvedName=false when the parent is outside cached catalogs', () => {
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
      ...advertised([ws('/ws-a')]),
      t,
      onOpen,
    });
    expect(resolved?.label).toBe('Parent session');
    expect(resolved?.hasResolvedName).toBe(false);
    resolved?.onOpen?.();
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
        ...advertised([ws('/ws-a')]),
        t,
        onOpen: vi.fn(),
      }),
    ).toBeUndefined();
  });

  it('refuses navigation to an unadvertised parent workspace that is not the current one while keeping its read-only label', () => {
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
            ...advertised([ws('/ws-a')]),
            t,
            onOpen: vi.fn(),
          }),
        ).toEqual({
          label: 'Unknown workspace parent',
          hasResolvedName: true,
          onOpen: undefined,
        });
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
      workspaces: [],
      workspaceCatalogAdvertised: false,
      primaryWorkspaceCwd: '/ws-a',
      t,
      onOpen,
    });
    expect(resolved?.label).toBe('Parent session');
    expect(resolved?.hasResolvedName).toBe(false);
    resolved?.onOpen?.();
    expect(onOpen).toHaveBeenCalledWith('parent-local', '/ws-a', undefined);
  });
});

describe('canOpenParentWorkspace and buildParentSessionDetails', () => {
  const t = getTranslator('en');
  const base = {
    targetCwd: '/ws-a',
    lockedWorkspaceCwd: undefined,
    currentWorkspaceCwd: '/ws-a',
  };

  it('allows known trusted scopes including cross-workspace restricted and refuses untrusted ones', () => {
    for (const kind of [
      'primary',
      'locked',
      'restricted',
    ] as const satisfies readonly ParentWorkspaceScopeKind[]) {
      expect(canOpenParentWorkspace({ ...base, kind })).toBe(true);
    }
    expect(
      canOpenParentWorkspace({
        targetCwd: '/ws-b',
        lockedWorkspaceCwd: undefined,
        currentWorkspaceCwd: '/ws-a',
        kind: 'restricted',
      }),
    ).toBe(true);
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

  it('refuses every cross-workspace target while locked and allows the locked target even when currentWorkspaceCwd differs', () => {
    for (const kind of [
      'primary',
      'locked',
      'restricted',
      'unknown',
    ] as const satisfies readonly ParentWorkspaceScopeKind[]) {
      expect(
        canOpenParentWorkspace({
          ...base,
          kind,
          targetCwd: '/ws-b',
          lockedWorkspaceCwd: '/ws-a',
        }),
      ).toBe(false);
    }
    // Separate currentWorkspaceCwd from lockedWorkspaceCwd so the locked branch
    // is pinned independently of same-workspace equality.
    expect(
      canOpenParentWorkspace({
        kind: 'locked',
        targetCwd: '/ws-a',
        lockedWorkspaceCwd: '/ws-a',
        currentWorkspaceCwd: '/ws-other',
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

  it('dispatches onOpen with the parent workspace cwd on cross-workspace details and respects readOnly', async () => {
    const parentInA = makeSession('parent-a', {
      workspaceCwd: '/ws-a',
      displayName: 'Parent A',
      artifactCount: 4,
    });
    const childInB = makeSession('child-b', {
      workspaceCwd: '/ws-b',
      parentSessionId: 'parent-a',
    });
    const client = {
      listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [parentInA] })),
    } as unknown as DaemonClient;
    await getSessionCatalogStore(client).loadOnce(
      {
        routeKind: 'legacy',
        workspaceCwd: '/ws-a',
        options: { pageSize: 200 },
      },
      { fresh: true },
    );

    const onOpenSession = vi.fn();
    const details = buildParentSessionDetails({
      session: childInB,
      workspaceCwd: '/ws-b',
      client,
      t,
      readOnly: false,
      canOpenWorkspace: () => true,
      onOpenSession,
    });
    expect(details?.hasResolvedName).toBe(true);
    details?.onOpen?.();
    expect(onOpenSession).toHaveBeenCalledWith('parent-a', '/ws-a', 4);

    // readOnly suppresses navigation even when the workspace itself is openable.
    const readOnlyDetails = buildParentSessionDetails({
      session: childInB,
      workspaceCwd: '/ws-b',
      client,
      t,
      readOnly: true,
      canOpenWorkspace: () => true,
      onOpenSession,
    });
    expect(readOnlyDetails?.label).toBe('Parent A');
    expect(readOnlyDetails?.onOpen).toBeUndefined();
  });
});

describe('resolveWorkspaceActiveSessionId', () => {
  it('scopes active session id to matching workspace and optional unscoped primary fallback', () => {
    expect(
      resolveWorkspaceActiveSessionId(
        { sessionId: 's1', workspaceCwd: '/ws-a' },
        '/ws-a',
      ),
    ).toBe('s1');
    expect(
      resolveWorkspaceActiveSessionId(
        { sessionId: 's1', workspaceCwd: '/ws-a' },
        '/ws-b',
      ),
    ).toBeUndefined();
    expect(
      resolveWorkspaceActiveSessionId(
        { sessionId: 's1', workspaceCwd: undefined },
        '/ws-a',
        true,
      ),
    ).toBe('s1');
    expect(
      resolveWorkspaceActiveSessionId(
        { sessionId: 's1', workspaceCwd: undefined },
        '/ws-a',
        false,
      ),
    ).toBeUndefined();
  });
});

describe('useParentSessionDetails workspace boundary', () => {
  function DetailsHarness({
    lockedWorkspaceCwd,
    parentCwd,
    workspaces,
    workspaceCatalogAdvertised = true,
    onOpenSession,
  }: {
    lockedWorkspaceCwd: string | undefined;
    parentCwd: string;
    workspaces: ReadonlyArray<{
      id: string;
      cwd: string;
      primary: boolean;
      trusted: boolean;
      removable: boolean;
    }>;
    workspaceCatalogAdvertised?: boolean;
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
      // Exercise the real production resolver rather than fabricated scope strings.
      resolveWorkspaceScope: (session) =>
        resolveSessionPrWorkspaceScope({
          sessionWorkspaceCwd: session.workspaceCwd,
          workspaces,
          workspaceCatalogAdvertised,
          primaryWorkspaceCwd: '/ws-a',
          lockedWorkspaceCwd,
          allowImplicitPrimaryFallback: true,
        }),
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

  const twoTrusted = [
    {
      id: 'ws-a',
      cwd: '/ws-a',
      primary: true,
      trusted: true,
      removable: false,
    },
    {
      id: 'ws-b',
      cwd: '/ws-b',
      primary: false,
      trusted: true,
      removable: true,
    },
  ];

  it('does not offer a cross-workspace parent link while the sidebar is locked', () => {
    const onOpenSession = vi.fn();
    const view = mount(
      <DetailsHarness
        lockedWorkspaceCwd="/ws-a"
        parentCwd="/ws-b"
        workspaces={twoTrusted}
        onOpenSession={onOpenSession}
      />,
    );
    const button = view.querySelector('button')!;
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
        workspaces={twoTrusted}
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
        workspaces={[twoTrusted[0]!, { ...twoTrusted[1]!, trusted: false }]}
        onOpenSession={vi.fn()}
      />,
    );
    expect(view.querySelector('button')!.getAttribute('data-openable')).toBe(
      'false',
    );
  });

  it('handles unknown scope through the real resolver: allows current cwd, refuses unadvertised foreign cwd', () => {
    const sameCwd = mount(
      <DetailsHarness
        lockedWorkspaceCwd={undefined}
        parentCwd="/ws-a"
        workspaces={[]}
        workspaceCatalogAdvertised={true}
        onOpenSession={vi.fn()}
      />,
    );
    expect(sameCwd.querySelector('button')!.getAttribute('data-openable')).toBe(
      'true',
    );

    const foreignCwd = mount(
      <DetailsHarness
        lockedWorkspaceCwd={undefined}
        parentCwd="/ws-unadvertised"
        workspaces={[twoTrusted[0]!]}
        workspaceCatalogAdvertised={true}
        onOpenSession={vi.fn()}
      />,
    );
    expect(
      foreignCwd.querySelector('button')!.getAttribute('data-openable'),
    ).toBe('false');
  });
});

describe('useHeaderParentSession memo stability, invalidation, and error handling', () => {
  const childA = makeSession('child-a', {
    workspaceCwd: '/ws-a',
    parentSessionId: 'parent-a',
  });
  const childB = makeSession('child-b', {
    workspaceCwd: '/ws-a',
    parentSessionId: 'parent-b',
  });
  let latest:
    | { label: string; hasResolvedName: boolean; onOpen?: () => void }
    | undefined;
  const stableConnectionA = { sessionId: 'child-a', workspaceCwd: '/ws-a' };
  const stableConnectionB = { sessionId: 'child-b', workspaceCwd: '/ws-a' };
  const stableWorkspaces = [ws('/ws-a')];

  function HeaderHarness({
    connection = stableConnectionA,
    summary = childA,
    client,
    onOpen,
    onError,
  }: {
    connection?: { sessionId?: string; workspaceCwd?: string };
    summary?: DaemonSessionSummary | undefined;
    client?: DaemonClient;
    onOpen: (
      sessionId: string,
      workspaceCwd: string | undefined,
      artifactCount?: number,
    ) => Promise<unknown> | void;
    onError?: (error: unknown) => void;
  }) {
    latest = useHeaderParentSession({
      enabled: true,
      connection,
      currentSessionSummary: summary,
      client,
      lockedWorkspaceCwd: undefined,
      ...advertised(stableWorkspaces),
      onOpen,
      onError,
    });
    return <span>{latest?.label}</span>;
  }

  it('keeps the resolved breadcrumb identity across fresh inline closures and recomputes when only sessionId changes', async () => {
    const parentA = makeSession('parent-a', {
      workspaceCwd: '/ws-a',
      displayName: 'Parent Alpha',
    });
    const parentB = makeSession('parent-b', {
      workspaceCwd: '/ws-a',
      displayName: 'Parent Beta',
    });
    const client = {
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: [parentA, parentB, childA, childB],
      })),
    } as unknown as DaemonClient;
    await getSessionCatalogStore(client).loadOnce(
      {
        routeKind: 'legacy',
        workspaceCwd: '/ws-a',
        options: { pageSize: 200 },
      },
      { fresh: true },
    );

    const first = vi.fn();
    // Freeze summary=undefined and client so ONLY connection.sessionId changes below.
    mount(
      <HeaderHarness
        connection={stableConnectionA}
        summary={undefined}
        client={client}
        onOpen={first}
      />,
    );
    const firstResult = latest;
    expect(firstResult?.label).toBe('Parent Alpha');

    // A new closure instance each render must not invalidate the memo.
    const second = vi.fn();
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <HeaderHarness
            connection={stableConnectionA}
            summary={undefined}
            client={client}
            onOpen={second}
          />
        </I18nProvider>,
      );
    });
    expect(latest).toBe(firstResult);

    // Changing ONLY connection.sessionId (all other deps frozen) must recompute.
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <HeaderHarness
            connection={stableConnectionB}
            summary={undefined}
            client={client}
            onOpen={second}
          />
        </I18nProvider>,
      );
    });
    expect(latest).not.toBe(firstResult);
    expect(latest?.label).toBe('Parent Beta');
    act(() => latest!.onOpen?.());
    await Promise.resolve();
    expect(second).toHaveBeenCalledWith('parent-b', '/ws-a', undefined);
    expect(first).not.toHaveBeenCalled();
  });

  it('invalidates raw-context navigation when workspace catalog trust changes', async () => {
    const onOpen = vi.fn();
    const connection = { sessionId: 'child-a', workspaceCwd: '/ws-a' };
    const workspace = { capabilities: { workspaces: [] } };
    function CatalogHarness({
      workspaces,
    }: {
      workspaces: readonly DaemonWorkspaceCapability[];
    }) {
      latest = useHeaderParentSession({
        enabled: true,
        connection,
        currentSessionSummary: childA,
        client: undefined,
        workspace,
        workspaces,
        lockedWorkspaceCwd: undefined,
        onOpen,
      });
      return <span>{latest?.label}</span>;
    }

    mount(<CatalogHarness workspaces={[ws('/ws-a', false)]} />);
    expect(latest?.onOpen).toBeUndefined();
    const first = latest;

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <CatalogHarness workspaces={[ws('/ws-a', true)]} />
        </I18nProvider>,
      );
    });
    expect(latest).not.toBe(first);
    act(() => latest!.onOpen?.());
    await Promise.resolve();
    expect(onOpen).toHaveBeenCalledWith('parent-a', '/ws-a', undefined);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <CatalogHarness workspaces={[ws('/ws-a', false)]} />
        </I18nProvider>,
      );
    });
    expect(latest?.onOpen).toBeUndefined();
  });

  it('routes rejected parent navigation through onError instead of leaking an unhandled rejection', async () => {
    const boom = new Error('parent session removed');
    const onError = vi.fn();
    const onOpen = vi.fn().mockRejectedValue(boom);
    mount(<HeaderHarness onOpen={onOpen} onError={onError} />);

    act(() => latest!.onOpen?.());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onOpen).toHaveBeenCalledWith('parent-a', '/ws-a', undefined);
    expect(onError).toHaveBeenCalledWith(boom);
  });
});

describe('SessionTreeToggleButton status indicators', () => {
  it('updates known progress without treating idle or missing goals as completion', () => {
    const goal = {
      status: 'complete',
      objective: 'test',
      updatedAt: '2026-01-01',
    } as const;
    function Progress({ patch }: { patch: Partial<DaemonSessionSummary> }) {
      const sessions = [
        makeSession('p'),
        makeSession('done', { parentSessionId: 'p', goal }),
        makeSession('other', { parentSessionId: 'p', ...patch }),
      ];
      const tree = useSessionTree('ws', sessions, false);
      return (
        <SessionTreeToggleButton
          tree={tree.renderOptions(tree.buildRows(sessions)[0])}
          className="toggle"
          dotClassName="dot"
        />
      );
    }
    const toggle = mount(
      <Progress patch={{ activeWorkState: 'idle' }} />,
    ).querySelector('button')!;
    const update = (patch: Partial<DaemonSessionSummary>) =>
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <Progress patch={patch} />
          </I18nProvider>,
        );
      });
    expect(toggle.textContent).toBe('2');
    update({
      hasActivePrompt: true,
      pendingInteractions: [
        {
          kind: 'permission',
          requestId: 'req',
          createdAt: '2026-01-01T00:00:00Z',
          action: { title: 'run_shell_command' },
          options: [],
        },
      ],
    });
    expect(toggle.dataset.childStatus).toBe('approval');
    update({
      hasActivePrompt: true,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
      pendingInteractions: [
        {
          kind: 'permission',
          requestId: 'resolved',
          createdAt: '2026-01-01T00:00:00Z',
          action: { title: 'run_shell_command' },
          options: [],
        },
      ],
      pendingInteractionCount: 1,
    });
    expect(toggle.dataset.childStatus).toBe('running');
    update({ hasActivePrompt: true, pendingInteractionCount: 2 });
    expect(toggle.dataset.childStatus).toBe('input');
    expect(toggle.textContent).toBe('1 2');
    update({ hasActivePrompt: true, goal });
    expect(toggle.dataset.childStatus).toBe('running');
    expect(toggle.textContent).toBe('1 2');
    update({ goal: { ...goal, status: 'paused' } });
    expect(toggle.textContent).toBe('1/2');
    expect(toggle.getAttribute('aria-label')).toBe(
      '2 sub-sessions · Goals · Complete: 1',
    );
    act(() => toggle.click());
    expect(toggle.textContent).toBe('2');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('renders distinct svg indicators for running and error children and a dot for unread/attention statuses', () => {
    mount(
      <>
        <SessionTreeToggleButton
          tree={{
            depth: 0,
            isLastChild: false,
            childCount: 2,
            expanded: false,
            childStatus: 'running',
            onToggle: () => {},
          }}
          className="toggle"
          dotClassName="dot"
        />
        <SessionTreeToggleButton
          tree={{
            depth: 0,
            isLastChild: false,
            childCount: 1,
            expanded: false,
            childStatus: 'error',
            onToggle: () => {},
          }}
          className="toggle"
          dotClassName="dot"
        />
        <SessionTreeToggleButton
          tree={{
            depth: 0,
            isLastChild: false,
            childCount: 1,
            expanded: false,
            childStatus: 'approval',
            onToggle: () => {},
          }}
          className="toggle"
          dotClassName="dot"
        />
      </>,
    );

    const runningDot = container!.querySelector(
      '[data-child-status="running"] .dot',
    );
    expect(runningDot).not.toBeNull();
    expect(runningDot?.querySelector('[data-running-ring]')).not.toBeNull();

    const errorDot = container!.querySelector(
      '[data-child-status="error"] .dot',
    );
    expect(errorDot?.querySelector('svg')).not.toBeNull();

    const approvalDot = container!.querySelector(
      '[data-child-status="approval"] .dot',
    );
    expect(approvalDot).not.toBeNull();
    expect(approvalDot?.querySelector('svg')).toBeNull();
  });
});
