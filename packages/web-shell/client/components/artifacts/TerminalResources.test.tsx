/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { SESSION_LIST_PAGE_SIZE } from '../../constants/sessions';
import { I18nProvider } from '../../i18n';
import { loadSessionCatalogOnce } from '../../session-catalog/session-catalog-store';
import {
  createTerminalJump,
  TerminalResources,
  type TerminalScope,
} from './TerminalResources';

vi.mock('../../session-catalog/session-catalog-store', () => ({
  loadSessionCatalogOnce: vi.fn(),
}));
const cwd = '/project';
const tab = {
  kind: 'terminal' as const,
  id: 'terminal:one',
  title: 'Build',
  workspaceCwd: cwd,
};
const catalog = {
  client: {} as DaemonClient,
  saved: vi.fn(() => [
    { ...tab, id: 'terminal:two', title: 'Tests' },
    { ...tab, workspaceCwd: '/other', title: 'Hidden' },
    { ...tab, kind: 'files', title: 'Files' },
  ]),
  locate: vi.fn(),
};
const onClose = vi.fn();
const onSelect = vi.fn();
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
async function render(
  allowCatalog = true,
  localTabs = [tab],
  routeKind?: 'legacy' | 'qualified',
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <TerminalResources
          scope={{
            cwd,
            sessionId: 'current',
            routeKind,
            catalog: allowCatalog ? catalog : undefined,
          }}
          tabs={[
            ...localTabs,
            { ...tab, id: 'other', workspaceCwd: '/other', title: 'Foreign' },
          ]}
          onClose={onClose}
          onSelect={onSelect}
          dismiss={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  return document.querySelector('[role="dialog"]')!;
}
it('intersects active session visibility with exact workspace and only locates remote tabs', async () => {
  const session = { workspaceCwd: cwd, sessionId: 'current' };
  vi.mocked(loadSessionCatalogOnce).mockResolvedValueOnce({
    sessions: [
      session,
      { ...session, sessionId: 'away', workspaceCwd: '/other' },
      { ...session, sessionId: 'archive', isArchived: true },
      { ...session, sessionId: 'channel', sourceType: 'channel' },
      { ...session, sessionId: 'pending', scheduledTaskPending: true },
      { ...session, sessionId: 'visible', displayName: 'Project B' },
    ],
  });
  const dialog = await render();
  expect(loadSessionCatalogOnce).toHaveBeenCalledWith(
    catalog.client,
    expect.objectContaining({
      workspaceCwd: cwd,
      routeKind: 'qualified',
      options: expect.objectContaining({
        archiveState: 'active',
        pageSize: SESSION_LIST_PAGE_SIZE,
      }),
    }),
    { fresh: true },
  );
  expect(catalog.saved.mock.calls).toEqual([['visible']]);
  expect(dialog.textContent).toContain('Saved tabs shown: 2');
  expect(dialog.textContent).toContain('Running count unknown');
  expect(dialog.textContent).not.toContain('Some sessions are not shown');
  expect(dialog.textContent).not.toContain('Loading...');
  expect(dialog.textContent).not.toMatch(/Foreign|Hidden|Files/);
  expect(dialog.querySelectorAll('li button')).toHaveLength(3);
  act(() =>
    dialog
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open: Project B · Tests"]',
      )!
      .click(),
  );
  expect(catalog.locate).toHaveBeenCalledWith('visible', 'terminal:two');
  expect(onClose).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
});
it('uses the legacy session route when the daemon lacks qualified routing', async () => {
  vi.mocked(loadSessionCatalogOnce).mockResolvedValueOnce({ sessions: [] });
  await render(true, [tab], 'legacy');
  expect(loadSessionCatalogOnce).toHaveBeenCalledWith(
    catalog.client,
    expect.objectContaining({
      workspaceCwd: cwd,
      routeKind: 'legacy',
      options: expect.objectContaining({
        archiveState: 'active',
        pageSize: SESSION_LIST_PAGE_SIZE,
      }),
    }),
    { fresh: true },
  );
});
it('returns fallback focus when a remote terminal open closes the manager', async () => {
  vi.mocked(loadSessionCatalogOnce).mockResolvedValueOnce({
    sessions: [
      { workspaceCwd: cwd, sessionId: 'visible', displayName: 'Project B' },
    ],
  });
  const restoreFocus = vi.fn();
  const focusSelected = vi.fn();
  function Manager() {
    const [open, setOpen] = useState(true);
    return open ? (
      <I18nProvider language="en">
        <TerminalResources
          scope={{ cwd, sessionId: 'current', catalog }}
          tabs={[tab]}
          onClose={onClose}
          onSelect={onSelect}
          restoreFocus={restoreFocus}
          focusSelected={focusSelected}
          dismiss={() => setOpen(false)}
        />
      </I18nProvider>
    ) : null;
  }
  await act(async () => root.render(<Manager />));
  const open = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Open: Project B · Tests"]',
  )!;
  await act(async () => {
    open.click();
  });
  await vi.waitFor(() => {
    expect(catalog.locate).toHaveBeenCalledWith('visible', 'terminal:two');
    expect(restoreFocus).toHaveBeenCalledOnce();
  });
  expect(focusSelected).not.toHaveBeenCalled();
});
it.each([
  { routeKind: 'qualified' },
  { cwd: '/other' },
  { catalog: { ...catalog, client: {} as DaemonClient } },
] satisfies Partial<TerminalScope>[])(
  'reloads the catalog when its scope changes to %j',
  async (update) => {
    vi.mocked(loadSessionCatalogOnce)
      .mockResolvedValueOnce({ sessions: [] })
      .mockResolvedValueOnce({ sessions: [] });
    const initialScope: TerminalScope = {
      cwd,
      sessionId: 'current',
      routeKind: 'legacy',
      catalog,
    };
    const tree = (scope: TerminalScope) => (
      <I18nProvider language="en">
        <TerminalResources
          scope={scope}
          tabs={[tab]}
          onClose={onClose}
          onSelect={onSelect}
          dismiss={vi.fn()}
        />
      </I18nProvider>
    );
    const nextScope = { ...initialScope, ...update };
    await act(async () => root.render(tree(initialScope)));
    await act(async () => root.render(tree(nextScope)));
    expect(loadSessionCatalogOnce).toHaveBeenCalledTimes(2);
    expect(loadSessionCatalogOnce).toHaveBeenLastCalledWith(
      nextScope.catalog!.client,
      expect.objectContaining({
        routeKind: nextScope.routeKind,
        workspaceCwd: nextScope.cwd,
      }),
      { fresh: true },
    );
  },
);
it('clears displayed remote rows while a changed route is loading', async () => {
  let resolveQualified!: (
    value: Awaited<ReturnType<typeof loadSessionCatalogOnce>>,
  ) => void;
  vi.mocked(loadSessionCatalogOnce)
    .mockResolvedValueOnce({
      sessions: [
        { workspaceCwd: cwd, sessionId: 'legacy', displayName: 'Legacy' },
      ],
    })
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveQualified = resolve;
      }),
    );
  const tree = (routeKind: 'legacy' | 'qualified') => (
    <I18nProvider language="en">
      <TerminalResources
        scope={{ cwd, sessionId: 'current', routeKind, catalog }}
        tabs={[tab]}
        onClose={onClose}
        onSelect={onSelect}
        dismiss={vi.fn()}
      />
    </I18nProvider>
  );
  await act(async () => root.render(tree('legacy')));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain('Legacy');
  await act(async () => root.render(tree('qualified')));
  expect(dialog.textContent).not.toContain('Legacy');
  expect(dialog.querySelector('[role="status"]')?.textContent).toContain(
    'Loading...',
  );
  await act(async () => resolveQualified({ sessions: [] }));
});
it('distinguishes identical terminal names in sessions with the same title', async () => {
  const ids = ['12345678-a', '12345678-b'];
  vi.mocked(loadSessionCatalogOnce).mockResolvedValueOnce({
    sessions: ids.map((sessionId) => ({
      workspaceCwd: cwd,
      sessionId,
      displayName: 'Build',
    })),
  });
  const dialog = await render();
  const buttons = dialog.querySelectorAll<HTMLButtonElement>(
    'button[aria-label^="Open: Build"]',
  );
  expect(buttons).toHaveLength(2);
  expect(buttons[0].ariaLabel).not.toBe(buttons[1].ariaLabel);
  expect(buttons[0].ariaLabel).toContain('12345678-a');
  expect(buttons[1].ariaLabel).toContain('12345678-b');
  expect(buttons[0].closest('li')?.textContent).not.toBe(
    buttons[1].closest('li')?.textContent,
  );
  expect(dialog.textContent).not.toContain('Tests · #');
  act(() => buttons[1].click());
  expect(catalog.locate).toHaveBeenCalledWith(ids[1], 'terminal:two');
});
it('shows loading until the catalog resolves', async () => {
  let finish!: (
    value: Awaited<ReturnType<typeof loadSessionCatalogOnce>>,
  ) => void;
  vi.mocked(loadSessionCatalogOnce).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const dialog = await render();
  expect(dialog.querySelector('[role="status"]')?.textContent).toContain(
    'Loading...',
  );
  expect(dialog.textContent).not.toContain('Project B');
  await act(async () =>
    finish({
      sessions: [
        { workspaceCwd: cwd, sessionId: 'visible', displayName: 'Project B' },
      ],
    }),
  );
  expect(dialog.querySelector('[role="status"]')?.textContent).not.toContain(
    'Loading...',
  );
  expect(dialog.textContent).toContain('Project B');
});
it('ignores a stale catalog response after the route changes', async () => {
  let resolveLegacy!: (
    value: Awaited<ReturnType<typeof loadSessionCatalogOnce>>,
  ) => void;
  let resolveCurrent!: (
    value: Awaited<ReturnType<typeof loadSessionCatalogOnce>>,
  ) => void;
  vi.mocked(loadSessionCatalogOnce)
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLegacy = resolve;
      }),
    )
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCurrent = resolve;
      }),
    );
  const tree = (routeKind: 'legacy' | 'qualified') => (
    <I18nProvider language="en">
      <TerminalResources
        scope={{ cwd, sessionId: 'current', routeKind, catalog }}
        tabs={[tab]}
        onClose={onClose}
        onSelect={onSelect}
        dismiss={vi.fn()}
      />
    </I18nProvider>
  );
  await act(async () => root.render(tree('legacy')));
  await act(async () => root.render(tree('qualified')));
  await act(async () =>
    resolveCurrent({
      sessions: [
        { workspaceCwd: cwd, sessionId: 'fresh', displayName: 'Fresh' },
      ],
    }),
  );
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain('Fresh');
  await act(async () =>
    resolveLegacy({
      sessions: [
        { workspaceCwd: cwd, sessionId: 'stale', displayName: 'Stale' },
      ],
    }),
  );
  expect(dialog.textContent).not.toContain('Stale');
  expect(dialog.textContent).toContain('Fresh');
});
it('ignores a stale catalog rejection after the route changes', async () => {
  let rejectLegacy!: (error: Error) => void;
  let resolveCurrent!: (
    value: Awaited<ReturnType<typeof loadSessionCatalogOnce>>,
  ) => void;
  vi.mocked(loadSessionCatalogOnce)
    .mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectLegacy = reject;
      }),
    )
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCurrent = resolve;
      }),
    );
  const tree = (routeKind: 'legacy' | 'qualified') => (
    <I18nProvider language="en">
      <TerminalResources
        scope={{ cwd, sessionId: 'current', routeKind, catalog }}
        tabs={[tab]}
        onClose={onClose}
        onSelect={onSelect}
        dismiss={vi.fn()}
      />
    </I18nProvider>
  );
  await act(async () => root.render(tree('legacy')));
  await act(async () => root.render(tree('qualified')));
  await act(async () =>
    resolveCurrent({
      sessions: [
        { workspaceCwd: cwd, sessionId: 'fresh', displayName: 'Fresh' },
      ],
    }),
  );
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain('Fresh');
  await act(async () => rejectLegacy(new Error('offline')));
  expect(dialog.textContent).toContain('Fresh');
  expect(dialog.textContent).not.toContain('Failed to load');
});
it('restarts duplicate-title numbering for each owner group', async () => {
  vi.mocked(loadSessionCatalogOnce).mockResolvedValueOnce({
    sessions: [
      { workspaceCwd: cwd, sessionId: 'remote', displayName: 'Project B' },
    ],
  });
  catalog.saved.mockReturnValueOnce([
    { ...tab, id: 'terminal:remote-one' },
    { ...tab, id: 'terminal:remote-two' },
  ]);
  const dialog = await render(true, [
    tab,
    { ...tab, id: 'terminal:local-two' },
  ]);
  const labels = (prefix: string) =>
    Array.from(
      dialog.querySelectorAll<HTMLButtonElement>(
        `button[aria-label^="${prefix}"]`,
      ),
      (button) => button.ariaLabel,
    );
  expect(labels('Open: Current session')).toEqual([
    'Open: Current session · Build · #1',
    'Open: Current session · Build · #2',
  ]);
  expect(labels('Open: Project B')).toEqual([
    'Open: Project B · Build · #1',
    'Open: Project B · Build · #2',
  ]);
});
it('shows an empty-state line only for a complete empty saved-tab list', async () => {
  vi.mocked(loadSessionCatalogOnce).mockResolvedValueOnce({ sessions: [] });
  let dialog = await render(true, []);
  expect(dialog.textContent).toContain('No saved terminal tabs to show.');
  act(() => root.unmount());
  root = createRoot(document.createElement('div'));
  vi.mocked(loadSessionCatalogOnce).mockRejectedValueOnce(new Error('offline'));
  dialog = await render(true, []);
  expect(dialog.textContent).toContain('Failed to load');
  expect(dialog.textContent).not.toContain('No saved terminal tabs to show.');
  act(() => root.unmount());
  root = createRoot(document.createElement('div'));
  vi.mocked(loadSessionCatalogOnce).mockResolvedValueOnce({
    sessions: [],
    truncated: true,
  });
  dialog = await render(true, []);
  expect(dialog.textContent).toContain('Some sessions are not shown');
  expect(dialog.textContent).not.toContain('No saved terminal tabs to show.');
});
it('reloads the catalog when the client or workspace changes', async () => {
  vi.mocked(loadSessionCatalogOnce).mockResolvedValue({ sessions: [] });
  const otherClient = {} as DaemonClient;
  const tree = (client: DaemonClient, workspaceCwd = cwd) => (
    <I18nProvider language="en">
      <TerminalResources
        scope={{
          cwd: workspaceCwd,
          sessionId: 'current',
          catalog: { ...catalog, client },
        }}
        tabs={[tab]}
        onClose={onClose}
        onSelect={onSelect}
        dismiss={vi.fn()}
      />
    </I18nProvider>
  );
  await act(async () => root.render(tree(catalog.client)));
  await act(async () => root.render(tree(otherClient)));
  expect(loadSessionCatalogOnce).toHaveBeenLastCalledWith(
    otherClient,
    expect.objectContaining({ workspaceCwd: cwd }),
    { fresh: true },
  );
  await act(async () => root.render(tree(otherClient, '/other')));
  expect(loadSessionCatalogOnce).toHaveBeenLastCalledWith(
    otherClient,
    expect.objectContaining({ workspaceCwd: '/other' }),
    { fresh: true },
  );
});
it('does not claim an empty saved-tab list when the catalog is unavailable', async () => {
  const dialog = await render(false, []);
  expect(dialog.textContent).toContain('Saved tabs shown: 0');
  expect(dialog.textContent).not.toContain('No saved terminal tabs to show.');
  expect(dialog.textContent).not.toContain('Loading...');
  expect(dialog.textContent).not.toContain('Failed to load');
});
it('does not show the empty state while a zero-row catalog is loading', async () => {
  let finish!: (
    value: Awaited<ReturnType<typeof loadSessionCatalogOnce>>,
  ) => void;
  vi.mocked(loadSessionCatalogOnce).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const dialog = await render(true, []);
  expect(dialog.querySelector('[role="status"]')?.textContent).toContain(
    'Loading...',
  );
  expect(dialog.textContent).not.toContain('No saved terminal tabs to show.');
  await act(async () => finish({ sessions: [] }));
  expect(dialog.textContent).toContain('No saved terminal tabs to show.');
  expect(dialog.textContent).not.toContain('Loading...');
});
it('does not reload the catalog for fresh scope objects with unchanged inputs', async () => {
  vi.mocked(loadSessionCatalogOnce).mockResolvedValueOnce({ sessions: [] });
  const tree = (sessionId: string) => (
    <I18nProvider language="en">
      <TerminalResources
        scope={{
          cwd,
          sessionId,
          catalog: { ...catalog, client: catalog.client },
        }}
        tabs={[tab]}
        onClose={onClose}
        onSelect={onSelect}
        dismiss={vi.fn()}
      />
    </I18nProvider>
  );
  await act(async () => root.render(tree('current')));
  expect(loadSessionCatalogOnce).toHaveBeenCalledTimes(1);
  await act(async () => root.render(tree('current')));
  expect(loadSessionCatalogOnce).toHaveBeenCalledTimes(1);
  await act(async () => root.render(tree('another')));
  expect(loadSessionCatalogOnce).toHaveBeenCalledTimes(1);
});
it('uses 44px touch targets for manager row actions', async () => {
  const dialog = await render(false, [tab]);
  const buttons = dialog.querySelectorAll<HTMLButtonElement>('li button');
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    expect(button.classList.contains('pointer-coarse:min-h-11')).toBe(true);
    expect(button.classList.contains('pointer-coarse:min-w-11')).toBe(true);
  }
});
it('distinguishes local close actions without renaming the saved tabs', async () => {
  const second = { ...tab, id: 'terminal:other' };
  const dialog = await render(false, [
    tab,
    second,
    { ...tab, id: 'terminal:third', title: 'Build · #1' },
  ]);
  const buttons = dialog.querySelectorAll<HTMLButtonElement>(
    'button[aria-label^="Terminate and close:"]',
  );
  expect(buttons).toHaveLength(3);
  expect(new Set(Array.from(buttons, (button) => button.ariaLabel)).size).toBe(
    3,
  );
  act(() => buttons[1].click());
  expect(onClose).toHaveBeenCalledWith(second.id);
  expect(second.title).toBe('Build');
});
it('moves focus to the adjacent close button after closing a row', async () => {
  const rows = [
    tab,
    { ...tab, id: 'terminal:two', title: 'Second' },
    { ...tab, id: 'terminal:three', title: 'Third' },
  ];
  const onCloseRow = vi.fn();
  function Manager() {
    const [tabs, setTabs] = useState(rows);
    return (
      <I18nProvider language="en">
        <TerminalResources
          scope={{ cwd, sessionId: 'current' }}
          tabs={tabs}
          onClose={(id) => {
            onCloseRow(id);
            setTabs((current) => current.filter((item) => item.id !== id));
          }}
          onSelect={onSelect}
          dismiss={vi.fn()}
        />
      </I18nProvider>
    );
  }
  await act(async () => root.render(<Manager />));
  const closeButtons = () =>
    Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        'button[aria-label^="Terminate and close:"]',
      ),
    );
  expect(closeButtons()).toHaveLength(3);
  const secondButton = closeButtons()[1]!;
  secondButton.focus();
  act(() => secondButton.click());
  await vi.waitFor(() => {
    expect(onCloseRow).toHaveBeenCalledWith('terminal:two');
    expect(closeButtons()).toHaveLength(2);
    expect(document.activeElement).toBe(closeButtons()[1]);
  });
  act(() => closeButtons()[1]!.click());
  await vi.waitFor(() => {
    expect(closeButtons()).toHaveLength(1);
    expect(document.activeElement).toBe(closeButtons()[0]);
  });
  act(() => closeButtons()[0]!.click());
  await vi.waitFor(() => {
    expect(closeButtons()).toHaveLength(0);
    expect(document.activeElement).toBe(
      document.querySelector('[data-slot="dialog-content"]'),
    );
  });
});
it('shortens untitled labels but locates the full session id', async () => {
  const sessionId = '12345678-1111-2222-3333-444444444444';
  vi.mocked(loadSessionCatalogOnce).mockResolvedValueOnce({
    sessions: [{ workspaceCwd: cwd, sessionId, displayName: '  ' }],
  });
  const dialog = await render();
  expect(dialog.textContent).not.toContain(sessionId);
  act(() =>
    dialog
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open: Untitled session · 12345678 · Tests"]',
      )!
      .click(),
  );
  expect(catalog.locate).toHaveBeenCalledWith(sessionId, 'terminal:two');
});
it.each([
  { nextCursor: 'more' },
  { truncated: true },
  { liveMergeFailed: true },
])('discloses an incomplete catalog %j', async (metadata) => {
  vi.mocked(loadSessionCatalogOnce).mockResolvedValueOnce({
    sessions: [],
    ...metadata,
  });
  expect(
    (await render()).querySelector('[role="status"]')?.textContent,
  ).toContain('Some sessions are not shown');
});
it('keeps current tab actions available when the catalog fails', async () => {
  vi.mocked(loadSessionCatalogOnce).mockRejectedValueOnce(new Error('offline'));
  const dialog = await render();
  expect(dialog.textContent).toContain('Failed to load');
  expect(catalog.saved).not.toHaveBeenCalled();
  act(() =>
    dialog
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Terminate and close: Build"]',
      )!
      .click(),
  );
  expect(onClose).toHaveBeenCalledWith(tab.id);
});
it('restores only the requested owner and tab once, ignoring superseded navigation', () => {
  const jump = createTerminalJump();
  const invocation = { current: 0 };
  const load = vi.fn(async () => {
    invocation.current++;
  });
  const key = `${cwd}\0other`;
  const options = {
    cwd,
    sessionId: 'current',
    client: catalog.client,
    panels: { current: { [key]: { tabs: [tab] } } },
    keyFor: (id: string, dir: string) => `${dir}\0${id}`,
    load,
    invocation,
    report: vi.fn(),
  };
  expect(jump.scope({ ...options, enabled: false })).toBeUndefined();
  expect(
    jump.scope({ ...options, enabled: true, cwd: undefined }),
  ).toBeUndefined();
  const scoped = jump.scope({
    ...options,
    enabled: true,
    routeKind: 'legacy',
  })!;
  expect(scoped.routeKind).toBe('legacy');
  const currentOnly = jump.scope({
    ...options,
    enabled: true,
    client: undefined,
  })!;
  expect(currentOnly).toMatchObject({ cwd, sessionId: 'current' });
  expect(currentOnly.catalog).toBeUndefined();
  const remote = scoped.catalog!;
  expect(remote.saved('other')).toEqual([tab]);
  expect(remote.saved('missing-session')).toEqual([]);
  remote.locate('other', tab.id);
  expect(load).toHaveBeenCalledWith('other', cwd);
  expect(jump.isPending(key)).toBe(true);
  expect(jump.isPending('wrong')).toBe(false);
  expect(jump.take('wrong', [tab])).toBeUndefined();
  expect(jump.take(key, [tab])).toBe(tab.id);
  expect(jump.isPending(key)).toBe(false);
  expect(jump.take(key, [tab])).toBeUndefined();
  remote.locate('other', tab.id);
  expect(jump.take(key, [tab], true)).toBeUndefined();
  expect(jump.take(key, [tab])).toBeUndefined();
  remote.locate('other', tab.id);
  jump.cancel('wrong-key');
  expect(jump.take(key, [tab])).toBe(tab.id);
  remote.locate('other', tab.id);
  jump.cancel(key);
  expect(jump.take(key, [tab])).toBeUndefined();
  remote.locate('other', tab.id);
  invocation.current++;
  expect(jump.isPending(key)).toBe(false);
  expect(jump.take(key, [tab])).toBeUndefined();
  remote.locate('other', tab.id);
  expect(jump.take(key, [{ ...tab, workspaceCwd: '/other' }])).toBeUndefined();
  remote.locate('other', tab.id);
  expect(jump.take(key, [{ ...tab, id: 'replacement' }])).toBeUndefined();
  const otherTab = { ...tab, id: 'terminal:other' };
  remote.locate('other', tab.id);
  remote.locate('other2', otherTab.id);
  expect(jump.take(`${cwd}\0other2`, [otherTab])).toBe(otherTab.id);
  expect(jump.take(key, [tab])).toBeUndefined();
});

