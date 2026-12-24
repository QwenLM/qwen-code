// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { RecentSessions } from './RecentSessions';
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
async function render(
  sessionSource: 'default' | 'scheduled_task' | 'channel',
  batchCatalogEnabled = false,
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
        workspaces={[
          { id: 'p', cwd: '/project', primary: true, trusted: true },
          { id: 'other', cwd: '/other', primary: false, trusted: true },
        ]}
        includeStandalone
        sourceMetadataEnabled
        sessionSource={sessionSource}
        organizationEnabled
        batchCatalogEnabled={batchCatalogEnabled}
        refreshKey={0}
        renderSession={(entry) => (
          <button title={entry.session.displayName}>
            {entry.session.displayName}
          </button>
        )}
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
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
describe('Recent session sources', () => {
  it.each(['scheduled_task', 'channel'] as const)(
    'counts only %s rows for batch pagination',
    async (sourceType) => {
      const page = (sessions: DaemonSessionSummary[], nextCursor?: string) => ({
        workspace: '/project',
        cwd: '/project',
        sessions,
        nextCursor,
      });
      listSessionsCatalog
        .mockResolvedValueOnce({
          v: 1,
          workspaces: [
            page(
              Array.from({ length: 20 }, (_, i) =>
                session('default' + i, '2026-10-22'),
              ),
              'more',
            ),
            { workspace: '/other', cwd: '/other', sessions: [] },
          ],
        })
        .mockResolvedValueOnce({
          v: 1,
          workspaces: [
            page(
              Array.from({ length: 20 }, (_, i) =>
                session('bound' + i, '2026-10-21', { sourceType }),
              ),
              'unused',
            ),
          ],
        });
      await render(sourceType, true);
      expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
      expect(listSessionsCatalog.mock.calls[0][0].options.sourceType).toBe(
        sourceType,
      );
      expect(container.textContent).toContain('bound');
      expect(container.textContent).not.toContain('default');
      expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
    },
  );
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
    await render('scheduled_task');
    expect(buttons().map((button) => button.title)).toEqual(['bound']);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/project',
      expect.objectContaining({ sourceType: 'scheduled_task' }),
      expect.anything(),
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
    await render('default');
    expect(buttons().some((button) => button.title === 'chat')).toBe(true);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
  });

  it('re-queries the workspace catalogs on a default to scheduled-task switch', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [session(`${cwd}-row`, '2026-10-20')],
    }));
    await render('default');
    listWorkspaceSessionsPage.mockClear();
    listStandaloneSessionsPage.mockClear();
    await render('scheduled_task');
    // The switch must trigger a fresh workspace query scoped to the new
    // source, and drop the standalone request.
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    for (const call of listWorkspaceSessionsPage.mock.calls) {
      expect(call[1]).toMatchObject({ sourceType: 'scheduled_task' });
    }
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
  });
});
