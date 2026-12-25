// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionGroupCatalog,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { SessionTreeRenderOptions } from './sessionTree';
import { useSidebarSessionTree } from './SessionTreeControls';

const { pickerWorkspaceClient } = vi.hoisted(() => ({
  pickerWorkspaceClient: {
    workspaceByCwd: () => ({
      workspaceGit: vi.fn(),
      workspaceGitBranches: vi.fn(),
      workspaceGitCheckout: vi.fn(),
      workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
      workspaceGitPush: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      workspaceGitPull: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    }),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: pickerWorkspaceClient,
      capabilities: { features: [] },
    }),
  };
});

const { I18nProvider } = await import('../../i18n');
const { WorkspaceSection } = await import('./WorkspaceSection');
const { writeSessionTreeExpanded } = await import('./sessionTree');
const { getSessionCatalogStore } = await import(
  '../../session-catalog/session-catalog-store'
);

const secondaryWorkspace: DaemonWorkspaceCapability = {
  id: 'secondary',
  cwd: '/tmp/secondary',
  primary: false,
  trusted: true,
  removable: true,
};

function makeClient(
  sessions: DaemonSessionSummary[],
  groups: DaemonSessionGroupCatalog['groups'] = [],
): DaemonClient {
  const page = { sessions, hasMore: false, total: sessions.length };
  const handle = {
    listWorkspaceSessionsPage: vi.fn().mockResolvedValue(page),
    listSessionGroups: vi.fn().mockResolvedValue({
      groups,
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    }),
  };
  return {
    listWorkspaceSessionsPage: vi.fn().mockResolvedValue(page),
    workspaceByCwd: vi.fn(() => handle),
  } as unknown as DaemonClient;
}

let menuOpenRowId: string | undefined;

function makeTreeRow(
  session: DaemonSessionSummary,
  options?: { tree?: SessionTreeRenderOptions },
) {
  const tree = options?.tree;
  return (
    <div
      key={session.sessionId}
      tabIndex={0}
      data-session-id={session.sessionId}
      data-tree-depth={tree?.depth ?? 0}
      data-child-status={tree?.childStatus ?? ''}
      onFocus={
        tree?.onRowFocus
          ? (event) => tree.onRowFocus?.(event.currentTarget)
          : undefined
      }
      onBlur={
        tree?.onRowBlur
          ? (event) => {
              const next = event.relatedTarget;
              if (
                !(next instanceof Node) ||
                !event.currentTarget.contains(next)
              ) {
                tree.onRowBlur?.();
              }
            }
          : undefined
      }
    >
      <span>{session.displayName ?? session.sessionId}</span>
      {tree && tree.childCount > 0 && (
        <button
          type="button"
          aria-label={`toggle ${session.sessionId}`}
          aria-expanded={tree.expanded}
          onClick={tree.onToggle}
        >
          toggle
        </button>
      )}
      {tree && menuOpenRowId === session.sessionId && (
        <button
          type="button"
          data-open-row-menu
          onClick={() => tree.onRowMenuOpenChange?.(true)}
        >
          menu
        </button>
      )}
    </div>
  );
}

let root: Root;
let container: HTMLDivElement;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function flushTimers() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  menuOpenRowId = undefined;
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.clearAllMocks();
});

