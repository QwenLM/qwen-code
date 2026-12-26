// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as session,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: ['session_delete_idle_guard', 'session_archive'],
};
const mocks = createSidebarMocks({
  connection: { sessionId: 'current', workspaceCwd: '/tmp/project' },
  connectionCapabilities: capabilities,
  workspaceCapabilities: capabilities,
});
const remove = vi.fn(async (removed: string[]) => ({
  removed,
  notFound: [],
  errors: [],
}));
Object.assign(mocks.workspace.client, { deleteSessionsData: remove });
const controller = {
  refreshQueries: vi.fn(),
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
};
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
}));
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (
    options: Parameters<typeof useResolvedWebShellSessions>[1],
  ) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => controller,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: useSidebarSessionCatalogQuery,
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));
const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
const { snapshotBulkDelete } = await import('./bulk-delete/BulkDeleteReview');
installSidebarDomShims();

async function renderTree(
  root: ReturnType<typeof createRoot>,
  rows: ReturnType<typeof session>[],
) {
  mocks.active.data = mocks.active.sessions = rows;
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          collapsed={false}
          onCollapsedChange={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenDaemonStatus={vi.fn()}
          onOpenScheduledTasks={vi.fn()}
          onOpenGoals={vi.fn()}
          onOpenSessions={vi.fn()}
          onOpenSplitView={vi.fn()}
          onNewSession={() => false}
          onLoadSession={mocks.loadSession}
          onError={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  await flushSidebar();
}

it('falls back only for the workspace missing from the catalog', () => {
  const primary = session('same');
  const other = session('same', { workspaceCwd: '/tmp/other' });
  const busy = { ...other, hasActivePrompt: true };
  const preview = snapshotBulkDelete(
    new Map([
      ['/tmp/project\0same', primary],
      ['/tmp/other\0same', other],
    ]),
    new Map([['/tmp/other\0same', busy]]),
    (row) => !row.hasActivePrompt,
  );
  expect(preview.sessions).toEqual([primary]);
  expect(preview.skipped).toEqual([busy]);
});

it('does not promise to skip a selected child when cascade is enabled', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const parent = session('parent', {
    worktree: { path: '/tmp/tree', branch: 'feat/a' },
  });
  const child = session('child', {
    parentSessionId: 'parent',
    worktree: { path: '/tmp/old', branch: 'feat/a', worktreeRemoved: true },
  });
  const clickLabel = (name: string) =>
    act(() =>
      click(container.querySelector<HTMLElement>(`[aria-label="${name}"]`)!),
    );
  try {
    await renderTree(root, [parent, child]);
    clickLabel('Select sessions');
    act(() =>
      click(
        container.querySelector<HTMLElement>(
          '[data-web-shell-session-tree-count]',
        )!,
      ),
    );
    clickLabel('Select Session parent');
    clickLabel('Select Session child');
    await renderTree(root, [parent, { ...child, hasActivePrompt: true }]);
    act(() =>
      click(
        [...container.querySelectorAll('button')].find(
          (b) => b.textContent === 'Delete',
        )!,
      ),
    );
    await flushSidebar();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(
      dialog.querySelector('ul[aria-label="Skipped"]')?.textContent,
    ).toContain('Session child');
    await renderTree(root, [parent, child]);
    act(() =>
      click(
        dialog.querySelector<HTMLElement>(
          '[data-testid="delete-include-children-checkbox"]',
        )!,
      ),
    );
    expect.soft(dialog.querySelector('ul[aria-label="Skipped"]')).toBeNull();
    expect.soft(dialog.textContent).toContain('may still be deleted');
    expect
      .soft(dialog.querySelector('ul[aria-label="Delete"]')?.textContent)
      .toContain('Worktree');
    const indirect = dialog.querySelector(
      'ul[aria-label="Not selected for direct deletion"]',
    );
    expect(indirect?.textContent).toContain('Session child');
    expect(indirect?.textContent).not.toMatch(/Worktree|Running/);
  } finally {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
  }
});

it.each([true, false])(
  'reviews the latest approval state (collapsed: %s)',
  async (collapsed) => {
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    remove.mockClear();
    const child = session('child', { parentSessionId: 'parent' });
    const render = (row: typeof child) =>
      renderTree(root, [session('current'), session('parent'), row]);
    const select = (name: string) =>
      container.querySelector<HTMLButtonElement>(
        `[aria-label="Select ${name}"]`,
      )!;
    const toggle = () =>
      click(
        select('Session parent').parentElement!.querySelector<HTMLElement>(
          '[aria-expanded]',
        )!,
      );
    const deleteButton = (scope: Element) =>
      Array.from(scope.querySelectorAll('button')).find(
        (button) => button.textContent === 'Delete',
      )!;
    try {
      await render(child);
      act(() => click(select('sessions')));
      act(toggle);
      act(() => click(select('Session current')));
      act(() => click(select('Session child')));
      if (collapsed) act(toggle);
      await render({
        ...child,
        hasActivePrompt: true,
        isWaitingForPermission: true,
      });
      if (collapsed) expect(select('Session child')).toBeNull();
      else {
        const childCheckbox = select('Session child');
        expect(childCheckbox.textContent).toContain('Approval');
        expect(
          document.getElementById(
            childCheckbox.getAttribute('aria-describedby') ?? '',
          )?.textContent,
        ).toContain('Approval');
      }
      expect.soft(container.textContent).toContain('Delete 1 · Skipped 1');
      act(() => click(deleteButton(container)));
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.querySelector('[role="region"]')?.tabIndex).toBe(0);
      expect
        .soft(dialog.querySelector('ul[aria-label="Delete"]')?.textContent)
        .not.toContain('Session child');
      expect
        .soft(dialog.querySelector('ul[aria-label="Skipped"]')?.textContent)
        .toContain('Approval');
      await act(async () => click(deleteButton(dialog)));
      expect(remove).toHaveBeenCalledExactlyOnceWith(['current'], {
        requireIdle: true,
      });
    } finally {
      act(() => root.unmount());
      container.remove();
      localStorage.clear();
    }
  },
);
