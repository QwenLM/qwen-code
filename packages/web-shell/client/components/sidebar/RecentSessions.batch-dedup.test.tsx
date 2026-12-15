// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  type DaemonClient,
  type DaemonSessionCatalogWorkspace,
  type DaemonSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { RecentSessions } from './RecentSessions';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';

const { t } = vi.hoisted(() => ({ t: vi.fn((key: string) => key) }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t }) }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(
  sessionId: string,
  updatedAt: string,
  workspaceCwd: string,
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd,
    displayName: sessionId,
    updatedAt,
  };
}

function makeWorkspace(index: number): DaemonWorkspaceCapability {
  return {
    id: `ws-${index}`,
    cwd: `/ws-${index}`,
    primary: index === 0,
    trusted: true,
  };
}

describe('RecentSessions batch-64, legacy fallback, and SessionCatalogStore convergence', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  });

  function buttons() {
    return [
      ...container.querySelectorAll<HTMLButtonElement>(
        'button[title]:not([aria-label])',
      ),
    ];
  }

  it.each([false, true])(
    'counts unique eligible IDs without rescanning sparse pages (batch: %s)',
    async (batchCatalogEnabled) => {
      let excludedReads = 0;
      const readPage = vi.fn((cursor?: string) => {
        const page = Number(cursor ?? 1);
        const row = makeSession(`s-${page}`, '2026-11-01', '/ws-0');
        const excluded = {
          ...row,
          sessionId: 'child',
          get parentSessionId() {
            excludedReads++;
            return 'parent';
          },
        };
        const sessions = [row, excluded];
        if (page === 2) {
          sessions.push(
            {
              ...row,
              sessionId: 's-1',
              displayName: 'latest',
              updatedAt: '2026-11-02',
            },
            { ...row, sessionId: 's-1', isPinned: true },
          );
        }
        return {
          sessions,
          nextCursor: page <= 20 ? String(page + 1) : undefined,
        };
      });
      const client = {
        listWorkspaceSessionsPage: async (
          _cwd: string,
          options: { cursor?: string },
        ) => readPage(options.cursor),
        listSessionsCatalog: async ({
          workspaces,
        }: {
          workspaces: DaemonSessionCatalogWorkspace[];
        }) => ({
          v: 1,
          workspaces: workspaces.map(({ workspace, cursor }) => ({
            workspace,
            ...(workspace === '/ws-0' ? readPage(cursor) : { sessions: [] }),
          })),
        }),
      } as unknown as DaemonClient;

      await act(async () =>
        root.render(
          <RecentSessions
            client={client}
            workspaces={
              batchCatalogEnabled
                ? [makeWorkspace(0), makeWorkspace(1)]
                : [makeWorkspace(0)]
            }
            includeStandalone={false}
            sourceMetadataEnabled
            organizationEnabled
            batchCatalogEnabled={batchCatalogEnabled}
            refreshKey={0}
            onNewSession={() => {}}
            newSessionDisabled={false}
            renderSession={({ session }) => (
              <button title={session.displayName} />
            )}
          />,
        ),
      );

      expect(readPage).toHaveBeenCalledTimes(20);
      expect(buttons()[0]?.title).toBe('latest');
      // Each excluded row is checked at most once for paging and once at merge.
      expect(excludedReads).toBeLessThanOrEqual(40);
    },
  );

  it('sends 23 workspaces in one single POST /sessions/catalog request without splitting', async () => {
    const workspaces = Array.from({ length: 23 }, (_, i) => makeWorkspace(i));
    const listSessionsCatalog = vi.fn(
      async (req: { workspaces: Array<{ workspace: string }> }) => ({
        v: 1,
        workspaces: req.workspaces.map((selector, idx) => ({
          workspace: selector.workspace,
          cwd: selector.workspace,
          sessions: [
            makeSession(
              `s-${idx}`,
              new Date(Date.UTC(2026, 10, 1, 0, idx, 0)).toISOString(),
              selector.workspace,
            ),
          ],
        })),
      }),
    );
    const client = {
      listSessionsCatalog,
      listWorkspaceSessionsPage: vi.fn(),
      listStandaloneSessionsPage: vi.fn(),
    } as unknown as DaemonClient;

    await act(async () =>
      root.render(
        <RecentSessions
          client={client}
          workspaces={workspaces}
          includeStandalone={false}
          sourceMetadataEnabled
          organizationEnabled
          batchCatalogEnabled
          refreshKey={0}
          onNewSession={() => {}}
          newSessionDisabled={false}
          renderSession={(entry) => (
            <button title={entry.session.displayName}>
              {entry.session.displayName}
            </button>
          )}
        />,
      ),
    );

    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    expect(listSessionsCatalog.mock.calls[0]![0].workspaces).toHaveLength(23);
  });

  it('automatically downgrades chunk size to 20 and retries when an older daemon returns HTTP 400 on >20 workspaces', async () => {
    const workspaces = Array.from({ length: 23 }, (_, i) => makeWorkspace(i));
    const listSessionsCatalog = vi.fn(
      async (req: { workspaces: Array<{ workspace: string }> }) => {
        if (req.workspaces.length > 20) {
          throw new DaemonHttpError(
            400,
            {
              code: 'too_many_workspaces',
              error: 'Select at most 20 workspaces per request.',
            },
            'POST /sessions/catalog: Select at most 20 workspaces per request.',
          );
        }
        return {
          v: 1,
          workspaces: req.workspaces.map((selector) => {
            const idx = Number(selector.workspace.replace('/ws-', ''));
            return {
              workspace: selector.workspace,
              cwd: selector.workspace,
              sessions: [
                makeSession(
                  `s-${idx}`,
                  new Date(Date.UTC(2026, 10, 1, 0, idx, 0)).toISOString(),
                  selector.workspace,
                ),
              ],
            };
          }),
        };
      },
    );
    const client = {
      listSessionsCatalog,
      listWorkspaceSessionsPage: vi.fn(),
      listStandaloneSessionsPage: vi.fn(),
    } as unknown as DaemonClient;

    await act(async () =>
      root.render(
        <RecentSessions
          client={client}
          workspaces={workspaces}
          includeStandalone={false}
          sourceMetadataEnabled
          organizationEnabled
          batchCatalogEnabled
          refreshKey={0}
          onNewSession={() => {}}
          newSessionDisabled={false}
          renderSession={(entry) => (
            <button title={entry.session.displayName}>
              {entry.session.displayName}
            </button>
          )}
        />,
      ),
    );

    // 1st call tried 23 -> 400; retried cleanly as 20 + 3.
    expect(listSessionsCatalog).toHaveBeenCalledTimes(3);
    expect(listSessionsCatalog.mock.calls[0]![0].workspaces).toHaveLength(23);
    expect(listSessionsCatalog.mock.calls[1]![0].workspaces).toHaveLength(20);
    expect(listSessionsCatalog.mock.calls[2]![0].workspaces).toHaveLength(3);
    expect(buttons()[0]?.title).toBe('s-22');
  });

  it('reuses fresh compatible SessionCatalogStore pages and refreshes only dirty workspaces on targeted live-state wakes', async () => {
    const workspaces = [makeWorkspace(0), makeWorkspace(1), makeWorkspace(2)];
    let ws0Version = 1;
    const listWorkspaceSessionsPage = vi.fn(async (cwd: string) => ({
      sessions: [
        makeSession(
          `store-${cwd.slice(1)}-v${ws0Version}`,
          `2026-11-01T12:0${ws0Version}:00Z`,
          cwd,
        ),
      ],
    }));
    const listSessionsCatalog = vi.fn(
      async (req: { workspaces: Array<{ workspace: string }> }) => ({
        v: 1,
        workspaces: req.workspaces.map((selector) => ({
          workspace: selector.workspace,
          cwd: selector.workspace,
          sessions: [
            makeSession(
              `batch-${selector.workspace.slice(1)}`,
              '2026-11-01T11:00:00Z',
              selector.workspace,
            ),
          ],
        })),
      }),
    );
    const client = {
      listSessionsCatalog,
      listWorkspaceSessionsPage,
      listStandaloneSessionsPage: vi.fn(),
      workspaceByCwd: (cwd: string) => ({
        listWorkspaceSessionsPage: () => listWorkspaceSessionsPage(cwd),
      }),
    } as unknown as DaemonClient;

    // Seed /ws-0 in SessionCatalogStore via a compatible WorkspaceSection query (pageSize=1000 >= 50).
    const store = getSessionCatalogStore(client);
    const storeQuery = {
      routeKind: 'qualified' as const,
      workspaceCwd: '/ws-0',
      options: {
        pageSize: 1000,
        archiveState: 'active' as const,
        view: 'organized' as const,
        group: 'all',
        sourceType: 'default',
      },
    };
    const unsubscribe = store.subscribe(storeQuery, () => {}, {
      autoLoad: false,
    });
    await store.loadOnce(storeQuery);

    const dirtySet = new Set<string>();
    const consumeDirty = () => {
      if (dirtySet.size === 0) return undefined;
      const copy = new Set(dirtySet);
      dirtySet.clear();
      return copy;
    };

    const renderWithToken = (token: number) =>
      act(async () =>
        root.render(
          <RecentSessions
            client={client}
            workspaces={workspaces}
            includeStandalone={false}
            sourceMetadataEnabled
            organizationEnabled
            batchCatalogEnabled
            refreshKey={0}
            liveStateChangeToken={token}
            consumeLiveStateDirtyWorkspaces={consumeDirty}
            onNewSession={() => {}}
            newSessionDisabled={false}
            renderSession={(entry) => (
              <button title={entry.session.displayName}>
                {entry.session.displayName}
              </button>
            )}
          />,
        ),
      );

    // Initial load: /ws-0 is reused from SessionCatalogStore, so POST /sessions/catalog
    // only asks for /ws-1 and /ws-2.
    await renderWithToken(0);
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    expect(
      listSessionsCatalog.mock.calls[0]![0].workspaces.map(
        (w: { workspace: string }) => w.workspace,
      ),
    ).toEqual(['/ws-1', '/ws-2']);
    expect(buttons().map((b) => b.title)).toContain('store-ws-0-v1');

    // Targeted wake for /ws-0 AFTER SessionCatalogStore already fetched v2:
    // ZERO POST /sessions/catalog requests!
    ws0Version = 2;
    await store.loadOnce(storeQuery, { fresh: true });
    dirtySet.add('/ws-0');
    await renderWithToken(1);
    expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
    expect(buttons().map((b) => b.title)).toContain('store-ws-0-v2');

    // Targeted wake for unexpanded /ws-2 (not in SessionCatalogStore):
    // POST /sessions/catalog fetches ONLY ['/ws-2'] instead of all 3 workspaces!
    dirtySet.add('/ws-2');
    await renderWithToken(2);
    expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    expect(
      listSessionsCatalog.mock.calls[1]![0].workspaces.map(
        (w: { workspace: string }) => w.workspace,
      ),
    ).toEqual(['/ws-2']);

    unsubscribe();
  });

  it('detects a legacy >20 batch rejection from the DaemonHttpError body code even when the message omits the count', async () => {
    const workspaces = Array.from({ length: 23 }, (_, i) => makeWorkspace(i));
    const listSessionsCatalog = vi.fn(
      async (req: { workspaces: Array<{ workspace: string }> }) => {
        if (req.workspaces.length > 20) {
          throw new DaemonHttpError(
            400,
            { code: 'too_many_workspaces', error: 'Workspace limit exceeded.' },
            'POST /sessions/catalog: Workspace limit exceeded.',
          );
        }
        return {
          v: 1,
          workspaces: req.workspaces.map((selector) => ({
            workspace: selector.workspace,
            cwd: selector.workspace,
            sessions: [
              makeSession(
                `s-${selector.workspace.slice(1)}`,
                '2026-11-01T00:00:00Z',
                selector.workspace,
              ),
            ],
          })),
        };
      },
    );
    const client = {
      listSessionsCatalog,
      listWorkspaceSessionsPage: vi.fn(),
      listStandaloneSessionsPage: vi.fn(),
    } as unknown as DaemonClient;

    await act(async () =>
      root.render(
        <RecentSessions
          client={client}
          workspaces={workspaces}
          includeStandalone={false}
          sourceMetadataEnabled
          organizationEnabled
          batchCatalogEnabled
          refreshKey={0}
          onNewSession={() => {}}
          newSessionDisabled={false}
          renderSession={(entry) => (
            <button title={entry.session.displayName}>
              {entry.session.displayName}
            </button>
          )}
        />,
      ),
    );

    expect(listSessionsCatalog).toHaveBeenCalledTimes(3);
    expect(listSessionsCatalog.mock.calls[0]![0].workspaces).toHaveLength(23);
    expect(listSessionsCatalog.mock.calls[1]![0].workspaces).toHaveLength(20);
    expect(listSessionsCatalog.mock.calls[2]![0].workspaces).toHaveLength(3);
  });
});