describe('WorkspaceSection session tree enhancements', () => {
  it('reveals children of the 5th root without clipping and counts Show more by remaining roots', async () => {
    const roots = Array.from({ length: 4 }, (_, index) => ({
      sessionId: `r-${index}`,
      workspaceCwd: secondaryWorkspace.cwd,
      displayName: `Root ${index}`,
      sourceType: 'default',
      updatedAt: `2026-01-1${index}T00:00:00.000Z`,
    })) as DaemonSessionSummary[];
    const fifthParent = {
      sessionId: 'r-4',
      workspaceCwd: secondaryWorkspace.cwd,
      displayName: 'Fifth Parent',
      sourceType: 'default',
      updatedAt: '2026-01-05T00:00:00.000Z',
    } as DaemonSessionSummary;
    const fifthChildren = [
      {
        sessionId: 'c-4a',
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: 'Fifth Child A',
        parentSessionId: 'r-4',
        sourceType: 'default',
        updatedAt: '2026-01-06T00:00:00.000Z',
      },
      {
        sessionId: 'c-4b',
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: 'Fifth Child B',
        parentSessionId: 'r-4',
        sourceType: 'default',
        updatedAt: '2026-01-07T00:00:00.000Z',
      },
    ] as DaemonSessionSummary[];
    const sixthRoot = {
      sessionId: 'r-5',
      workspaceCwd: secondaryWorkspace.cwd,
      displayName: 'Sixth Root',
      sourceType: 'default',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as DaemonSessionSummary;

    const client = makeClient([
      ...roots,
      fifthParent,
      ...fifthChildren,
      sixthRoot,
    ]);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceSection
            workspace={secondaryWorkspace}
            client={client}
            reloadToken={0}
            expanded
            sourceType="default"
            renderSession={makeTreeRow}
            onError={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain('Show 1 more');
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="toggle r-4"]')!
        .click();
    });
    await flush();

    expect(container.textContent).toContain('Fifth Child A');
    expect(container.textContent).toContain('Fifth Child B');
    expect(container.textContent).toContain('Show 1 more');
    expect(container.textContent).not.toContain('Sixth Root');
  });

  it('widens preview root limit in flat and grouped views when activeSessionId is a child under the 6th root', async () => {
    const group = {
      id: 'g1',
      name: 'Backend',
      color: 'green',
      order: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const sessions = [
      ...Array.from({ length: 5 }, (_, i) => ({
        sessionId: `r-${i}`,
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: `Root ${i}`,
        groupId: 'g1',
        sourceType: 'default',
        updatedAt: `2026-01-2${5 - i}T00:00:00.000Z`,
      })),
      {
        sessionId: 'r-5',
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: 'Sixth Parent',
        groupId: 'g1',
        sourceType: 'default',
        updatedAt: '2026-01-10T00:00:00.000Z',
      },
      {
        sessionId: 'c-5',
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: 'Deep Active Child',
        parentSessionId: 'r-5',
        groupId: 'g1',
        sourceType: 'default',
        updatedAt: '2026-01-11T00:00:00.000Z',
      },
      {
        sessionId: 'r-6',
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: 'Seventh Hidden Root',
        groupId: 'g1',
        sourceType: 'default',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ] as DaemonSessionSummary[];

    // Flat view
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceSection
            workspace={secondaryWorkspace}
            client={makeClient(sessions)}
            reloadToken={0}
            expanded
            sourceType="default"
            activeSessionId="c-5"
            renderSession={makeTreeRow}
            onError={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(container.querySelector('[data-session-id="c-5"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Seventh Hidden Root');
    expect(container.textContent).toContain('Show 1 more');

    // Organized group view
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceSection
            workspace={secondaryWorkspace}
            client={makeClient(sessions, [group])}
            reloadToken={1}
            expanded
            organizationEnabled
            sourceType="default"
            activeSessionId="c-5"
            renderSession={makeTreeRow}
            onError={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flush();
    const section = container.querySelector('section[aria-label="Backend"]');
    expect(section?.querySelector('[data-session-id="c-5"]')).not.toBeNull();
    expect(section?.textContent).toContain('· 7');
    expect(section?.textContent).not.toContain('Seventh Hidden Root');
    expect(section?.textContent).toContain('Show 1 more');
  });

  it('keeps a focused disclosure and its parent root during catalog refresh', async () => {
    const stamp = (day: number) =>
      `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    const rootRow = (sessionId: string, day: number) =>
      ({
        sessionId,
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: sessionId,
        sourceType: 'default',
        updatedAt: stamp(day),
      }) as DaemonSessionSummary;
    const baseSessions = [
      rootRow('r-0', 25),
      rootRow('r-1', 24),
      rootRow('r-2', 23),
      rootRow('r-3', 22),
      rootRow('parent', 21),
      rootRow('r-5', 20),
      ...Array.from({ length: 6 }, (_, i) => ({
        ...rootRow(`child-${i}`, 19 - i),
        parentSessionId: 'parent',
      })),
    ];
    let currentSessions = baseSessions;
    const list = vi.fn(async () => ({
      sessions: [...currentSessions],
      hasMore: false,
      total: currentSessions.length,
    }));
    const handle = {
      listWorkspaceSessionsPage: list,
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['red'],
      }),
    };
    const client = {
      listWorkspaceSessionsPage: list,
      workspaceByCwd: vi.fn(() => handle),
    } as unknown as DaemonClient;
    const query = {
      routeKind: 'qualified' as const,
      workspaceCwd: secondaryWorkspace.cwd,
      options: {
        pageSize: 1000,
        archiveState: 'active' as const,
        sourceType: 'default',
      },
    };
    writeSessionTreeExpanded(secondaryWorkspace.id, new Set(['parent']));
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceSection
            workspace={secondaryWorkspace}
            client={client}
            reloadToken={0}
            expanded
            sourceType="default"
            renderSession={makeTreeRow}
            onError={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flush();
    const button = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-child-preview]',
    )!;
    expect(button).not.toBeNull();
    act(() => button.focus());
    expect(document.activeElement).toBe(button);

    currentSessions = [rootRow('r-new', 30), ...baseSessions];
    await act(async () => {
      await getSessionCatalogStore(client).refresh(query);
    });
    await flush();
    expect(
      container.querySelector('[data-session-id="parent"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-web-shell-child-preview]')).toBe(
      button,
    );
    expect(document.activeElement).toBe(button);

    const child = container.querySelector<HTMLElement>(
      '[data-session-id="child-0"]',
    )!;
    act(() => child.focus());
    await flush();
    expect(document.activeElement).toBe(child);
    expect(
      container.querySelector('[data-session-id="parent"]'),
    ).not.toBeNull();

    act(() => button.focus());
    await flush();
    expect(document.activeElement).toBe(button);
    expect(
      container.querySelector('[data-session-id="parent"]'),
    ).not.toBeNull();

    act(() => button.blur());
    await flushTimers();
    expect(container.querySelector('[data-session-id="parent"]')).toBeNull();
    getSessionCatalogStore(client).dispose();
  });

  it('retains a focused disclosure in the Working fold during catalog refresh', async () => {
    const stamp = (day: number) =>
      `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    const rootRow = (sessionId: string, day: number) =>
      ({
        sessionId,
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: sessionId,
        sourceType: 'default',
        hasActivePrompt: true,
        updatedAt: stamp(day),
      }) as DaemonSessionSummary;
    const baseSessions = [
      rootRow('r-0', 25),
      rootRow('r-1', 24),
      rootRow('r-2', 23),
      rootRow('r-3', 22),
      rootRow('parent', 21),
      ...Array.from({ length: 6 }, (_, i) => ({
        sessionId: `child-${i}`,
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: `child-${i}`,
        parentSessionId: 'parent',
        sourceType: 'default',
        updatedAt: stamp(19 - i),
      })),
    ] as DaemonSessionSummary[];
    let currentSessions = baseSessions;
    const list = vi.fn(async () => ({
      sessions: [...currentSessions],
      hasMore: false,
      total: currentSessions.length,
    }));
    const handle = {
      listWorkspaceSessionsPage: list,
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['red'],
      }),
    };
    const client = {
      listWorkspaceSessionsPage: list,
      workspaceByCwd: vi.fn(() => handle),
    } as unknown as DaemonClient;
    const query = {
      routeKind: 'qualified' as const,
      workspaceCwd: secondaryWorkspace.cwd,
      options: {
        pageSize: 1000,
        archiveState: 'active' as const,
        sourceType: 'default',
      },
    };
    writeSessionTreeExpanded(secondaryWorkspace.id, new Set(['parent']));
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceSection
            workspace={secondaryWorkspace}
            client={client}
            reloadToken={0}
            expanded
            sourceType="default"
            foldWorking
            renderSession={makeTreeRow}
            onError={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flush();
    const fold = container.querySelector<HTMLElement>(
      '[data-web-shell-working-fold]',
    )!;
    expect(fold).not.toBeNull();
    act(() => fold.querySelector<HTMLButtonElement>('button')!.click());
    await flush();
    const button = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-child-preview]',
    )!;
    expect(button).not.toBeNull();
    act(() => button.focus());
    expect(document.activeElement).toBe(button);

    currentSessions = [rootRow('r-new', 30), ...baseSessions];
    await act(async () => {
      await getSessionCatalogStore(client).refresh(query);
    });
    await flush();
    expect(
      container.querySelector('[data-session-id="parent"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-web-shell-child-preview]')).toBe(
      button,
    );
    expect(document.activeElement).toBe(button);

    act(() => button.blur());
    await flushTimers();
    expect(container.querySelector('[data-session-id="parent"]')).toBeNull();
    getSessionCatalogStore(client).dispose();
  });

  it('keeps a parent root in preview while a child under it has keyboard focus', async () => {
    const stamp = (day: number) =>
      `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    const rootRow = (sessionId: string, day: number) =>
      ({
        sessionId,
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: sessionId,
        sourceType: 'default',
        updatedAt: stamp(day),
      }) as DaemonSessionSummary;
    const baseSessions = [
      rootRow('r-0', 25),
      rootRow('r-1', 24),
      rootRow('r-2', 23),
      rootRow('r-3', 22),
      rootRow('parent', 21),
      rootRow('r-5', 20),
      rootRow('child-0', 19),
      rootRow('child-1', 18),
    ].map((entry) =>
      entry.sessionId.startsWith('child-')
        ? { ...entry, parentSessionId: 'parent' }
        : entry,
    );
    let currentSessions = baseSessions;
    const list = vi.fn(async () => ({
      sessions: [...currentSessions],
      hasMore: false,
      total: currentSessions.length,
    }));
    const handle = {
      listWorkspaceSessionsPage: list,
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['red'],
      }),
    };
    const client = {
      listWorkspaceSessionsPage: list,
      workspaceByCwd: vi.fn(() => handle),
    } as unknown as DaemonClient;
    const query = {
      routeKind: 'qualified' as const,
      workspaceCwd: secondaryWorkspace.cwd,
      options: {
        pageSize: 1000,
        archiveState: 'active' as const,
        sourceType: 'default',
      },
    };
    const renderSection = () => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WorkspaceSection
              workspace={secondaryWorkspace}
              client={client}
              reloadToken={0}
              expanded
              sourceType="default"
              renderSession={makeTreeRow}
              onError={() => {}}
            />
          </I18nProvider>,
        );
      });
    };

    renderSection();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="toggle parent"]')!
        .click();
    });
    await flush();
    const child = container.querySelector<HTMLElement>(
      '[data-session-id="child-1"]',
    )!;
    expect(child).not.toBeNull();
    act(() => child.focus());
    expect(document.activeElement).toBe(child);

    currentSessions = [rootRow('r-new', 30), ...baseSessions];
    await act(async () => {
      await getSessionCatalogStore(client).refresh(query);
    });
    await flush();
    expect(
      container.querySelector('[data-session-id="parent"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-session-id="child-1"]')).toBe(child);
    expect(document.activeElement).toBe(child);

    const sibling = container.querySelector<HTMLElement>(
      '[data-session-id="child-0"]',
    )!;
    act(() => sibling.focus());
    await flush();
    expect(document.activeElement).toBe(sibling);
    expect(
      container.querySelector('[data-session-id="parent"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-session-id="child-1"]'),
    ).not.toBeNull();

    act(() => sibling.blur());
    await flushTimers();
    expect(container.querySelector('[data-session-id="parent"]')).toBeNull();
    getSessionCatalogStore(client).dispose();
  });

  it('keeps an open-menu anchor root in preview across catalog refresh', async () => {
    const stamp = (day: number) =>
      `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    const rootRow = (sessionId: string, day: number) =>
      ({
        sessionId,
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: sessionId,
        sourceType: 'default',
        updatedAt: stamp(day),
      }) as DaemonSessionSummary;
    const baseSessions = [
      rootRow('r-0', 25),
      rootRow('r-1', 24),
      rootRow('r-2', 23),
      rootRow('r-3', 22),
      rootRow('parent', 21),
      rootRow('child-0', 19),
    ].map((entry) =>
      entry.sessionId === 'child-0'
        ? { ...entry, parentSessionId: 'parent' }
        : entry,
    );
    let currentSessions = baseSessions;
    const list = vi.fn(async () => ({
      sessions: [...currentSessions],
      hasMore: false,
      total: currentSessions.length,
    }));
    const handle = {
      listWorkspaceSessionsPage: list,
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['red'],
      }),
    };
    const client = {
      listWorkspaceSessionsPage: list,
      workspaceByCwd: vi.fn(() => handle),
    } as unknown as DaemonClient;
    const query = {
      routeKind: 'qualified' as const,
      workspaceCwd: secondaryWorkspace.cwd,
      options: {
        pageSize: 1000,
        archiveState: 'active' as const,
        sourceType: 'default',
      },
    };
    menuOpenRowId = 'child-0';
    const renderSection = () => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WorkspaceSection
              workspace={secondaryWorkspace}
              client={client}
              reloadToken={0}
              expanded
              sourceType="default"
              renderSession={makeTreeRow}
              onError={() => {}}
            />
          </I18nProvider>,
        );
      });
    };

    renderSection();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="toggle parent"]')!
        .click();
    });
    await flush();
    expect(
      container.querySelector('[data-session-id="child-0"]'),
    ).not.toBeNull();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-open-row-menu]')!
        .click();
    });
    await flush();

    currentSessions = [rootRow('r-new', 30), ...baseSessions];
    await act(async () => {
      await getSessionCatalogStore(client).refresh(query);
    });
    await flush();
    expect(
      container.querySelector('[data-session-id="parent"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-session-id="child-0"]'),
    ).not.toBeNull();
    getSessionCatalogStore(client).dispose();
  });

  it('scopes secondary workspace auto-expansion via useSidebarSessionTree to the matching workspace only', async () => {
    const sessions = [
      {
        sessionId: 'sec-parent',
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: 'Secondary Parent',
        sourceType: 'default',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
      {
        sessionId: 'sec-child',
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: 'Secondary Child',
        parentSessionId: 'sec-parent',
        sourceType: 'default',
        updatedAt: '2026-01-03T00:00:00.000Z',
      },
    ] as DaemonSessionSummary[];
    const client = makeClient(sessions);

    function WiringHarness({
      connection,
    }: {
      connection: { sessionId?: string; workspaceCwd?: string };
    }) {
      const { activeSessionIdFor } = useSidebarSessionTree({
        storageId: 'primary:/tmp/primary',
        sessions: [],
        connection,
        primaryWorkspaceCwd: '/tmp/primary',
        isSessionUnread: () => false,
      });
      return (
        <WorkspaceSection
          workspace={secondaryWorkspace}
          client={client}
          reloadToken={0}
          expanded
          sourceType="default"
          activeSessionId={activeSessionIdFor(secondaryWorkspace.cwd)}
          renderSession={makeTreeRow}
          onError={() => {}}
        />
      );
    }

    // Active child in another workspace must NOT expand the secondary workspace.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WiringHarness
            connection={{ sessionId: 'sec-child', workspaceCwd: '/tmp/other' }}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(container.querySelector('[data-session-id="sec-child"]')).toBeNull();

    // Active child in the secondary workspace itself auto-expands its parent.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WiringHarness
            connection={{
              sessionId: 'sec-child',
              workspaceCwd: secondaryWorkspace.cwd,
            }}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(
      container
        .querySelector('[data-session-id="sec-child"]')
        ?.getAttribute('data-tree-depth'),
    ).toBe('1');
  });

  it('does not reveal an editing child pinned from another workspace', async () => {
    writeSessionTreeExpanded(secondaryWorkspace.id, new Set(['parent']));
    const stamp = (day: number) =>
      `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    const sessions = [
      {
        sessionId: 'parent',
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: 'Parent',
        sourceType: 'default',
        updatedAt: stamp(25),
      },
      ...Array.from({ length: 6 }, (_, i) => ({
        sessionId: `child-${i}`,
        workspaceCwd: secondaryWorkspace.cwd,
        displayName: `Editing child ${i}`,
        parentSessionId: 'parent',
        sourceType: 'default',
        updatedAt: stamp(24 - i),
      })),
    ] as DaemonSessionSummary[];
    const renderSection = (
      editingSessionId: string,
      editingSessionWorkspaceCwd: string,
    ) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WorkspaceSection
              workspace={secondaryWorkspace}
              client={makeClient(sessions)}
              reloadToken={0}
              expanded
              sourceType="default"
              editingSessionId={editingSessionId}
              editingSessionWorkspaceCwd={editingSessionWorkspaceCwd}
              renderSession={makeTreeRow}
              onError={() => {}}
            />
          </I18nProvider>,
        );
      });

    renderSection('child-5', '/other/workspace');
    await flush();
    expect(container.querySelector('[data-session-id="child-5"]')).toBeNull();
    expect(container.textContent).toContain('Show 1 more');

    renderSection('child-5', secondaryWorkspace.cwd);
    await flush();
    expect(
      container.querySelector('[data-session-id="child-5"]'),
    ).not.toBeNull();
  });

  it('measures editingSessionId reveal in root space when an expanded root pushes the edited row index past 5', async () => {
    // Root 0 is pre-expanded with 5 children, so Root 2 has flattened row
    // index 7 (>= 5) while its root index is only 2 (< 5). Editing Root 2 must
    // NOT blow open the preview limit to show Root 5. The section keys tree
    // expansion by `storageKey ?? workspace.id`, not by cwd.
    writeSessionTreeExpanded(secondaryWorkspace.id, new Set(['r-0']));
    const children = Array.from({ length: 5 }, (_, i) => ({
      sessionId: `c-0-${i}`,
      workspaceCwd: secondaryWorkspace.cwd,
      displayName: `Expanded Child ${i}`,
      parentSessionId: 'r-0',
      sourceType: 'default',
      updatedAt: `2026-01-1${5 - i}T00:00:00.000Z`,
    })) as DaemonSessionSummary[];
    const roots = Array.from({ length: 6 }, (_, i) => ({
      sessionId: `r-${i}`,
      workspaceCwd: secondaryWorkspace.cwd,
      displayName: `Root ${i}`,
      sourceType: 'default',
      updatedAt: `2026-01-2${6 - i}T00:00:00.000Z`,
    })) as DaemonSessionSummary[];
    const client = makeClient([roots[0]!, ...children, ...roots.slice(1)]);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceSection
            workspace={secondaryWorkspace}
            client={client}
            reloadToken={0}
            expanded
            sourceType="default"
            editingSessionId="r-2"
            renderSession={makeTreeRow}
            onError={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flush();

    // Root 2 is already within root limit 5, so Root 5 stays hidden behind Show 1 more.
    expect(container.querySelector('[data-session-id="c-0-0"]')).not.toBeNull();
    expect(container.querySelector('[data-session-id="r-2"]')).not.toBeNull();
    expect(container.querySelector('[data-session-id="r-5"]')).toBeNull();
    expect(container.textContent).toContain('Show 1 more');
  });

  it('includes the expanded children of an in-preview parent in the select-all batch and keeps hidden roots out', async () => {
    const stamp = (day: number) =>
      new Date(Date.UTC(2026, 0, day)).toISOString();
    const row = (
      sessionId: string,
      displayName: string,
      day: number,
      parentSessionId?: string,
    ) =>
      ({
        sessionId,
        workspaceCwd: secondaryWorkspace.cwd,
        displayName,
        ...(parentSessionId ? { parentSessionId } : {}),
        sourceType: 'default',
        updatedAt: stamp(day),
      }) as DaemonSessionSummary;
    // Six roots: the preview admits the first five, and r-0 is stored expanded
    // with two children, so seven rows are visible while r-5 hides behind
    // "Show 1 more".
    const sessions = [
      row('r-0', 'Root 0', 20),
      row('c-0a', 'Child A', 19, 'r-0'),
      row('c-0b', 'Child B', 18, 'r-0'),
      ...Array.from({ length: 5 }, (_, index) =>
        row(`r-${index + 1}`, `Root ${index + 1}`, 17 - index),
      ),
    ];
    writeSessionTreeExpanded(secondaryWorkspace.id, new Set(['r-0']));
    const onToggleAll = vi.fn();
    const selectionToggle = {
      isSelectable: () => true,
      isSelected: () => false,
      onToggleAll,
      selectAllLabel: 'Select all',
      deselectAllLabel: 'Deselect all',
      selectAllAriaLabel: 'Select all sessions in workspace',
      deselectAllAriaLabel: 'Deselect all sessions in workspace',
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceSection
            workspace={secondaryWorkspace}
            client={makeClient(sessions)}
            reloadToken={0}
            expanded
            sourceType="default"
            renderSession={makeTreeRow}
            selectionToggle={selectionToggle}
            onError={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(container.textContent).toContain('Show 1 more');

    const selectAll = () =>
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Select all sessions in workspace"]',
          )!
          .click();
      });
    const batchIds = (call: number) =>
      onToggleAll.mock.calls[call]![0].map(
        (session: DaemonSessionSummary) => session.sessionId,
      );

    selectAll();
    expect(onToggleAll.mock.calls[0]![1]).toBe(true);
    expect(batchIds(0)).toEqual([
      'r-0',
      'c-0a',
      'c-0b',
      'r-1',
      'r-2',
      'r-3',
      'r-4',
    ]);

    // Collapsing the parent drops only its children from the batch.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="toggle r-0"]')!
        .click();
    });
    await flush();
    selectAll();
    expect(batchIds(1)).toEqual(['r-0', 'r-1', 'r-2', 'r-3', 'r-4']);
  });
});
