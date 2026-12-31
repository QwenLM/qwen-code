// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  isSessionCatalogArchived,
  markSessionCatalogArchived,
  markSessionCatalogDeleted,
  unmarkSessionCatalogArchived,
} from '../../session-catalog/session-catalog-store';
import { RecentSessions } from './RecentSessions';
import type { SessionSort } from './SessionSortMenu';
import { useSessionVisits, type SessionVisit } from './session-visits';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const session = (sessionId: string) => ({
  sessionId,
  updatedAt: '2026-12-20',
  displayName: sessionId,
});
let root: Root;
let container: HTMLDivElement;
let client: DaemonClient;
let list: ReturnType<typeof vi.fn>;
let refreshKey: number;

interface SidebarOptions {
  sortBy?: SessionSort;
  groupByParent?: boolean;
  editingRecent?: boolean;
  includeStandalone?: boolean;
  liveStateEnabled?: boolean;
  liveStateChangeToken?: number;
  consumeLiveStateDirtyWorkspaces?: () => ReadonlySet<string> | undefined;
  withVisitSlot?: boolean;
}
let currentOptions: SidebarOptions = {};

function Sidebar({
  visit,
  selection,
  trusted = true,
  sortBy,
  groupByParent,
  editingRecent,
  includeStandalone = true,
  liveStateEnabled,
  liveStateChangeToken,
  consumeLiveStateDirtyWorkspaces,
  withVisitSlot,
}: {
  visit?: SessionVisit;
  selection?: boolean;
  trusted?: boolean;
} & SidebarOptions) {
  const [visitSlot, setVisitSlot] = useState<HTMLDivElement | null>(null);
  const workspaces = ['/one', '/two'].map((cwd, i) => ({
    cwd,
    id: cwd,
    trusted: i === 0 || trusted,
    primary: i === 0,
  }));
  const visits = useSessionVisits(
    client,
    {
      status: 'connected',
      sessionId: visit?.sessionId,
      sessionContext: visit?.workspaceCwd
        ? { kind: 'workspace', cwd: visit.workspaceCwd }
        : { kind: 'standalone' },
    },
    {
      active: true,
      workspaces,
      includeStandalone,
    },
  );
  return (
    <>
      {withVisitSlot && <div data-visit-slot ref={setVisitSlot} />}
      <RecentSessions
        client={client}
        visits={visits}
        visitSlot={withVisitSlot ? visitSlot : undefined}
        sortBy={sortBy}
        groupByParent={groupByParent}
        editingRecent={editingRecent}
        selectionMode={selection}
        workspaces={workspaces}
        includeStandalone={includeStandalone}
        liveStateEnabled={liveStateEnabled}
        liveStateWorkspaceCwds={workspaces
          .filter((workspace) => workspace.trusted)
          .map((workspace) => workspace.cwd)}
        liveStateChangeToken={liveStateChangeToken}
        consumeLiveStateDirtyWorkspaces={consumeLiveStateDirtyWorkspaces}
        organizationEnabled
        sourceMetadataEnabled
        foldWorking
        refreshKey={refreshKey}
        onNewSession={() => {}}
        newSessionDisabled={false}
        renderSession={({ session, workspaceCwd }, ambiguous) => (
          <div data-row data-ambiguous={ambiguous} tabIndex={0}>
            {workspaceCwd ?? 'solo'}:{session.displayName}
          </div>
        )}
      />
    </>
  );
}

