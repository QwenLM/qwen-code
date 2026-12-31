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
import { I18nProvider } from '../../i18n';
import { loadSessionCatalogOnce } from '../../session-catalog/session-catalog-store';
import { createTerminalJump, TerminalResources } from './TerminalResources';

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
      options: expect.objectContaining({ archiveState: 'active' }),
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
      options: expect.objectContaining({ archiveState: 'active' }),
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
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(catalog.locate).toHaveBeenCalledWith('visible', 'terminal:two');
  expect(restoreFocus).toHaveBeenCalledOnce();
});
it('reloads the catalog when the available route changes for the same client', async () => {
  vi.mocked(loadSessionCatalogOnce)
    .mockResolvedValueOnce({ sessions: [] })
    .mockResolvedValueOnce({ sessions: [] });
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
  expect(loadSessionCatalogOnce).toHaveBeenLastCalledWith(
    catalog.client,
    expect.objectContaining({ routeKind: 'qualified' }),
    { fresh: true },
  );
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
  expect(buttons[0].closest('li')?.textContent).not.toBe(
    buttons[1].closest('li')?.textContent,
  );
  act(() => buttons[1].click());
  expect(catalog.locate).toHaveBeenCalledWith(ids[1], 'terminal:two');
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
  remote.locate('other', tab.id);
  expect(load).toHaveBeenCalledWith('other', cwd);
  expect(jump.take('wrong', [tab])).toBeUndefined();
  expect(jump.take(key, [tab])).toBe(tab.id);
  expect(jump.take(key, [tab])).toBeUndefined();
  remote.locate('other', tab.id);
  expect(jump.take(key, [tab], true)).toBeUndefined();
  expect(jump.take(key, [tab])).toBeUndefined();
  remote.locate('other', tab.id);
  jump.cancel();
  expect(jump.take(key, [tab])).toBeUndefined();
  remote.locate('other', tab.id);
  invocation.current++;
  expect(jump.take(key, [tab])).toBeUndefined();
  remote.locate('other', tab.id);
  expect(jump.take(key, [{ ...tab, workspaceCwd: '/other' }])).toBeUndefined();
  remote.locate('other', tab.id);
  expect(jump.take(key, [{ ...tab, id: 'replacement' }])).toBeUndefined();
});

it('never queries sessions in current-only mode', async () => {
  const dialog = await render(false);
  expect(loadSessionCatalogOnce).not.toHaveBeenCalled();
  act(() =>
    dialog
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open: Current session · Build"]',
      )!
      .click(),
  );
  expect(onSelect).toHaveBeenCalledWith(tab.id);
});
