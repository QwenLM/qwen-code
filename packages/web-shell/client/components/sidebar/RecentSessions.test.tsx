// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  RecentSessions,
  sortRecentSessions,
  type RecentSessionEntry,
} from './RecentSessions';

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
let stableClient: DaemonClient | undefined;
let onOpen: ReturnType<typeof vi.fn>;

async function render(
  currentSessionId = 'standalone',
  refreshPaused = false,
  renderSessionOverride?: (entry: RecentSessionEntry) => ReactNode,
  sortBy?: 'updatedAt' | 'lastUserPromptAt' | 'recencyAt',
  scope?: {
    workspaces: DaemonWorkspaceCapability[];
    includeStandalone: boolean;
  },
  sessionSource?: 'default' | 'channel' | 'scheduled_task',
) {
  const client = (stableClient ??= {
    listWorkspaceSessionsPage,
    listStandaloneSessionsPage,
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
        sessionSource={sessionSource}
        organizationEnabled
        currentSessionId={currentSessionId}
        refreshKey={0}
        refreshPaused={refreshPaused}
        sortBy={sortBy}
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
  onOpen = vi.fn();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('recent sessions', () => {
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

  it('scopes the recent section to the active source switch', async () => {
    // A daemon that ignores the sourceType filter: only the client-side
    // scope may keep the section honest.
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions:
        cwd === '/project'
          ? [
              session('default', '2026-10-22'),
              session('bound', '2026-10-21', {
                sourceType: 'scheduled_task',
              }),
            ]
          : [],
    }));
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        session('standalone', '2026-10-23', { sourceType: 'standalone' }),
      ],
    });
    await render(
      'standalone',
      false,
      undefined,
      undefined,
      undefined,
      'scheduled_task',
    );
    expect(buttons().map((button) => button.title)).toEqual([
      'bound · project',
    ]);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/project',
      expect.objectContaining({ sourceType: 'scheduled_task' }),
    );
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
  });

  it('keeps standalone rows and the standalone page for the explicit default source', async () => {
    // The Tasks tab passes sessionSource='default' (not undefined) when the
    // daemon advertises source metadata, so the production scope must keep
    // standalone rows on that arm too.
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [session(`${cwd}-row`, '2026-10-20')],
    }));
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('chat', '2026-10-20', { sourceType: 'standalone' })],
    });
    await render(
      'standalone',
      false,
      undefined,
      undefined,
      undefined,
      'default',
    );
    expect(
      buttons().some((button) => button.title === 'chat · sidebar.noWorkspace'),
    ).toBe(true);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
  });

  it('re-queries the workspace catalogs on a default to scheduled-task switch', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [session(`${cwd}-row`, '2026-10-20')],
    }));
    await render(
      'standalone',
      false,
      undefined,
      undefined,
      undefined,
      'default',
    );
    listWorkspaceSessionsPage.mockClear();
    listStandaloneSessionsPage.mockClear();
    await render(
      'standalone',
      false,
      undefined,
      undefined,
      undefined,
      'scheduled_task',
    );
    // The switch must trigger a fresh workspace query scoped to the new
    // source, and drop the standalone request.
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    for (const call of listWorkspaceSessionsPage.mock.calls) {
      expect(call[1]).toMatchObject({ sourceType: 'scheduled_task' });
    }
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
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