async function render(
  visit?: SessionVisit,
  selection = false,
  trusted = true,
  options?: SidebarOptions,
) {
  if (options) currentOptions = { ...currentOptions, ...options };
  await act(async () =>
    root.render(
      <Sidebar
        visit={visit}
        selection={selection}
        trusted={trusted}
        {...currentOptions}
      />,
    ),
  );
  return [...container.querySelectorAll('[data-row]')].map(
    (node) => node.textContent,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  currentOptions = {};
  container = document.createElement('div');
  root = createRoot(container);
  list = vi.fn().mockResolvedValue({
    sessions: Array.from({ length: 8 }, (_, i) => session(String(i))),
  });
  client = {
    listWorkspaceSessionsPage: list,
    listStandaloneSessionsPage: async () => ({ sessions: [session('0')] }),
  } as unknown as DaemonClient;
  refreshKey = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const one = { sessionId: '0', workspaceCwd: '/one' };
const two = { sessionId: '0', workspaceCwd: '/two' };

it('keeps six distinct foreground visits, re-promotes revisits and ignores hidden transitions', async () => {
  for (let i = 0; i < 7; i++) await render({ ...one, sessionId: String(i) });
  const expected = ['/one:2', '/one:6', '/one:5', '/one:4', '/one:3', '/one:1'];
  expect(await render({ ...one, sessionId: '2' })).toEqual(expected);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  expect(await render(two)).toEqual(expected);
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect((await render(two))[0]).toBe('/two:0');
});

it('isolates standalone, trusted workspaces and daemon clients sharing an id', async () => {
  await render(one);
  await render(two);
  expect(await render({ sessionId: '0' })).toEqual([
    'solo:0',
    '/two:0',
    '/one:0',
  ]);
  expect(container.querySelectorAll('[data-ambiguous=true]')).toHaveLength(3);
  expect(await render(undefined, false, false)).toEqual(['solo:0', '/one:0']);
  client = { ...client } as DaemonClient;
  await render();
  expect(container.textContent).not.toContain('sidebar.continueWork');
});

it('does not expose deleted or unavailable visits via either view', async () => {
  await render(one);
  await render(two);
  act(() => markSessionCatalogDeleted(client, ['0'], '/one'));
  expect(await render()).toEqual(['/two:0']);
  list.mockRejectedValue(new Error('unavailable'));
  refreshKey++;
  expect(await render()).toEqual(['solo:0']);
  expect(container.textContent).toContain('sidebar.loadFailed');
});

it('keeps visited rows when sort or grouping changes after a partial page', async () => {
  await render(one);
  await render(two);
  const background = Array.from({ length: 50 }, (_, i) => ({
    ...session(`background-${i}`),
    updatedAt: '2026-12-21',
  }));
  list.mockResolvedValue({ sessions: background, nextCursor: 'more' });
  refreshKey++;
  expect(await render(two)).toEqual(['/two:0', '/one:0']);
  expect(await render(two, false, true, { sortBy: 'createdAt' })).toEqual([
    '/two:0',
    '/one:0',
  ]);
  expect(await render(two, false, true, { groupByParent: true })).toEqual([
    '/two:0',
    '/one:0',
  ]);
  expect(container.textContent).toContain('sidebar.continueWork');
});

it('restores focus when a newly renderable visit relocates the section', async () => {
  document.body.appendChild(container);
  await render(undefined, false, true, { withVisitSlot: true });
  const toggle = container.querySelector<HTMLButtonElement>(
    '[data-focus-key="toggle"]',
  )!;
  toggle.focus();
  expect(document.activeElement).toBe(toggle);
  await render(one);
  expect(container.querySelector('[data-visit-slot]')?.textContent).toContain(
    '/one:0',
  );
  expect((document.activeElement as HTMLElement | null)?.dataset.focusKey).toBe(
    'toggle',
  );
  act(() => markSessionCatalogArchived(client, ['0'], '/one'));
  list.mockResolvedValue({
    sessions: Array.from({ length: 3 }, (_, i) => session(`bg-${i}`)),
    nextCursor: 'more',
  });
  refreshKey++;
  await render(one);
  expect(
    container.querySelector('[data-visit-slot]')?.textContent,
  ).not.toContain('/one:0');
  expect((document.activeElement as HTMLElement | null)?.dataset.focusKey).toBe(
    'toggle',
  );
});

it('restores focus after relocation inside a ShadowRoot', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const mount = document.createElement('div');
  shadow.appendChild(mount);
  const shadowRoot = createRoot(mount);
  await act(async () =>
    shadowRoot.render(<Sidebar visit={undefined} withVisitSlot />),
  );
  const toggle = shadow.querySelector<HTMLButtonElement>(
    '[data-focus-key="toggle"]',
  )!;
  toggle.focus();
  expect(shadow.activeElement).toBe(toggle);
  await act(async () =>
    shadowRoot.render(<Sidebar visit={one} withVisitSlot />),
  );
  expect(shadow.querySelector('[data-visit-slot]')?.textContent).toContain(
    '/one:0',
  );
  expect((shadow.activeElement as HTMLElement | null)?.dataset.focusKey).toBe(
    'toggle',
  );
  await act(async () => shadowRoot.unmount());
  host.remove();
});

it('falls back to the header toggle when a focused switch disappears', async () => {
  document.body.appendChild(container);
  await render(one);
  const switcher = container.querySelector<HTMLButtonElement>(
    '[data-focus-key="switch"]',
  )!;
  switcher.focus();
  expect(document.activeElement).toBe(switcher);
  act(() => markSessionCatalogArchived(client, ['0'], '/one'));
  list.mockResolvedValue({
    sessions: Array.from({ length: 3 }, (_, i) => session(`bg-${i}`)),
    nextCursor: 'more',
  });
  refreshKey++;
  await render(one);
  expect((document.activeElement as HTMLElement | null)?.dataset.focusKey).toBe(
    'toggle',
  );
});

it('does not steal focus that moved outside the section during relocation', async () => {
  document.body.appendChild(container);
  const outside = document.createElement('button');
  document.body.appendChild(outside);
  await render(undefined, false, true, { withVisitSlot: true });
  const toggle = container.querySelector<HTMLButtonElement>(
    '[data-focus-key="toggle"]',
  )!;
  toggle.focus();
  expect(document.activeElement).toBe(toggle);
  outside.focus();
  expect(document.activeElement).toBe(outside);
  await render(one);
  expect(container.querySelector('[data-visit-slot]')?.textContent).toContain(
    '/one:0',
  );
  expect(document.activeElement).toBe(outside);
  outside.remove();
});

it('does not relocate the section when a visit has no renderable row', async () => {
  list.mockResolvedValue({
    sessions: [{ ...session('0'), isPinned: true }],
  });
  await render(one, false, true, { withVisitSlot: true });
  const section = container.querySelector('[data-testid="recent-sessions"]')!;
  const slot = container.querySelector('[data-visit-slot]')!;
  expect(slot.contains(section)).toBe(false);
  expect(section.getAttribute('aria-label')).toBe('sidebar.recentSessions');
  expect(
    [...section.querySelectorAll('button')].some(
      (button) => button.textContent?.trim() === 'sidebar.recentActivity',
    ),
  ).toBe(false);
});

it('keeps the Resume title and view switch while collapsed', async () => {
  await render(one);
  const section = container.querySelector('[data-testid="recent-sessions"]')!;
  const toggle = section.querySelector<HTMLButtonElement>(
    'button[aria-expanded]',
  )!;
  await act(async () => toggle.click());
  expect(container.querySelectorAll('[data-row]')).toHaveLength(0);
  expect(section.getAttribute('aria-label')).toBe('sidebar.continueWork');
  expect(section.textContent).toContain('sidebar.continueWork');
  const switcher = [...section.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'sidebar.recentActivity',
  )!;
  expect(switcher).toBeDefined();
  expect(switcher.getAttribute('aria-controls')).toBeNull();
});

it('keeps the section name and view switch state synchronized with the rendered view', async () => {
  await render(one);
  const section = container.querySelector('[data-testid="recent-sessions"]')!;
  const findSwitcher = () =>
    section.querySelector<HTMLButtonElement>('button[aria-controls]')!;
  const switcher = findSwitcher();
  expect(section.getAttribute('aria-label')).toBe('sidebar.continueWork');
  expect(switcher.hasAttribute('aria-pressed')).toBe(false);
  expect(switcher.className).toContain('pointer-coarse:min-h-10');
  expect(switcher.className).toContain('focus-visible:ring-2');
  const listId = switcher.getAttribute('aria-controls');
  expect(listId).toBeTruthy();
  expect(
    [...container.querySelectorAll('[id]')].some(
      (element) => element.id === listId,
    ),
  ).toBe(true);
  await act(async () => switcher.click());
  expect(section.getAttribute('aria-label')).toBe('sidebar.recentActivity');
  const next = findSwitcher();
  expect(next.hasAttribute('aria-pressed')).toBe(false);
  expect(next.textContent?.trim()).toBe('sidebar.continueWork');
});

it('styles the view switch as disabled while a Recent row is being edited', async () => {
  await render(one, false, true, { editingRecent: true });
  const switcher = container.querySelector<HTMLButtonElement>(
    'button[aria-controls]',
  )!;
  expect(switcher.disabled).toBe(true);
  expect(switcher.className).toContain('disabled:cursor-default');
  expect(switcher.className).toContain('disabled:opacity-50');
  expect(switcher.className).toContain('disabled:hover:bg-transparent');
  expect(switcher.className).toContain('disabled:hover:text-muted-foreground');
});

it('keeps last-known rows and visits when a targeted reload fails', async () => {
  const oneSession = session('one');
  const twoSession = session('two');
  list.mockImplementation(async (cwd: string) => ({
    sessions: cwd === '/one' ? [oneSession] : [twoSession],
  }));
  await render({ sessionId: 'one', workspaceCwd: '/one' }, false, true, {
    includeStandalone: false,
    liveStateEnabled: true,
  });
  await render({ sessionId: 'two', workspaceCwd: '/two' });
  expect(container.textContent).toContain('sidebar.continueWork');
  const background = Array.from({ length: 50 }, (_, i) => ({
    ...session(`background-${i}`),
    updatedAt: '2026-12-21',
  }));
  list.mockImplementation(async (cwd: string) =>
    cwd === '/one'
      ? { sessions: background, nextCursor: 'more' }
      : { sessions: [twoSession] },
  );
  refreshKey++;
  await render({ sessionId: 'two', workspaceCwd: '/two' });
  expect(container.textContent).toContain('/one:one');
  expect(container.textContent).toContain('/two:two');

  let dirty: Set<string> | undefined = new Set(['/one']);
  const consume = () => {
    const result = dirty;
    dirty = undefined;
    return result;
  };
  list.mockImplementation(async (cwd: string) => {
    if (cwd === '/one') throw new Error('transient 500');
    return { sessions: [twoSession] };
  });
  await render({ sessionId: 'two', workspaceCwd: '/two' }, false, true, {
    liveStateChangeToken: 1,
    consumeLiveStateDirtyWorkspaces: consume,
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(container.textContent).toContain('/one:one');
  expect(container.textContent).toContain('/two:two');
  const switcher = [...container.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'sidebar.recentActivity',
  )!;
  await act(async () => switcher.click());
  expect(container.textContent).toContain('/one:background-0');
});

it('drops archived visits retained from a partial page', async () => {
  await render(one);
  const background = Array.from({ length: 50 }, (_, i) => ({
    ...session(`background-${i}`),
    updatedAt: '2026-12-21',
  }));
  list.mockResolvedValue({ sessions: background, nextCursor: 'more' });
  refreshKey++;
  expect(await render(one)).toEqual(['/one:0']);
  act(() => markSessionCatalogArchived(client, ['0'], '/one'));
  refreshKey++;
  const rows = await render(one);
  expect(rows).not.toContain('/one:0');
  expect(container.textContent).not.toContain('sidebar.continueWork');
  act(() => unmarkSessionCatalogArchived(client, ['0'], '/one'));
  refreshKey++;
  expect(await render(one)).toContain('/one:0');
  act(() => markSessionCatalogArchived(client, ['0'], '/one'));
  list.mockResolvedValue({
    sessions: [session('0')],
    nextCursor: 'more',
  });
  refreshKey++;
  expect(await render(one)).toContain('/one:0');
  expect(isSessionCatalogArchived(client, '0', '/one')).toBe(false);
});

it('does not clear an archive mark when a targeted load refreshes only another workspace', async () => {
  await render(one, false, true, {
    includeStandalone: false,
    liveStateEnabled: true,
  });
  await render(two);
  act(() => markSessionCatalogArchived(client, ['0'], '/one'));
  let dirty: Set<string> | undefined = new Set(['/two']);
  const consume = () => {
    const result = dirty;
    dirty = undefined;
    return result;
  };
  list.mockClear();
  list.mockImplementation(async (cwd: string) => ({
    sessions: cwd === '/two' ? [session('0')] : [],
  }));
  await render(two, false, true, {
    liveStateChangeToken: 1,
    consumeLiveStateDirtyWorkspaces: consume,
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(list.mock.calls.map(([cwd]) => cwd)).toEqual(['/two']);
  expect(isSessionCatalogArchived(client, '0', '/one')).toBe(true);
  expect(container.textContent).not.toContain('/one:0');
});

it('keeps an archive mark set while a fresh workspace list response is in flight', async () => {
  await render(one);
  list.mockImplementation(async (cwd: string) => {
    if (cwd === '/one') {
      markSessionCatalogArchived(client, ['0'], '/one');
    }
    return { sessions: [session('0')], nextCursor: 'more' };
  });
  refreshKey++;
  await render(one);
  await act(async () => {
    await Promise.resolve();
  });
  expect(isSessionCatalogArchived(client, '0', '/one')).toBe(true);
  expect(container.textContent).not.toContain('/one:0');
});

it('normalizes workspace visit paths to the configured workspace cwd', async () => {
  expect(await render({ sessionId: '0', workspaceCwd: '/one/' })).toEqual([
    '/one:0',
  ]);
});

it('moves focus to the header toggle when a focused visit row is removed', async () => {
  document.body.appendChild(container);
  await render(one);
  expect(await render(two)).toEqual(['/two:0', '/one:0']);
  const focusedRow = container.querySelector<HTMLElement>('[data-row]')!;
  focusedRow.focus();
  expect(document.activeElement).toBe(focusedRow);
  act(() => markSessionCatalogArchived(client, ['0'], '/two'));
  await act(async () => {
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain('/two:0');
  expect((document.activeElement as HTMLElement | null)?.dataset.focusKey).toBe(
    'toggle',
  );
});

it('does not reclaim focus after blur to the page body when a focused row is removed', async () => {
  document.body.appendChild(container);
  await render(one);
  await render(two);
  const focusedRow = container.querySelector<HTMLElement>('[data-row]')!;
  focusedRow.focus();
  focusedRow.blur();
  expect(document.activeElement).toBe(document.body);
  act(() => markSessionCatalogArchived(client, ['0'], '/two'));
  await act(async () => {
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain('/two:0');
  expect(document.activeElement).toBe(document.body);
});

it('shows the empty state when archive marks hide the last entries', async () => {
  list.mockResolvedValue({ sessions: [session('0')] });
  expect(
    await render(undefined, false, true, { includeStandalone: false }),
  ).toEqual(['/one:0', '/two:0']);
  act(() => {
    markSessionCatalogArchived(client, ['0'], '/one');
    markSessionCatalogArchived(client, ['0'], '/two');
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain('/one:0');
  expect(
    container
      .querySelector('[data-focus-key="toggle"]')
      ?.getAttribute('aria-description'),
  ).toBe('sidebar.noSessions');
});

it('retains visits outside partial activity pages, but not after authoritative removal or archive', async () => {
  await render(one);
  await render(two);
  const background = Array.from({ length: 50 }, (_, i) => ({
    ...session(`background-${i}`),
    updatedAt: '2026-12-21',
  }));
  list.mockResolvedValue({ sessions: background, nextCursor: 'more' });
  refreshKey++;
  expect(await render(two)).toEqual(['/two:0', '/one:0']);
  const selected = await render(two, true);
  expect(selected).toHaveLength(5);
  expect(selected.every((text) => text?.includes('background'))).toBe(true);
  expect(await render(two)).toEqual(['/two:0', '/one:0']);
  list.mockImplementation(async (cwd: string) => ({
    sessions:
      cwd === '/one'
        ? [{ ...session('0'), displayName: 'renamed', isRunning: true }]
        : [],
  }));
  refreshKey++;
  expect(await render()).toEqual(['/one:renamed']);
  list.mockResolvedValue({ sessions: [{ ...session('0'), isArchived: true }] });
  refreshKey++;
  expect(await render()).toEqual(['solo:0']);
  expect(container.textContent).not.toContain('sidebar.continueWork');
});
