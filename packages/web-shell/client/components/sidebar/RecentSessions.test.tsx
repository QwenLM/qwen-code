// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { DaemonCapabilityMissingError } from '@qwen-code/sdk/daemon';
import {
  RecentSessions,
  sortRecentSessions,
  type RecentSessionEntry,
} from './RecentSessions';
import {
  ServiceAvailabilityContext,
  type ServiceAvailabilityController,
  type ServiceAvailabilityState,
} from '../../utils/service-availability';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';

const { t } = vi.hoisted(() => ({ t: vi.fn((key: string) => key) }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t }) }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const session = (
  sessionId: string,
  updatedAt: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary => ({
  sessionId,
  workspaceCwd: '/project',
  displayName: sessionId,
  updatedAt,
  ...extra,
});

let root: Root;
let container: HTMLDivElement;
let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
let listStandaloneSessionsPage: ReturnType<typeof vi.fn>;
let listSessionsCatalog: ReturnType<typeof vi.fn>;
let stableClient: DaemonClient | undefined;
let onOpen: ReturnType<typeof vi.fn>;

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
}

async function render(
  currentSessionId = 'standalone',
  refreshPaused = false,
  renderSessionOverride?: (
    entry: RecentSessionEntry,
    ambiguousId: boolean,
  ) => ReactNode,
  sortBy?: 'updatedAt' | 'lastUserPromptAt' | 'recencyAt' | 'createdAt',
  scope?: {
    workspaces: DaemonWorkspaceCapability[];
    includeStandalone: boolean;
  },
  extra?: {
    batchCatalogEnabled?: boolean;
    groupByParent?: boolean;
    liveStateEnabled?: boolean;
    liveStateWorkspaceCwds?: readonly string[];
    refreshKey?: number;
    liveStateChangeToken?: number;
    onStandaloneSessionsChange?: (
      sessions: readonly DaemonSessionSummary[] | null,
    ) => void;
    consumeLiveStateDirtyWorkspaces?: () => ReadonlySet<string> | undefined;
  },
) {
  const client = (stableClient ??= {
    listWorkspaceSessionsPage,
    listStandaloneSessionsPage,
    listSessionsCatalog,
  } as unknown as DaemonClient);
  await act(async () =>
    root.render(
      <RecentSessions
        client={client}
        onNewSession={() => {}}
        newSessionDisabled={false}
        workspaces={
          scope?.workspaces ?? [
            { id: 'p', cwd: '/project', primary: true, trusted: true },
            { id: 'other', cwd: '/other', primary: false, trusted: true },
            {
              id: 'untrusted',
              cwd: '/untrusted',
              primary: false,
              trusted: false,
            },
          ]
        }
        includeStandalone={scope?.includeStandalone ?? true}
        sourceMetadataEnabled
        organizationEnabled
        groupByParent={extra?.groupByParent}
        batchCatalogEnabled={extra?.batchCatalogEnabled}
        liveStateEnabled={extra?.liveStateEnabled}
        liveStateWorkspaceCwds={extra?.liveStateWorkspaceCwds}
        currentSessionId={currentSessionId}
        refreshKey={extra?.refreshKey ?? 0}
        liveStateChangeToken={extra?.liveStateChangeToken}
        refreshPaused={refreshPaused}
        sortBy={sortBy}
        onStandaloneSessionsChange={extra?.onStandaloneSessionsChange}
        consumeLiveStateDirtyWorkspaces={extra?.consumeLiveStateDirtyWorkspaces}
        renderSession={
          renderSessionOverride ??
          ((entry) => (
            <button
              title={`${entry.session.displayName} · ${entry.workspaceCwd?.slice(1) ?? 'sidebar.noWorkspace'}`}
              onClick={() => onOpen(entry)}
            >
              {entry.session.displayName}
            </button>
          ))
        }
      />,
    ),
  );
}
function buttons() {
  return [
    ...container.querySelectorAll<HTMLButtonElement>(
      'button[title]:not([aria-label])',
    ),
  ];
}
async function click(button: HTMLButtonElement) {
  await act(async () => button.click());
}

beforeEach(() => {
  stableClient = undefined;
  t.mockClear();
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  listWorkspaceSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
  listStandaloneSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
  listSessionsCatalog = vi.fn().mockResolvedValue({ v: 1, workspaces: [] });
  onOpen = vi.fn();
  setDocumentHidden(false);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setDocumentHidden(false);
  vi.useRealTimers();
});