it('ignores rejections from superseded jumps', async () => {
  const report = vi.fn();
  const invocation = { current: 0 };
  let rejectStale!: (error: Error) => void;
  const staleLoad = vi.fn(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectStale = reject;
      }),
  );
  const stale = createTerminalJump();
  const staleRemote = stale.scope({
    enabled: true,
    cwd,
    sessionId: 'current',
    client: catalog.client,
    panels: { current: {} },
    keyFor: (id: string, dir: string) => `${dir}\0${id}`,
    load: staleLoad,
    invocation,
    report,
  })!.catalog!;
  staleRemote.locate('other', tab.id);
  invocation.current++;
  await act(async () => {
    rejectStale(new Error('stale'));
    await Promise.resolve();
  });
  expect(report).not.toHaveBeenCalled();

  let rejectFirst!: (error: Error) => void;
  const otherTab = { ...tab, id: 'terminal:other' };
  const secondLoad = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    )
    .mockImplementationOnce(() => new Promise<void>(() => {}));
  const second = createTerminalJump();
  const secondRemote = second.scope({
    enabled: true,
    cwd,
    sessionId: 'current',
    client: catalog.client,
    panels: { current: {} },
    keyFor: (id: string, dir: string) => `${dir}\0${id}`,
    load: secondLoad,
    invocation: { current: 0 },
    report,
  })!.catalog!;
  secondRemote.locate('first', tab.id);
  secondRemote.locate('second', otherTab.id);
  await act(async () => {
    rejectFirst(new Error('old'));
    await Promise.resolve();
  });
  expect(report).not.toHaveBeenCalled();
  expect(second.take(`${cwd}\0second`, [otherTab])).toBe(otherTab.id);
  expect(second.take(`${cwd}\0first`, [tab])).toBeUndefined();
});

it('hands focus to the selected terminal and dismisses on local open', async () => {
  const restoreFocus = vi.fn();
  const focusSelected = vi.fn();
  const dismiss = vi.fn();
  function Manager() {
    const [open, setOpen] = useState(true);
    return open ? (
      <I18nProvider language="en">
        <TerminalResources
          scope={{ cwd, sessionId: 'current' }}
          tabs={[tab]}
          onClose={onClose}
          onSelect={onSelect}
          restoreFocus={restoreFocus}
          focusSelected={focusSelected}
          dismiss={() => {
            dismiss();
            setOpen(false);
          }}
        />
      </I18nProvider>
    ) : null;
  }
  await act(async () => root.render(<Manager />));
  expect(loadSessionCatalogOnce).not.toHaveBeenCalled();
  const open = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Open: Current session · Build"]',
  )!;
  await act(async () => {
    open.click();
  });
  await vi.waitFor(() => {
    expect(dismiss).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith(tab.id);
    expect(restoreFocus).toHaveBeenCalledOnce();
    expect(focusSelected).toHaveBeenCalledOnce();
    expect(restoreFocus.mock.invocationCallOrder[0]).toBeLessThan(
      focusSelected.mock.invocationCallOrder[0],
    );
  });
});
