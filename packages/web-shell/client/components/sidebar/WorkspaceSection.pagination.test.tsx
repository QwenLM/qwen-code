// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionGroup,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';

const { listWorkspaceSessionsPageMock, catalogState, pickerWorkspaceClient } =
  vi.hoisted(() => {
    const listWorkspaceSessionsPageMock =
      vi.fn<
        (
          options?: DaemonSessionListPageOptions,
        ) => Promise<DaemonSessionListPage>
      >();
    const catalogState: {
      sessions: DaemonSessionSummary[];
      nextCursor: string | undefined;
      loading: boolean;
    } = {
      sessions: [],
      nextCursor: undefined,
      loading: false,
    };
    const pickerWorkspaceClient = {
      workspaceByCwd: () => ({
        workspaceGit: vi.fn().mockResolvedValue(null),
        workspaceGitBranches: vi.fn().mockResolvedValue({ branches: [] }),
        workspaceGitCheckout: vi.fn().mockResolvedValue(undefined),
        workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
        workspaceGitPush: vi
          .fn()
          .mockResolvedValue({ success: true, output: '' }),
        workspaceGitPull: vi
          .fn()
          .mockResolvedValue({ success: true, output: '' }),
        listWorkspaceSessionsPage: listWorkspaceSessionsPageMock,
      }),
    };
    return {
      listWorkspaceSessionsPageMock,
      catalogState,
      pickerWorkspaceClient,
    };
  });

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

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogQuery: () => ({
    page: {
      sessions: catalogState.sessions,
      nextCursor: catalogState.nextCursor,
    },
    sessions: catalogState.sessions,
    nextCursor: catalogState.nextCursor,
    loading: catalogState.loading,
    error: undefined,
    stale: false,
    truncated: false,
    reload: vi.fn().mockResolvedValue(undefined),
  }),
  useSessionCatalogController: () => ({
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
}));

const { I18nProvider } = await import('../../i18n');
const { WorkspaceSection } = await import('./WorkspaceSection');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/repos/qwen-code',
    displayName: `Session ${id}`,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
    ...overrides,
  };
}

function makeWorkspace(): DaemonWorkspaceCapability {
  return {
    id: 'ws-qwen-code',
    cwd: '/repos/qwen-code',
    trusted: true,
    primary: false,
  };
}

function makeClient(groups: DaemonSessionGroup[] = []): DaemonClient {
  return {
    workspaceByCwd: vi.fn(() => ({
      workspaceGit: vi.fn().mockResolvedValue(null),
      workspaceGitBranches: vi.fn().mockResolvedValue({ branches: [] }),
      workspaceGitCheckout: vi.fn().mockResolvedValue(undefined),
      workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
      workspaceGitPush: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      workspaceGitPull: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      listWorkspaceSessionsPage: listWorkspaceSessionsPageMock,
      listSessionGroups: vi.fn().mockResolvedValue({
        groups,
        colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
      }),
    })),
  } as unknown as DaemonClient;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  listWorkspaceSessionsPageMock.mockReset();
  catalogState.sessions = [];
  catalogState.nextCursor = undefined;
  catalogState.loading = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function renderSection(options?: {
  language?: 'en' | 'zh-CN';
  organizationEnabled?: boolean;
  sessionGroups?: DaemonSessionGroup[];
  excludePinned?: boolean;
}) {
  const client = makeClient(options?.sessionGroups);
  const workspace = makeWorkspace();
  const buildElement = () => (
    <I18nProvider language={options?.language ?? 'en'}>
      <WorkspaceSection
        workspace={workspace}
        client={client}
        reloadToken={0}
        expanded={true}
        onExpandedChange={() => {}}
        untrustedLabel="Untrusted"
        readOnlyLabel="Read only"
        trustToOpenLabel="Trust"
        noSessionsLabel="No sessions"
        loadErrorLabel="Failed to load"
        organizationEnabled={options?.organizationEnabled ?? false}
        excludePinned={options?.excludePinned ?? false}
        onNewSession={() => {}}
        renderSession={(session) => (
          <div data-testid={`row-${session.sessionId}`}>
            {session.displayName}
          </div>
        )}
      />
    </I18nProvider>
  );
  act(() => {
    root.render(buildElement());
  });
  return {
    client,
    rerender: () => {
      act(() => {
        root.render(buildElement());
      });
    },
  };
}

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (btn) => btn.textContent?.trim() === text,
  );
}