describe('recent sessions', () => {
  it('reports null rather than an empty list when the standalone fetch rejects', async () => {
    const reports: Array<readonly DaemonSessionSummary[] | null> = [];
    const onStandaloneSessionsChange = (
      sessions: readonly DaemonSessionSummary[] | null,
    ) => {
      reports.push(sessions);
    };
    const extra = { onStandaloneSessionsChange };
    listStandaloneSessionsPage.mockRejectedValue(new Error('unavailable'));
    await render('standalone', false, undefined, undefined, undefined, extra);
    expect(reports.length).toBeGreaterThan(0);
    // An emptied cache from a rejected fetch must fall back to the other
    // attention source, not overwrite it with a real-looking empty result.
    expect(reports.at(-1)).toBeNull();

    listStandaloneSessionsPage.mockResolvedValue({ sessions: [] });
    await render('standalone', false, undefined, undefined, undefined, {
      ...extra,
      refreshKey: 1,
    });
    expect(reports.at(-1)).toEqual([]);
  });

  it('keeps reporting null on a targeted reload after a rejected standalone fetch', async () => {
    const reports: Array<readonly DaemonSessionSummary[] | null> = [];
    let dirty: ReadonlySet<string> = new Set(['/project']);
    const extra = {
      onStandaloneSessionsChange: (
        sessions: readonly DaemonSessionSummary[] | null,
      ) => {
        reports.push(sessions);
      },
      consumeLiveStateDirtyWorkspaces: () => dirty,
    };
    listStandaloneSessionsPage.mockRejectedValue(new Error('unavailable'));
    await render('standalone', false, undefined, undefined, undefined, extra);
    expect(reports.at(-1)).toBeNull();

    // A live-state wake refetches only the dirty workspaces, so the emptied
    // standalone cache stays invalid and must still not be reported as real.
    await render('standalone', false, undefined, undefined, undefined, {
      ...extra,
      liveStateChangeToken: 1,
    });
    expect(reports.at(-1)).toBeNull();

    // The next full poll succeeds, which is what makes the cache valid again.
    listStandaloneSessionsPage.mockResolvedValue({ sessions: [] });
    dirty = new Set();
    await render('standalone', false, undefined, undefined, undefined, {
      ...extra,
      liveStateChangeToken: 2,
    });
    expect(reports.at(-1)).toEqual([]);
  });

  it('merges independent workspace and standalone catalogs by activity and opens each scope', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [
        session(
          'same-id',
          cwd === '/other' ? '2026-10-20T12:00:00Z' : '2026-10-20T10:00:00Z',
          { isPinned: false },
        ),
      ],
    }));
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        session('standalone', '2026-10-20T11:00:00Z', {
          sourceType: 'standalone',
        }),
      ],
    });
    await render();
    expect(buttons().map((button) => button.title)).toEqual([
      'same-id · other',
      'standalone · sidebar.noWorkspace',
      'same-id · project',
    ]);
    expect(listWorkspaceSessionsPage.mock.calls.map((call) => call[0])).toEqual(
      ['/project', '/other'],
    );
    expect(listWorkspaceSessionsPage.mock.calls[0][1]).toMatchObject({
      sourceType: 'default',
      archiveState: 'active',
    });
    expect(listWorkspaceSessionsPage.mock.calls[0][1]).toMatchObject({
      view: 'organized',
      group: 'all',
    });
    await click(buttons()[0]);
    expect(onOpen.mock.lastCall?.[0].workspaceCwd).toBe('/other');
    await click(buttons()[1]);
    expect(onOpen.mock.lastCall?.[0].workspaceCwd).toBeUndefined();
  });

  it('continues past pages containing only excluded sessions and deduplicates', async () => {
    listWorkspaceSessionsPage.mockImplementation(
      async (cwd: string, options: { cursor?: string }) => {
        if (cwd !== '/project') return { sessions: [] };
        if (options.cursor)
          return {
            sessions: [
              session('valid', '2026-10-20'),
              session('valid', '2026-10-20'),
            ],
          };
        return {
          nextCursor: 'next',
          sessions: [
            session('child', '2026-10-21', { parentSessionId: 'parent' }),
            session('pinned', '2026-10-21', { isPinned: true }),
            session('archived', '2026-10-21', { isArchived: true }),
            session('channel', '2026-10-21', { sourceType: 'channel' }),
            session('live', '2026-10-21', { sourceId: 'realtime_voice:call' }),
          ],
        };
      },
    );
    await render();
    expect(buttons().map((button) => button.title)).toEqual([
      'valid · project',
    ]);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/project',
      expect.objectContaining({ cursor: 'next' }),
      { signal: expect.any(AbortSignal) },
    );
  });

  it('does not render stale rows while the workspace scope changes', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [session(`${cwd}-row`, '2026-10-20T12:00:00Z')],
    }));
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('standalone-row', '2026-10-20T11:00:00Z')],
    });
    const renderRows = vi.fn((entry: RecentSessionEntry) => (
      <button title={entry.workspaceCwd ?? 'standalone'}>
        {entry.session.displayName}
      </button>
    ));
    await render('standalone', false, renderRows);
    renderRows.mockClear();
    listWorkspaceSessionsPage.mockReturnValue(new Promise(() => {}));
    await render('standalone', false, renderRows, undefined, {
      workspaces: [
        { id: 'other', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    });
    const renderedScopes = renderRows.mock.calls.map(
      ([entry]) => entry.workspaceCwd,
    );
    expect(renderedScopes).not.toContain('/project');
    expect(renderedScopes).not.toContain(undefined);
  });

  it('keeps existing row nodes visible while a session switch refresh is pending', async () => {
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('chat', '2026-10-20')],
    });
    await render();
    const row = buttons()[0];
    listStandaloneSessionsPage.mockReturnValue(new Promise(() => {}));
    await render('another-chat');
    expect(buttons()[0]).toBe(row);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('keeps rows while switching and discards an obsolete in-flight catalog response', async () => {
    vi.useFakeTimers();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('chat', '2026-10-20')],
    });
    await render();
    const row = buttons()[0];
    let resolvePage!: (page: { sessions: DaemonSessionSummary[] }) => void;
    listStandaloneSessionsPage.mockReturnValue(
      new Promise((resolve) => {
        resolvePage = resolve;
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    const calls = listStandaloneSessionsPage.mock.calls.length;
    await render('next-chat', true);
    await act(async () => {
      resolvePage({ sessions: [] });
    });
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(buttons()[0]).toBe(row);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(calls);
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('next-chat', '2026-10-21')],
    });
    await render('next-chat', false);
    expect(buttons()[0].textContent).toBe('next-chat');
  });

  it('shows zero in the expanded heading only after an empty load succeeds', async () => {
    const pending = Promise.withResolvers<never>();
    listStandaloneSessionsPage.mockReturnValueOnce(pending.promise);
    await render();
    const toggle = container.querySelector('button')!;
    expect(container.textContent).toContain('common.loading');
    expect(toggle.textContent).not.toContain('0');

    await act(async () => pending.reject(new Error('unavailable')));
    expect(container.textContent).toContain('sidebar.loadFailed');
    expect(toggle.textContent).not.toContain('0');
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'sidebar.loadFailed',
      )!,
    );
    expect(toggle.textContent).toContain('0');
    expect(toggle.getAttribute('aria-description')).toBe('sidebar.noSessions');
    expect(container.textContent).not.toContain('sidebar.noSessions');
    await click(toggle);
    expect(toggle.textContent).not.toContain('0');
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('chat', '2026-10-20', { sourceType: 'standalone' })],
    });
    await click(toggle);
    expect(buttons()[0].textContent).toBe('chat');
    expect(toggle.textContent).not.toContain('0');
    expect(toggle.hasAttribute('aria-description')).toBe(false);
  });

  it('persists an expanded-to-collapsed-to-expanded round trip across remounts', async () => {
    const key = 'qwen.web-shell.sidebar.workspace-expanded:recent-sessions';
    window.localStorage.setItem(key, 'true');
    await render();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);

    await click(container.querySelector<HTMLButtonElement>('button')!);
    expect(window.localStorage.getItem(key)).toBe('false');
    await act(async () => root.unmount());
    root = createRoot(container);
    listWorkspaceSessionsPage.mockClear();
    listStandaloneSessionsPage.mockClear();
    await render();
    expect(
      container.querySelector('button')?.getAttribute('aria-expanded'),
    ).toBe('false');
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();

    await click(container.querySelector<HTMLButtonElement>('button')!);
    expect(window.localStorage.getItem(key)).toBe('true');
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    root = createRoot(container);
    listWorkspaceSessionsPage.mockClear();
    listStandaloneSessionsPage.mockClear();
    await render();
    expect(
      container.querySelector('button')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
  });

  it('stops polling while collapsed and reads again when expanded', async () => {
    vi.useFakeTimers();
    await render();
    await click(container.querySelector<HTMLButtonElement>('button')!);
    listWorkspaceSessionsPage.mockClear();
    listStandaloneSessionsPage.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
    await click(container.querySelector<HTMLButtonElement>('button')!);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
  });

  it('keeps successful sources visible when another fails and supports retry', async () => {
    listWorkspaceSessionsPage.mockRejectedValue(
      new Error('workspace unavailable'),
    );
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        session('standalone', '2026-10-20', { sourceType: 'standalone' }),
      ],
    });
    await render();
    expect(buttons()).toHaveLength(1);
    const retry = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'sidebar.loadFailed')!;
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [session('recovered', '2026-10-21')],
    });
    await click(retry);
    expect(
      buttons().some((button) => button.title.startsWith('recovered')),
    ).toBe(true);
    expect(container.textContent).not.toContain('sidebar.loadFailed');
  });

  it('shows five previews, expands in steps to twenty, and refreshes activity order', async () => {
    vi.useFakeTimers();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: Array.from({ length: 25 }, (_, i) =>
        session(`chat-${i}`, `2026-10-${String(i + 1).padStart(2, '0')}`, {
          sourceType: 'standalone',
        }),
      ),
    });
    await render();
    expect(buttons()).toHaveLength(5);
    const expand = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      )!;
    await click(expand());
    expect(buttons()).toHaveLength(15);
    await click(expand());
    expect(buttons()).toHaveLength(20);
    expect(expand()).toBeUndefined();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('newest', '2026-10-26', { sourceType: 'standalone' })],
    });
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(buttons()[0].title).toBe('newest · sidebar.noWorkspace');
  });

  it('resets the expansion when the Recent section collapses', async () => {
    vi.useFakeTimers();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: Array.from({ length: 25 }, (_, i) =>
        session(`chat-${i}`, `2026-10-${String(i + 1).padStart(2, '0')}`, {
          sourceType: 'standalone',
        }),
      ),
    });
    await render();
    const expand = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      );
    await click(expand()!);
    expect(buttons()).toHaveLength(15);
    const header = container.querySelector<HTMLButtonElement>('button')!;
    await click(header);
    await click(header);
    expect(buttons()).toHaveLength(5);
    expect(expand()).toBeDefined();
  });

  it('resets the expansion when the sort changes', async () => {
    vi.useFakeTimers();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: Array.from({ length: 25 }, (_, i) =>
        session(`chat-${i}`, `2026-10-${String(i + 1).padStart(2, '0')}`, {
          sourceType: 'standalone',
        }),
      ),
    });
    await render();
    const expand = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      );
    await click(expand()!);
    expect(buttons()).toHaveLength(15);
    await render('standalone', false, undefined, 'lastUserPromptAt');
    expect(buttons()).toHaveLength(5);
    expect(expand()).toBeDefined();
  });

  it('omits the expand button when no renderable row is hidden', async () => {
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: Array.from({ length: 6 }, (_, i) =>
        session(`chat-${i}`, `2026-10-${String(20 - i).padStart(2, '0')}`, {
          sourceType: 'standalone',
          ...(i === 5 ? { displayName: 'null-me' } : {}),
        }),
      ),
    });
    await render('standalone', false, (entry) =>
      entry.session.displayName === 'null-me' ? null : (
        <button title={entry.session.displayName}>
          {entry.session.displayName}
        </button>
      ),
    );
    expect(buttons()).toHaveLength(5);
    expect(
      [...container.querySelectorAll('button')].some(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      ),
    ).toBe(false);
  });

  it('labels the renderable remainder, not the raw entry count', async () => {
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: Array.from({ length: 8 }, (_, i) =>
        session(`chat-${i}`, `2026-10-${String(20 - i).padStart(2, '0')}`, {
          sourceType: 'standalone',
          ...(i === 6 ? { displayName: 'null-me' } : {}),
        }),
      ),
    });
    await render('standalone', false, (entry) =>
      entry.session.displayName === 'null-me' ? null : (
        <button title={entry.session.displayName}>
          {entry.session.displayName}
        </button>
      ),
    );
    expect(buttons()).toHaveLength(5);
    expect(t).toHaveBeenCalledWith('sidebar.showMoreSessions', { count: 2 });
    const expand = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      )!;
    await click(expand());
    expect(buttons()).toHaveLength(7);
    expect(expand()).toBeUndefined();
  });

  it.each([false, true])(
    'batches multi-workspace reads with parent sorting enabled: %s',
    async (groupByParent) => {
      vi.useFakeTimers();
      listSessionsCatalog.mockResolvedValue({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            sessions: [session('p1', '2026-10-20T10:00:00Z')],
          },
          {
            workspace: '/other',
            cwd: '/other',
            sessions: [session('o1', '2026-10-20T12:00:00Z')],
          },
        ],
      });
      listStandaloneSessionsPage.mockResolvedValue({
        sessions: [
          session('s1', '2026-10-20T11:00:00Z', { sourceType: 'standalone' }),
        ],
      });

      await render(undefined, false, undefined, undefined, undefined, {
        batchCatalogEnabled: true,
        groupByParent,
      });
      expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
      expect(listSessionsCatalog).toHaveBeenCalledWith(
        {
          workspaces: [{ workspace: '/project' }, { workspace: '/other' }],
          options: {
            archiveState: 'active',
            ...(groupByParent ? { groupByParent: true } : {}),
            view: 'organized',
            group: 'all',
            pageSize: 50,
            sourceType: 'default',
          },
        },
        { signal: expect.any(AbortSignal) },
      );
      expect(listSessionsCatalog.mock.calls[0]?.[1]?.signal.aborted).toBe(
        false,
      );
      expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
      expect(buttons().map((button) => button.title)).toEqual([
        'o1 · other',
        's1 · sidebar.noWorkspace',
        'p1 · project',
      ]);

      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
      expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    },
  );

  it('reuses unchanged member pages and merges changed members on the next conditional refresh', async () => {
    vi.useFakeTimers();
    listSessionsCatalog
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            workspaceId: 'p',
            cwd: '/project',
            etag: 'W/"project-v1"',
            sessions: [session('p1', '2026-10-20T10:00:00Z')],
          },
          {
            workspace: '/other',
            workspaceId: 'other',
            cwd: '/other',
            etag: 'W/"other-v1"',
            sessions: [session('o1', '2026-10-20T11:00:00Z')],
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            workspaceId: 'p',
            cwd: '/project',
            ok: true,
            status: 304,
            notModified: true,
            etag: 'W/"project-v1"',
          },
          {
            workspace: '/other',
            workspaceId: 'other',
            cwd: '/other',
            etag: 'W/"other-v2"',
            sessions: [session('o2', '2026-10-20T12:00:00Z')],
          },
        ],
      });

    await render(undefined, false, undefined, undefined, undefined, {
      batchCatalogEnabled: true,
    });
    await act(async () => vi.advanceTimersByTimeAsync(10_000));

    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    expect(listSessionsCatalog.mock.calls[1]![0].workspaces).toEqual([
      { workspace: '/project', etag: 'W/"project-v1"' },
      { workspace: '/other', etag: 'W/"other-v1"' },
    ]);
    expect(buttons().map((button) => button.title)).toEqual([
      'o2 · other',
      'p1 · project',
    ]);
  });

  it.each(['W/"missing-cache"', undefined])(
    'falls back to single-workspace GET when notModified arrives without a cached page (etag: %s)',
    async (etag) => {
      listSessionsCatalog.mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            workspaceId: 'p',
            cwd: '/project',
            ok: true,
            status: 304,
            notModified: true,
            ...(etag ? { etag } : {}),
          },
          {
            workspace: '/other',
            workspaceId: 'other',
            cwd: '/other',
            sessions: [session('o1', '2026-10-20T11:00:00Z')],
          },
        ],
      });
      listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [session('p1', '2026-10-20T10:00:00Z')],
      });

      await render(undefined, false, undefined, undefined, undefined, {
        batchCatalogEnabled: true,
      });

      expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
      expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
        '/project',
        expect.any(Object),
        { signal: expect.any(AbortSignal) },
      );
      expect(buttons().map((button) => button.title)).toEqual([
        'o1 · other',
        'p1 · project',
      ]);
    },
  );

  it('replays the page sent with a validator even after another chunk evicts it', async () => {
    vi.useFakeTimers();
    const workspaces = Array.from({ length: 260 }, (_, i) => ({
      id: `ws-${i}`,
      cwd: `/ws-${i}`,
      primary: i === 0,
      trusted: true,
    }));
    listSessionsCatalog.mockImplementation(
      async ({
        workspaces,
      }: {
        workspaces: Array<{ workspace: string; etag?: string }>;
      }) => ({
        workspaces: workspaces.map(({ workspace, etag }) =>
          etag
            ? {
                workspace,
                cwd: workspace,
                ok: true,
                status: 304,
                notModified: true,
                etag,
              }
            : {
                workspace,
                cwd: workspace,
                etag: `W/"${workspace}"`,
                sessions:
                  workspace === '/ws-64'
                    ? [session('kept', '2026-10-20T12:00:00Z')]
                    : [],
              },
        ),
      }),
    );
    await render(
      undefined,
      false,
      undefined,
      undefined,
      { workspaces, includeStandalone: false },
      { batchCatalogEnabled: true },
    );
    expect(listSessionsCatalog).toHaveBeenCalledTimes(5);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));

    // The 200-page cache retained chunks 2–5. Chunk 1 completes first and
    // evicts chunk 2 after its validators have already gone out.
    expect(listSessionsCatalog).toHaveBeenCalledTimes(10);
    expect(listSessionsCatalog.mock.calls[5]![0].workspaces[0]).toEqual({
      workspace: '/ws-0',
    });
    expect(listSessionsCatalog.mock.calls[6]![0].workspaces[0]).toEqual({
      workspace: '/ws-64',
      etag: 'W/"/ws-64"',
    });
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(buttons().map((button) => button.title)).toEqual(['kept · ws-64']);
  });

  it('clears cached validators and retries every chunk unconditionally on HTTP 400 from an older daemon', async () => {
    vi.useFakeTimers();
    const manyWorkspaces: DaemonWorkspaceCapability[] = Array.from(
      { length: 66 },
      (_, i) => ({
        id: `ws-${i}`,
        cwd: `/ws-${i}`,
        primary: i === 0,
        trusted: true,
      }),
    );
    let rejectConditional = false;
    listSessionsCatalog.mockImplementation(
      async (req: {
        workspaces: Array<{ workspace: string; etag?: string }>;
      }) => {
        if (rejectConditional && req.workspaces.some((entry) => entry.etag)) {
          throw Object.assign(new Error('Invalid selector'), { status: 400 });
        }
        return {
          v: 1,
          workspaces: req.workspaces.map((entry) => {
            const index = Number(entry.workspace.slice('/ws-'.length));
            return {
              workspace: entry.workspace,
              cwd: entry.workspace,
              ...(rejectConditional ? {} : { etag: `W/"etag-${index}"` }),
              sessions: [
                session(
                  `s-${index}`,
                  new Date(Date.UTC(2026, 10, 1, 0, index, 0)).toISOString(),
                ),
              ],
            };
          }),
        };
      },
    );

    await render(
      undefined,
      false,
      undefined,
      undefined,
      { workspaces: manyWorkspaces, includeStandalone: false },
      { batchCatalogEnabled: true },
    );
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);

    rejectConditional = true;
    await act(async () => vi.advanceTimersByTimeAsync(10_000));

    // Both chunks initially sent learned validators, got 400, cleared the
    // cache, and retried unconditionally in the next iteration.
    expect(listSessionsCatalog).toHaveBeenCalledTimes(6);
    expect(
      listSessionsCatalog.mock.calls[4]![0].workspaces.every(
        (entry: { etag?: string }) => entry.etag === undefined,
      ),
    ).toBe(true);
    expect(
      listSessionsCatalog.mock.calls[5]![0].workspaces.every(
        (entry: { etag?: string }) => entry.etag === undefined,
      ),
    ).toBe(true);
    expect(buttons()[0]?.title).toBe('s-65 · ws-65');
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
  });

  it('treats malformed notModified: false members as normal pages instead of conditional hits', async () => {
    listSessionsCatalog.mockResolvedValueOnce({
      v: 1,
      workspaces: [
        {
          workspace: '/project',
          workspaceId: 'p',
          cwd: '/project',
          notModified: false,
          sessions: [session('p1', '2026-10-20T10:00:00Z')],
        },
        {
          workspace: '/other',
          workspaceId: 'other',
          cwd: '/other',
          sessions: [session('o1', '2026-10-20T11:00:00Z')],
        },
      ],
    });

    await render(undefined, false, undefined, undefined, undefined, {
      batchCatalogEnabled: true,
    });

    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    expect(buttons().map((button) => button.title)).toEqual([
      'o1 · other',
      'p1 · project',
    ]);
  });

  it('drops the stale cache entry and retries unconditionally when notModified returns a rotated validator', async () => {
    vi.useFakeTimers();
    listSessionsCatalog
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            workspaceId: 'p',
            cwd: '/project',
            sessions: [session('p-v1', '2026-10-20T10:00:00Z')],
            etag: 'W/"project-v1"',
          },
          {
            workspace: '/other',
            workspaceId: 'other',
            cwd: '/other',
            sessions: [session('o1', '2026-10-20T11:00:00Z')],
            etag: 'W/"other-v1"',
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            workspaceId: 'p',
            cwd: '/project',
            ok: true,
            status: 304,
            notModified: true,
            etag: 'W/"project-rotated-v2"',
          },
          {
            workspace: '/other',
            workspaceId: 'other',
            cwd: '/other',
            ok: true,
            status: 304,
            notModified: true,
            etag: 'W/"other-v1"',
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            workspaceId: 'p',
            cwd: '/project',
            sessions: [session('p-v2', '2026-10-20T12:00:00Z')],
            etag: 'W/"project-v2"',
          },
        ],
      });

    await render(undefined, false, undefined, undefined, undefined, {
      batchCatalogEnabled: true,
    });
    expect(buttons().map((button) => button.title)).toEqual([
      'o1 · other',
      'p-v1 · project',
    ]);

    await act(async () => vi.advanceTimersByTimeAsync(10_000));

    // Call 1: initial full read. Call 2: conditional read with v1 etags,
    // /project receives a mismatched rotated validator while /other replays.
    // Call 3: /project retries unconditionally (no etag) within the same pass.
    expect(listSessionsCatalog).toHaveBeenCalledTimes(3);
    expect(listSessionsCatalog.mock.calls[1]![0].workspaces).toEqual([
      { workspace: '/project', etag: 'W/"project-v1"' },
      { workspace: '/other', etag: 'W/"other-v1"' },
    ]);
    expect(listSessionsCatalog.mock.calls[2]![0].workspaces).toEqual([
      { workspace: '/project' },
    ]);
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(buttons().map((button) => button.title)).toEqual([
      'p-v2 · project',
      'o1 · other',
    ]);
  });

  it('chunks POST /sessions/catalog requests to at most 64 workspaces per call and merges the tail chunk', async () => {
    const manyWorkspaces: DaemonWorkspaceCapability[] = Array.from(
      { length: 70 },
      (_, i) => ({
        id: `ws-${i}`,
        cwd: `/ws-${i}`,
        primary: i === 0,
        trusted: true,
      }),
    );
    // Stamp by global workspace index so the tail chunk (ws-64…ws-69) holds
    // the newest sessions: dropping tail members must change the rendered rows.
    listSessionsCatalog.mockImplementation(
      async (req: { workspaces: Array<{ workspace: string }> }) => ({
        v: 1,
        workspaces: req.workspaces.map((member) => {
          const index = Number(member.workspace.slice('/ws-'.length));
          return {
            workspace: member.workspace,
            cwd: member.workspace,
            sessions: [
              session(
                `sess-${member.workspace.slice(1)}`,
                new Date(Date.UTC(2026, 10, 1, 0, index, 0)).toISOString(),
              ),
            ],
          };
        }),
      }),
    );

    await render(
      undefined,
      false,
      undefined,
      undefined,
      { workspaces: manyWorkspaces, includeStandalone: false },
      { batchCatalogEnabled: true },
    );

    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    expect(listSessionsCatalog.mock.calls[0]![0].workspaces).toEqual(
      manyWorkspaces.slice(0, 64).map((workspace) => ({
        workspace: workspace.cwd,
      })),
    );
    expect(listSessionsCatalog.mock.calls[1]![0].workspaces).toEqual(
      manyWorkspaces.slice(64).map((workspace) => ({
        workspace: workspace.cwd,
      })),
    );
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(buttons().map((button) => button.title)).toEqual([
      'sess-ws-69 · ws-69',
      'sess-ws-68 · ws-68',
      'sess-ws-67 · ws-67',
      'sess-ws-66 · ws-66',
      'sess-ws-65 · ws-65',
    ]);
  });

  it('continues batch pagination only for workspaces that still need more unexcluded sessions', async () => {
    // Seed 20 pinned (excluded) rows on page 1 so raw `state.entries.length >= 20`
    // would wrongly stop paging, proving continuation counts eligible rows only.
    const twentyPinned = Array.from({ length: 20 }, (_, i) =>
      session(`pinned-${i}`, '2026-10-20T12:00:00Z', { isPinned: true }),
    );
    listSessionsCatalog
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            sessions: twentyPinned,
            nextCursor: 'cursor-page-2',
          },
          {
            workspace: '/other',
            cwd: '/other',
            sessions: [session('o1', '2026-10-20T11:00:00Z')],
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            sessions: [session('p2', '2026-10-20T13:00:00Z')],
          },
        ],
      });

    await render(
      undefined,
      false,
      undefined,
      undefined,
      {
        workspaces: [
          { id: 'p', cwd: '/project', primary: true, trusted: true },
          { id: 'o', cwd: '/other', primary: false, trusted: true },
        ],
        includeStandalone: false,
      },
      { batchCatalogEnabled: true },
    );

    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    expect(listSessionsCatalog.mock.calls[1]![0].workspaces).toEqual([
      { workspace: '/project', cursor: 'cursor-page-2' },
    ]);
    expect(buttons().map((button) => button.title)).toEqual([
      'p2 · project',
      'o1 · other',
    ]);
  });

  it('falls back to per-workspace reads when POST /sessions/catalog returns 404 and remembers unsupported clients', async () => {
    vi.useFakeTimers();
    listSessionsCatalog.mockRejectedValue(
      Object.assign(new Error('Not Found'), { status: 404 }),
    );
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [
        session(
          cwd === '/project' ? 'p1' : 'o1',
          cwd === '/project' ? '2026-10-20T12:00:00Z' : '2026-10-20T11:00:00Z',
        ),
      ],
    }));

    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
    });

    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('sidebar.loadFailed');
    expect(buttons().map((button) => button.title)).toEqual([
      'p1 · project',
      'o1 · other',
    ]);

    // Subsequent poll ticks stay on the per-workspace fallback without hitting 404 again.
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(4);

    // Re-advertising the capability must clear the remembered unsupported
    // client (same instance), so batching is attempted again instead of
    // parking this session in the fan-out fallback forever.
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: false,
    });
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
    });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
  });

  it('falls back only for a 413 member error and keeps transient 500 batch errors retryable via batch', async () => {
    listSessionsCatalog
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            error: {
              code: 'catalog_response_too_large',
              status: 413,
              message: 'too large',
            },
          },
          {
            workspace: '/other',
            cwd: '/other',
            sessions: [session('o1', '2026-10-20T11:00:00Z')],
          },
        ],
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('Internal Error'), { status: 500 }),
      )
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            sessions: [session('p-ok', '2026-10-20T13:00:00Z')],
          },
          {
            workspace: '/other',
            cwd: '/other',
            sessions: [session('o1', '2026-10-20T11:00:00Z')],
          },
        ],
      });
    listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: [session('p-fallback', '2026-10-20T12:00:00Z')],
    });

    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 0,
    });
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(listWorkspaceSessionsPage.mock.calls[0]![0]).toBe('/project');
    expect(buttons().map((button) => button.title)).toEqual([
      'p-fallback · project',
      'o1 · other',
    ]);

    // Trigger a refresh that hits a transient 500; retry must still use listSessionsCatalog.
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 1,
    });
    const retry = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'sidebar.loadFailed');
    expect(retry).toBeDefined();
    await click(retry!);
    expect(listSessionsCatalog).toHaveBeenCalledTimes(3);
    expect(buttons().map((button) => button.title)).toEqual([
      'p-ok · project',
      'o1 · other',
    ]);
  });

  it('pauses periodic polling while document.hidden is true and refreshes immediately on return to visible', async () => {
    vi.useFakeTimers();
    listSessionsCatalog.mockResolvedValue({
      v: 1,
      workspaces: [
        {
          workspace: '/project',
          cwd: '/project',
          sessions: [session('p1', '2026-10-20T10:00:00Z')],
        },
        {
          workspace: '/other',
          cwd: '/other',
          sessions: [session('o1', '2026-10-20T11:00:00Z')],
        },
      ],
    });

    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    // Hide tab: no polling occurs over 60 seconds.
    setDocumentHidden(true);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    // Return to visible: immediate refresh fires and periodic polling resumes.
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);

    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(3);
  });

  it('does not wake on mount when the sidebar already carries a live-state token', async () => {
    vi.useFakeTimers();
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    listSessionsCatalog.mockResolvedValue({
      v: 1,
      workspaces: [
        {
          workspace: '/project',
          cwd: '/project',
          sessions: [session('p1', '2026-10-20T10:00:00Z')],
        },
        { workspace: '/other', cwd: '/other', sessions: [] },
      ],
    });

    // The list is conditionally rendered, so it remounts while the sidebar
    // still holds a non-zero token. Seeding the ref from the prop is what stops
    // that remount from looking like a fresh wake and scheduling a second read.
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      liveStateChangeToken: 5,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
  });

  it('drops live-state wakes while hidden and reloads once on return to visible', async () => {
    vi.useFakeTimers();
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    listSessionsCatalog.mockResolvedValue({
      v: 1,
      workspaces: [
        {
          workspace: '/project',
          cwd: '/project',
          sessions: [session('p1', '2026-10-20T10:00:00Z')],
        },
        { workspace: '/other', cwd: '/other', sessions: [] },
      ],
    });

    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      liveStateChangeToken: 0,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    setDocumentHidden(true);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // An in-flight live-state response can still land after the tab hides, so
    // the token keeps advancing. None of those wakes may issue a read.
    for (const token of [1, 2, 3]) {
      await render(undefined, false, undefined, undefined, scope, {
        batchCatalogEnabled: true,
        liveStateChangeToken: token,
      });
    }
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
  });

  it('commits an in-flight reload that outlives live-state wakes and coalesces them into one follow-up', async () => {
    vi.useFakeTimers();
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    const page = (id: string, at: string) => ({
      v: 1,
      workspaces: [
        {
          workspace: '/project',
          cwd: '/project',
          sessions: [session(id, at)],
        },
        { workspace: '/other', cwd: '/other', sessions: [] },
      ],
    });
    const resolvers: Array<() => void> = [];
    listSessionsCatalog.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve(page('p1', '2026-10-20T10:00:00Z')));
        }),
    );
    listSessionsCatalog.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve(page('p2', '2026-10-20T12:00:00Z')));
        }),
    );
    listSessionsCatalog.mockResolvedValue(page('p3', '2026-10-20T13:00:00Z'));

    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      liveStateChangeToken: 0,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    expect(buttons()).toEqual([]);

    // Three wakes land while the first reload is still in flight. Each must be
    // absorbed, not restart the effect: a restart discards the pending rows.
    for (const token of [1, 2, 3]) {
      await render(undefined, false, undefined, undefined, scope, {
        batchCatalogEnabled: true,
        liveStateChangeToken: token,
      });
    }
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvers[0]?.();
    });
    // The slow load still commits its own rows instead of being abandoned,
    // and exactly one coalesced follow-up is now in flight (not one per wake).
    expect(buttons().map((button) => button.title)).toEqual(['p1 · project']);
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvers[1]?.();
    });
    expect(buttons().map((button) => button.title)).toEqual(['p2 · project']);
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);

    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(3);
  });

  it('refreshes immediately on a live-state wake while idle, without waiting for the poll interval', async () => {
    vi.useFakeTimers();
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    listSessionsCatalog.mockResolvedValue({
      v: 1,
      workspaces: [
        {
          workspace: '/project',
          cwd: '/project',
          sessions: [session('p1', '2026-10-20T10:00:00Z')],
        },
        { workspace: '/other', cwd: '/other', sessions: [] },
      ],
    });

    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      liveStateChangeToken: 0,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      liveStateChangeToken: 1,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);

    // A re-render that does not advance the token must not reload.
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      liveStateChangeToken: 1,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
  });

  it('aborts the in-flight batch catalog request when the list unmounts', async () => {
    vi.useFakeTimers();
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    listSessionsCatalog.mockImplementation(() => new Promise(() => {}));

    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
    });
    const signal = listSessionsCatalog.mock.calls[0]?.[1]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);

    await act(async () => root.unmount());
    expect(signal.aborted).toBe(true);
  });

  it('defers initial polling when mounted hidden until the tab becomes visible', async () => {
    vi.useFakeTimers();
    setDocumentHidden(true);
    listSessionsCatalog.mockResolvedValue({
      v: 1,
      workspaces: [
        {
          workspace: '/project',
          cwd: '/project',
          sessions: [session('p1', '2026-10-20T10:00:00Z')],
        },
        {
          workspace: '/other',
          cwd: '/other',
          sessions: [],
        },
      ],
    });
    await render(
      undefined,
      false,
      undefined,
      undefined,
      {
        workspaces: [
          { id: 'p', cwd: '/project', primary: true, trusted: true },
          { id: 'o', cwd: '/other', primary: false, trusted: true },
        ],
        includeStandalone: false,
      },
      { batchCatalogEnabled: true },
    );
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(listSessionsCatalog).not.toHaveBeenCalled();

    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    expect(buttons().map((button) => button.title)).toEqual(['p1 · project']);
  });

  it('uses the 60s live-state idle cadence only while every trusted workspace live-state channel is healthy, falling back to 10s when unavailable', async () => {
    vi.useFakeTimers();
    listSessionsCatalog.mockResolvedValue({
      v: 1,
      workspaces: [
        { workspace: '/project', cwd: '/project', sessions: [] },
        { workspace: '/other', cwd: '/other', sessions: [] },
      ],
    });
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    const liveState = {
      batchCatalogEnabled: true,
      liveStateEnabled: true,
      liveStateWorkspaceCwds: ['/project', '/other'],
    };

    // Before live-state channels have delivered snapshots, cadence stays at 10s.
    await render(undefined, false, undefined, undefined, scope, {
      ...liveState,
      refreshKey: 0,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);

    // Once every trusted workspace's live-state channel is healthy, idle cadence lengthens to 60s.
    const store = getSessionCatalogStore(stableClient!);
    await act(async () => {
      store.applyLiveState('/project', []);
      store.applyLiveState('/other', []);
    });
    await act(async () => vi.advanceTimersByTimeAsync(59_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(3);

    // Explicit refreshKey still refreshes immediately.
    await render(undefined, false, undefined, undefined, scope, {
      ...liveState,
      refreshKey: 1,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(4);

    // Dropping one workspace's live-state channel falls back to 10s immediately.
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(4);
    await act(async () => {
      store.markWorkspaceLiveStateUnavailable('/project');
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(5);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(6);
  });

  it('keeps the 10s cadence when standalone rows are shown even if live-state covers every trusted workspace', async () => {
    vi.useFakeTimers();
    listSessionsCatalog.mockResolvedValue({
      v: 1,
      workspaces: [
        { workspace: '/project', cwd: '/project', sessions: [] },
        { workspace: '/other', cwd: '/other', sessions: [] },
      ],
    });
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: true,
    };
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      liveStateEnabled: true,
      liveStateWorkspaceCwds: ['/project', '/other'],
    });
    const store = getSessionCatalogStore(stableClient!);
    await act(async () => {
      store.applyLiveState('/project', []);
      store.applyLiveState('/other', []);
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    // Standalone sessions have no live-state channel: a second read must land
    // at 10s, not wait for the 60s workspace-only idle cadence.
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(2);
  });

  it('keeps single-workspace reads on GET listWorkspaceSessionsPage even when batchCatalogEnabled is true', async () => {
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [session('only-1', '2026-10-20T12:00:00Z')],
    });
    await render(
      undefined,
      false,
      undefined,
      undefined,
      {
        workspaces: [
          { id: 'p', cwd: '/project', primary: true, trusted: true },
        ],
        includeStandalone: false,
      },
      { batchCatalogEnabled: true },
    );
    expect(listSessionsCatalog).not.toHaveBeenCalled();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(buttons().map((button) => button.title)).toEqual([
      'only-1 · project',
    ]);
  });

  it('keeps successful batch members visible on non-413 member errors and stops pagination after unmount', async () => {
    let resolvePage1!: (value: unknown) => void;
    const page1Promise = new Promise((resolve) => {
      resolvePage1 = resolve;
    });
    listSessionsCatalog
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            error: {
              code: 'workspace_runtime_unavailable',
              status: 503,
              message: 'unavailable',
            },
          },
          {
            workspace: '/other',
            cwd: '/other',
            sessions: [session('o1', '2026-10-20T11:00:00Z')],
          },
        ],
      })
      .mockReturnValueOnce(page1Promise);

    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 0,
    });
    expect(buttons().map((button) => button.title)).toEqual(['o1 · other']);
    expect(container.textContent).toContain('sidebar.loadFailed');

    // Start a paginated batch refresh, unmount before page 1 settles, and ensure page 2 is never issued.
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 1,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount());
    await act(async () => {
      resolvePage1({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            sessions: [
              session('pinned', '2026-10-20T12:00:00Z', { isPinned: true }),
            ],
            nextCursor: 'page-2',
          },
          {
            workspace: '/other',
            cwd: '/other',
            sessions: [],
          },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    // Re-create root so afterEach unmount stays valid.
    root = createRoot(container);
  });

  it('does not fire an extra refresh after rapid hidden-visible-hidden toggles', async () => {
    vi.useFakeTimers();
    const deferred = () => {
      let resolve!: (value: unknown) => void;
      const promise = new Promise((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const first = deferred();
    const second = deferred();
    listSessionsCatalog
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    setDocumentHidden(true);
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    setDocumentHidden(false);
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    setDocumentHidden(true);
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );

    // The in-flight read settles while hidden; no refresh should be scheduled.
    await act(async () => {
      first.resolve({ v: 1, workspaces: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    // Becoming visible starts exactly one refresh, and its completion must not
    // replay the older pending-visible flag as yet another full catalog read.
    setDocumentHidden(false);
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    await act(async () => {
      second.resolve({ v: 1, workspaces: [] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);

    // Only the ordinary poll timer may produce the next read.
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(3);
  });

  it('stops paging when the daemon echoes back the same cursor', async () => {
    vi.useFakeTimers();
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        session('pinned-loop', '2026-10-20T12:00:00Z', { isPinned: true }),
      ],
      nextCursor: 'echoed-cursor',
    });
    await render(undefined, false, undefined, undefined, {
      workspaces: [{ id: 'p', cwd: '/project', primary: true, trusted: true }],
      includeStandalone: false,
    });
    // The eligible-row exit is unreachable (the only row is pinned). The first
    // request sends no cursor, the daemon echoes one back, and the guard must
    // stop on the second request instead of looping forever on every poll.
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listWorkspaceSessionsPage.mock.calls[1]![1].cursor).toBe(
      'echoed-cursor',
    );
  });

  it.each(['recencyAt', 'createdAt'] as const)(
    'sends %s through the batched catalog and the per-workspace fallback',
    async (sortBy) => {
      listSessionsCatalog.mockResolvedValue({
        v: 1,
        workspaces: [
          { workspace: '/project', cwd: '/project', sessions: [] },
          { workspace: '/other', cwd: '/other', sessions: [] },
        ],
      });
      const scope = {
        workspaces: [
          { id: 'p', cwd: '/project', primary: true, trusted: true },
          { id: 'o', cwd: '/other', primary: false, trusted: true },
        ],
        includeStandalone: false,
      };
      await render(undefined, false, undefined, sortBy, scope, {
        batchCatalogEnabled: true,
      });
      expect(listSessionsCatalog.mock.calls[0]![0].options.sortBy).toBe(sortBy);

      await render(undefined, false, undefined, sortBy, scope, {
        batchCatalogEnabled: false,
      });
      expect(listWorkspaceSessionsPage).toHaveBeenCalled();
      for (const call of listWorkspaceSessionsPage.mock.calls) {
        expect(call[1].sortBy).toBe(sortBy);
      }
    },
  );

  it('falls back to per-workspace reads when the SDK reports a missing batch capability', async () => {
    listSessionsCatalog.mockRejectedValue(
      new DaemonCapabilityMissingError(
        'session_catalog_batch',
        'upgrade the daemon',
      ),
    );
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [
        session(
          cwd === '/project' ? 'p1' : 'o1',
          cwd === '/project' ? '2026-10-20T12:00:00Z' : '2026-10-20T11:00:00Z',
        ),
      ],
    }));
    await render(
      undefined,
      false,
      undefined,
      undefined,
      {
        workspaces: [
          { id: 'p', cwd: '/project', primary: true, trusted: true },
          { id: 'o', cwd: '/other', primary: false, trusted: true },
        ],
        includeStandalone: false,
      },
      { batchCatalogEnabled: true },
    );
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('sidebar.loadFailed');
    expect(buttons().map((button) => button.title)).toEqual([
      'p1 · project',
      'o1 · other',
    ]);
  });

  it('keeps batched rows and offers retry when the standalone read fails in batch mode', async () => {
    listSessionsCatalog.mockResolvedValue({
      v: 1,
      workspaces: [
        {
          workspace: '/project',
          cwd: '/project',
          sessions: [session('p1', '2026-10-20T12:00:00Z')],
        },
        {
          workspace: '/other',
          cwd: '/other',
          sessions: [session('o1', '2026-10-20T11:00:00Z')],
        },
      ],
    });
    listStandaloneSessionsPage
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
      .mockResolvedValue({
        sessions: [
          session('s1', '2026-10-20T13:00:00Z', { sourceType: 'standalone' }),
        ],
      });
    await render(
      undefined,
      false,
      undefined,
      undefined,
      {
        workspaces: [
          { id: 'p', cwd: '/project', primary: true, trusted: true },
          { id: 'o', cwd: '/other', primary: false, trusted: true },
        ],
        includeStandalone: true,
      },
      { batchCatalogEnabled: true },
    );
    expect(buttons().map((button) => button.title)).toEqual([
      'p1 · project',
      'o1 · other',
    ]);
    const retry = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'sidebar.loadFailed');
    expect(retry).toBeDefined();
    await click(retry!);
    expect(buttons().map((button) => button.title)).toEqual([
      's1 · sidebar.noWorkspace',
      'p1 · project',
      'o1 · other',
    ]);
    expect(container.textContent).not.toContain('sidebar.loadFailed');
  });

  it.each([false, true])(
    'discards pending workspace and standalone pages when hidden (visibilitychange dispatched: %s)',
    async (dispatch) => {
      const pending = Promise.withResolvers<unknown>();
      listWorkspaceSessionsPage.mockReturnValueOnce(pending.promise);
      listStandaloneSessionsPage.mockReturnValueOnce(pending.promise);
      await render(undefined, false, undefined, undefined, {
        workspaces: [
          { id: 'p', cwd: '/project', primary: true, trusted: true },
        ],
        includeStandalone: true,
      });
      setDocumentHidden(true);
      await act(async () => {
        if (dispatch) document.dispatchEvent(new Event('visibilitychange'));
        pending.resolve({
          sessions: [session('stale', '2026-10-20')],
          nextCursor: 'more',
        });
      });
      expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
      expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
      const { signal } = listWorkspaceSessionsPage.mock.calls[0][2];
      expect(listStandaloneSessionsPage.mock.calls[0][1].signal).toBe(signal);
      if (dispatch) expect(signal.aborted).toBe(true);
      expect(buttons()).toHaveLength(0);
      expect(container.querySelector('[role="status"]')).not.toBeNull();
    },
  );

  it('refreshes immediately when the tab becomes visible while a read is still in flight', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<unknown>();
    const refresh = Promise.withResolvers<unknown>();
    listSessionsCatalog
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(refresh.promise);
    await render(undefined, false, undefined, undefined, undefined, {
      batchCatalogEnabled: true,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    setDocumentHidden(true);
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    setDocumentHidden(false);
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    // This client ignores cancellation. The refresh must wait for it to settle.
    expect(listSessionsCatalog.mock.calls[0][1].signal.aborted).toBe(true);
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    // Resolving while visible must replay that pending refresh immediately,
    // without waiting a full poll interval.
    await act(async () => {
      first.resolve({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            sessions: [session('stale', '2026-10-20')],
            nextCursor: 'more',
          },
          { workspace: '/other', sessions: [] },
        ],
      });
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    expect(listSessionsCatalog.mock.calls[1][0].workspaces).toEqual([
      { workspace: '/project' },
      { workspace: '/other' },
    ]);
    expect(buttons()).toHaveLength(0);
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    await act(async () => {
      refresh.resolve({
        v: 1,
        workspaces: [
          { workspace: '/project', sessions: [session('fresh', '2026-10-21')] },
          { workspace: '/other', sessions: [] },
        ],
      });
    });
    expect(buttons()[0]?.title).toBe('fresh · project');
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
  });

  it('discards accumulated page-1 batch entries before falling back on page-2 413 and page-2 404', async () => {
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };

    // Case A: page 1 returns a distinct session + nextCursor, page 2 returns 413 for /project.
    listSessionsCatalog
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            sessions: [session('p-stale-page1', '2026-10-20T14:00:00Z')],
            nextCursor: 'page-2',
          },
          {
            workspace: '/other',
            cwd: '/other',
            sessions: [session('o1', '2026-10-20T11:00:00Z')],
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            error: {
              code: 'catalog_response_too_large',
              status: 413,
              message: 'too large on page 2',
            },
          },
        ],
      });
    listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: [session('p-fallback', '2026-10-20T12:00:00Z')],
    });

    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 0,
    });
    expect(buttons().map((button) => button.title)).toEqual([
      'p-fallback · project',
      'o1 · other',
    ]);
    expect(container.textContent).not.toContain('p-stale-page1');

    // Case B: page 1 returns a distinct session + nextCursor, page 2 rejects with 404.
    listSessionsCatalog.mockReset();
    listWorkspaceSessionsPage.mockReset();
    listSessionsCatalog
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            sessions: [session('p-stale-404-page1', '2026-10-20T14:00:00Z')],
            nextCursor: 'page-2',
          },
          {
            workspace: '/other',
            cwd: '/other',
            sessions: [session('o1', '2026-10-20T11:00:00Z')],
          },
        ],
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('Not Found'), { status: 404 }),
      );
    listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: [session('p-404-fallback', '2026-10-20T12:00:00Z')],
    });

    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 1,
    });
    expect(buttons().map((button) => button.title)).toEqual([
      'p-404-fallback · project',
      'o1 · other',
    ]);
    expect(container.textContent).not.toContain('p-stale-404-page1');

    // Case C: page-2 413 whose single-workspace fallback rejects must NOT leak
    // accumulated page-1 entries into the rendered list (pins `state.entries = []`).
    listSessionsCatalog.mockReset();
    listWorkspaceSessionsPage.mockReset();
    // Toggle batchCatalogEnabled false->true to clear the 404 unsupported-client memory.
    listWorkspaceSessionsPage.mockResolvedValue({ sessions: [] });
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: false,
      refreshKey: 2,
    });
    listWorkspaceSessionsPage.mockReset();
    listSessionsCatalog
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            sessions: [session('p-stale-reject-page1', '2026-10-20T14:00:00Z')],
            nextCursor: 'page-2',
          },
          {
            workspace: '/other',
            cwd: '/other',
            sessions: [session('o1', '2026-10-20T11:00:00Z')],
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            error: {
              code: 'catalog_response_too_large',
              status: 413,
              message: 'too large on page 2',
            },
          },
        ],
      });
    listWorkspaceSessionsPage.mockRejectedValueOnce(
      new Error('fallback failed'),
    );

    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 3,
    });
    expect(buttons().map((button) => button.title)).toEqual(['o1 · other']);
    expect(container.textContent).not.toContain('p-stale-reject-page1');
    expect(container.textContent).toContain('sidebar.loadFailed');
  });

  it('handles malformed batch envelopes, non-array member sessions, and null member error without throwing', async () => {
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };

    // 1. Top-level non-array, non-iterable workspaces (42 would throw TypeError without Array.isArray)
    listSessionsCatalog.mockResolvedValueOnce({ v: 1, workspaces: 42 });
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 0,
    });
    expect(container.textContent).toContain('sidebar.loadFailed');

    // 2. Per-member non-array sessions alongside healthy workspace
    listSessionsCatalog.mockResolvedValueOnce({
      v: 1,
      workspaces: [
        { workspace: '/project', cwd: '/project', sessions: null },
        {
          workspace: '/other',
          cwd: '/other',
          sessions: [session('o1', '2026-10-20T11:00:00Z')],
        },
      ],
    });
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 1,
    });
    expect(buttons().map((button) => button.title)).toEqual(['o1 · other']);
    expect(container.textContent).toContain('sidebar.loadFailed');

    // 3. Per-member `error: null` must not throw TypeError and must keep healthy rows
    listSessionsCatalog.mockResolvedValueOnce({
      v: 1,
      workspaces: [
        { workspace: '/project', cwd: '/project', error: null },
        {
          workspace: '/other',
          cwd: '/other',
          sessions: [session('o2', '2026-10-20T12:00:00Z')],
        },
      ],
    });
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 2,
    });
    expect(buttons().map((button) => button.title)).toEqual(['o2 · other']);
    expect(container.textContent).toContain('sidebar.loadFailed');
  });

  it('does not treat non-batch DaemonCapabilityMissingError as batch-unsupported', async () => {
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };
    listSessionsCatalog
      .mockRejectedValueOnce(
        new DaemonCapabilityMissingError(
          'session_last_user_prompt_sort',
          'sort not supported',
        ),
      )
      .mockResolvedValueOnce({
        v: 1,
        workspaces: [
          {
            workspace: '/project',
            cwd: '/project',
            sessions: [
              session('p1', '2026-10-20T12:00:00Z', {
                recencyAt: '2026-10-20T12:00:00Z',
              }),
            ],
          },
          {
            workspace: '/other',
            cwd: '/other',
            sessions: [
              session('o1', '2026-10-20T11:00:00Z', {
                recencyAt: '2026-10-20T11:00:00Z',
              }),
            ],
          },
        ],
      });

    await render(undefined, false, undefined, 'updatedAt', scope, {
      batchCatalogEnabled: true,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(container.textContent).toContain('sidebar.loadFailed');

    // Switching back to a supported sort must still use POST /sessions/catalog
    // rather than staying permanently latched on per-workspace fallback.
    await render(undefined, false, undefined, 'recencyAt', scope, {
      batchCatalogEnabled: true,
    });
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(buttons().map((button) => button.title)).toEqual([
      'p1 · project',
      'o1 · other',
    ]);
  });

  it('terminates on multi-step cursor cycles in both single-workspace and batched catalog paging', async () => {
    // 1. Single-workspace 2-cycle: undefined -> c1 -> c2 -> c1 (stop)
    listWorkspaceSessionsPage.mockImplementation(
      async (_cwd: string, opts?: { cursor?: string }) => ({
        sessions: [
          session('pinned-loop', '2026-10-20T12:00:00Z', { isPinned: true }),
        ],
        nextCursor: opts?.cursor === 'c1' ? 'c2' : 'c1',
      }),
    );
    await render(undefined, false, undefined, undefined, {
      workspaces: [{ id: 'p', cwd: '/project', primary: true, trusted: true }],
      includeStandalone: false,
    });
    // Call 1 (no cursor) -> c1; Call 2 (c1) -> c2; Call 3 (c2) -> c1 (seen, stop).
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(3);

    // 2. Batched multi-workspace 2-cycle: undefined -> b1 -> b2 -> b1 (stop)
    listSessionsCatalog.mockImplementation(
      async (req: {
        workspaces: Array<{ workspace: string; cursor?: string }>;
      }) => ({
        v: 1,
        workspaces: req.workspaces.map((member) => ({
          workspace: member.workspace,
          cwd: member.workspace,
          sessions: [
            session('pinned-batch', '2026-10-20T12:00:00Z', { isPinned: true }),
          ],
          nextCursor: member.cursor === 'b1' ? 'b2' : 'b1',
        })),
      }),
    );
    await render(
      undefined,
      false,
      undefined,
      undefined,
      {
        workspaces: [
          { id: 'p', cwd: '/project', primary: true, trusted: true },
          { id: 'o', cwd: '/other', primary: false, trusted: true },
        ],
        includeStandalone: false,
      },
      { batchCatalogEnabled: true },
    );
    expect(listSessionsCatalog).toHaveBeenCalledTimes(3);
  });

  it('pauses polling while daemon availability is unavailable and refreshes immediately upon recovery', async () => {
    vi.useFakeTimers();
    let availabilityState: ServiceAvailabilityState = 'available';
    const listeners = new Set<() => void>();
    const controller: ServiceAvailabilityController = {
      getSnapshot: () => availabilityState,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      assertAvailable: () => {},
      getGeneration: () => 0,
      reportFailure: () => {},
    };
    const setAvailability = async (next: ServiceAvailabilityState) => {
      availabilityState = next;
      await act(async () => {
        for (const listener of listeners) listener();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    listSessionsCatalog.mockResolvedValue({
      v: 1,
      workspaces: [
        {
          workspace: '/project',
          cwd: '/project',
          sessions: [session('p1', '2026-10-20T10:00:00Z')],
        },
        { workspace: '/other', cwd: '/other', sessions: [] },
      ],
    });
    const client = {
      listWorkspaceSessionsPage,
      listStandaloneSessionsPage,
      listSessionsCatalog,
    } as unknown as DaemonClient;
    await act(async () =>
      root.render(
        <ServiceAvailabilityContext.Provider value={controller}>
          <RecentSessions
            client={client}
            onNewSession={() => {}}
            newSessionDisabled={false}
            workspaces={[
              { id: 'p', cwd: '/project', primary: true, trusted: true },
              { id: 'o', cwd: '/other', primary: false, trusted: true },
            ]}
            includeStandalone={false}
            sourceMetadataEnabled
            organizationEnabled
            batchCatalogEnabled
            liveStateEnabled
            liveStateWorkspaceCwds={['/project', '/other']}
            refreshKey={0}
            renderSession={(entry) => (
              <button
                title={`${entry.session.displayName} · ${entry.workspaceCwd?.slice(1)}`}
              >
                {entry.session.displayName}
              </button>
            )}
          />
        </ServiceAvailabilityContext.Provider>,
      ),
    );
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    // Outage pauses polling even past the 60s cadence.
    await setAvailability('unavailable');
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

    // Recovery refreshes immediately without waiting 60s.
    await setAvailability('available');
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
  });

  it('marks missing batch members failed, stops single-workspace pagination on unmount, and falls back on 405 and 501', async () => {
    const scope = {
      workspaces: [
        { id: 'p', cwd: '/project', primary: true, trusted: true },
        { id: 'o', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    };

    // 1. Missing workspace member in batch response surfaces retry while keeping healthy rows.
    listSessionsCatalog.mockResolvedValueOnce({
      v: 1,
      workspaces: [
        {
          workspace: '/other',
          cwd: '/other',
          sessions: [session('o1', '2026-10-20T11:00:00Z')],
        },
      ],
    });
    await render(undefined, false, undefined, undefined, scope, {
      batchCatalogEnabled: true,
      refreshKey: 0,
    });
    expect(buttons().map((button) => button.title)).toEqual(['o1 · other']);
    expect(container.textContent).toContain('sidebar.loadFailed');

    // 2. HTTP 405 and 501 both trigger per-workspace fallback.
    for (const status of [405, 501]) {
      stableClient = undefined;
      listSessionsCatalog.mockReset();
      listWorkspaceSessionsPage.mockReset();
      listSessionsCatalog.mockRejectedValueOnce(
        Object.assign(new Error(`HTTP ${status}`), { status }),
      );
      listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
        sessions: [
          session(
            `${cwd === '/project' ? 'p' : 'o'}-${status}`,
            cwd === '/project'
              ? '2026-10-20T12:00:00Z'
              : '2026-10-20T11:00:00Z',
          ),
        ],
      }));
      await render(undefined, false, undefined, undefined, scope, {
        batchCatalogEnabled: true,
        refreshKey: status,
      });
      expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
      expect(buttons().map((button) => button.title)).toEqual([
        `p-${status} · project`,
        `o-${status} · other`,
      ]);
      expect(container.textContent).not.toContain('sidebar.loadFailed');
    }

    // 3. Single-workspace readRecentPage stops paging when unmounted mid-flight.
    stableClient = undefined;
    listWorkspaceSessionsPage.mockReset();
    let resolvePage1!: (value: unknown) => void;
    const page1Promise = new Promise((resolve) => {
      resolvePage1 = resolve;
    });
    listWorkspaceSessionsPage.mockReturnValueOnce(page1Promise);
    await render(undefined, false, undefined, undefined, {
      workspaces: [{ id: 'p', cwd: '/project', primary: true, trusted: true }],
      includeStandalone: false,
    });
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    await act(async () => {
      resolvePage1({
        sessions: [
          session('pinned', '2026-10-20T12:00:00Z', { isPinned: true }),
        ],
        nextCursor: 'page-2',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    root = createRoot(container);
  });
});

it('merges global recent candidates by question time without activity fallback', () => {
  const entries = [
    {
      workspaceCwd: '/a',
      session: session('a', '2026-10-20T10:10:00Z', {
        lastUserPromptAt: '2026-10-20T10:00:00Z',
      }),
    },
    {
      workspaceCwd: '/b',
      session: session('b', '2026-10-20T10:05:00Z', {
        lastUserPromptAt: '2026-10-20T10:05:00Z',
      }),
    },
    { session: session('unknown', '2026-10-20T12:00:00Z') },
  ];
  expect(
    sortRecentSessions(entries, 'lastUserPromptAt').map(
      (entry) => entry.session.sessionId,
    ),
  ).toEqual(['b', 'a', 'unknown']);
  expect(
    sortRecentSessions(entries).map((entry) => entry.session.sessionId),
  ).toEqual(['unknown', 'a', 'b']);
});

it('keeps creation order across workspaces when a new turn starts', () => {
  const createdAt = '2026-08-17T00:00:02Z';
  const entries = [
    { workspaceCwd: '/a', session: session('z', createdAt, { createdAt }) },
    { workspaceCwd: '/b', session: session('b', createdAt, { createdAt }) },
    { session: session('a', createdAt, { createdAt: 'invalid' }) },
    { session: session('missing', createdAt) },
    { session: session('old', createdAt, { createdAt: '2026-08-16' }) },
  ];
  const ids = () =>
    sortRecentSessions(entries, 'createdAt').map(
      (item) => item.session.sessionId,
    );
  expect(ids()).toEqual(['b', 'z', 'old', 'a', 'missing']);
  entries[4]!.session.updatedAt = '2026-08-18';
  entries[4]!.session.recencyAt = '2026-08-18';
  expect(ids()).toEqual(['b', 'z', 'old', 'a', 'missing']);
});

it('sorts recent sessions by turn start even when older work finishes later', () => {
  const entries = [
    {
      session: session('older', '2026-08-17T00:00:04Z', {
        recencyAt: '2026-08-17T00:00:01Z',
      }),
    },
    {
      session: session('newer', '2026-08-17T00:00:02Z', {
        recencyAt: '2026-08-17T00:00:02Z',
      }),
    },
  ];
  expect(
    sortRecentSessions(entries, 'recencyAt').map(
      (item) => item.session.sessionId,
    ),
  ).toEqual(['newer', 'older']);
  expect(
    sortRecentSessions(entries, 'updatedAt').map(
      (item) => item.session.sessionId,
    ),
  ).toEqual(['older', 'newer']);
});