describe('WorkspaceSection cursor pagination', () => {
  it('expands local page 1 first, then loads page 2 via nextCursor and reveals new sessions immediately', async () => {
    catalogState.sessions = Array.from({ length: 6 }, (_, i) =>
      makeSession(`p1-${i + 1}`),
    );
    catalogState.nextCursor = 'cursor-page-2';

    let resolvePage2!: (page: DaemonSessionListPage) => void;
    listWorkspaceSessionsPageMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePage2 = resolve;
        }),
    );

    renderSection();

    // Initially 5 of 6 local roots are shown, with local "Show 1 more".
    expect(container.querySelector('[data-testid="row-p1-6"]')).toBeNull();
    const showMoreLocal = findButtonByText('Show 1 more');
    expect(showMoreLocal).toBeTruthy();
    expect(findButtonByText('Load more')).toBeUndefined();

    // Expand local page 1 -> row 6 appears, button transitions to server "Load more".
    act(() => {
      showMoreLocal!.click();
    });
    expect(container.querySelector('[data-testid="row-p1-6"]')).not.toBeNull();
    expect(listWorkspaceSessionsPageMock).not.toHaveBeenCalled();

    const loadMoreBtn = findButtonByText('Load more');
    expect(loadMoreBtn).toBeTruthy();

    // Click "Load more" -> enters disabled loading state and calls daemon with cursor.
    act(() => {
      loadMoreBtn!.click();
    });
    expect(listWorkspaceSessionsPageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        pageSize: 1000,
        archiveState: 'active',
        cursor: 'cursor-page-2',
      }),
    );
    const loadingBtn = findButtonByText('Loading more…');
    expect(loadingBtn?.disabled).toBe(true);

    // Resolve page 2 with no further cursor -> sessions immediately appear and button disappears.
    await act(async () => {
      resolvePage2({
        sessions: [makeSession('p2-1'), makeSession('p2-2')],
        nextCursor: undefined,
      });
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="row-p2-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="row-p2-2"]')).not.toBeNull();
    expect(findButtonByText('Load more')).toBeUndefined();
  });

  it('shows localized zh-CN labels and recovers from a loadMore error on retry', async () => {
    catalogState.sessions = [makeSession('p1-1'), makeSession('p1-2')];
    catalogState.nextCursor = 'cursor-zh-2';
    listWorkspaceSessionsPageMock
      .mockRejectedValueOnce(new Error('502'))
      .mockResolvedValueOnce({
        sessions: [makeSession('p2-zh')],
        nextCursor: undefined,
      });

    renderSection({ language: 'zh-CN' });

    const loadMoreBtn = findButtonByText('加载更多');
    expect(loadMoreBtn).toBeTruthy();

    await act(async () => {
      loadMoreBtn!.click();
      await Promise.resolve();
    });
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe('加载更多会话失败，点击重试。');
    expect(findButtonByText('加载更多')).toBeTruthy();

    await act(async () => {
      findButtonByText('加载更多')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('[data-testid="row-p2-zh"]')).not.toBeNull();
    expect(findButtonByText('加载更多')).toBeUndefined();
  });

  it('shows workspace-level Load more in grouped mode and reveals new rows inside their group', async () => {
    catalogState.sessions = Array.from({ length: 5 }, (_, i) =>
      makeSession(`g1-${i + 1}`, { groupId: 'grp-1' }),
    );
    catalogState.nextCursor = 'cursor-grouped-2';
    listWorkspaceSessionsPageMock.mockResolvedValueOnce({
      sessions: [makeSession('g1-6', { groupId: 'grp-1' })],
      nextCursor: undefined,
    });

    renderSection({
      organizationEnabled: true,
      sessionGroups: [
        {
          id: 'grp-1',
          name: 'PRs',
          color: 'blue',
          order: 0,
          createdAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const group = container.querySelector('section[aria-label="PRs"]');
    expect(group?.querySelector('[data-testid="row-g1-1"]')).not.toBeNull();
    expect(group?.querySelector('[data-testid="row-g1-6"]')).toBeNull();
    const loadMoreBtn = findButtonByText('Load more');
    expect(loadMoreBtn).toBeTruthy();

    await act(async () => {
      loadMoreBtn!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const updatedGroup = container.querySelector('section[aria-label="PRs"]');
    expect(
      updatedGroup?.querySelector('[data-testid="row-g1-6"]'),
    ).not.toBeNull();
    expect(findButtonByText('Show 1 more')).toBeUndefined();
    expect(findButtonByText('Load more')).toBeUndefined();
  });

  it('auto-advances past pages whose only new rows are hidden pinned sessions', async () => {
    catalogState.sessions = [makeSession('p1-1')];
    catalogState.nextCursor = 'cursor-pinned-2';
    listWorkspaceSessionsPageMock
      .mockResolvedValueOnce({
        sessions: [makeSession('pin-2', { isPinned: true })],
        nextCursor: 'cursor-unpinned-3',
      })
      .mockResolvedValueOnce({
        sessions: [makeSession('p3-1')],
        nextCursor: undefined,
      });

    renderSection({ excludePinned: true });

    const loadMoreBtn = findButtonByText('Load more');
    expect(loadMoreBtn).toBeTruthy();
    await act(async () => {
      loadMoreBtn!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(listWorkspaceSessionsPageMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="row-pin-2"]')).toBeNull();
    expect(container.querySelector('[data-testid="row-p3-1"]')).not.toBeNull();
    expect(findButtonByText('Load more')).toBeUndefined();
  });

  it('hides the load-more error notice once page 1 no longer offers a continuation cursor', async () => {
    catalogState.sessions = [makeSession('p1-1')];
    catalogState.nextCursor = 'cursor-error-2';
    listWorkspaceSessionsPageMock.mockRejectedValueOnce(new Error('502'));

    const { rerender } = renderSection();
    await act(async () => {
      findButtonByText('Load more')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    catalogState.nextCursor = undefined;
    rerender();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(findButtonByText('Load more')).toBeUndefined();
  });

  it('reveals a page 2 larger than the local reveal step after a single Load more click', async () => {
    catalogState.sessions = [makeSession('p1-1'), makeSession('p1-2')];
    catalogState.nextCursor = 'cursor-large-page-2';
    listWorkspaceSessionsPageMock.mockResolvedValueOnce({
      sessions: Array.from({ length: 12 }, (_, i) =>
        makeSession(`p2-${i + 1}`),
      ),
      nextCursor: undefined,
    });

    renderSection();

    const loadMoreBtn = findButtonByText('Load more');
    expect(loadMoreBtn).toBeTruthy();
    await act(async () => {
      loadMoreBtn!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // All 12 fetched roots are immediately visible; the local +10 preview
    // step must not hide the last two behind another "Show more" click.
    expect(container.querySelector('[data-testid="row-p2-12"]')).not.toBeNull();
    expect(findButtonByText('Show 2 more')).toBeUndefined();
    expect(findButtonByText('Load more')).toBeUndefined();
  });
});
