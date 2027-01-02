// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  loadSessionCatalogOnce,
  isSessionCatalogArchived,
  markSessionCatalogArchived,
  markSessionCatalogDeleted,
  unmarkSessionCatalogArchived,
} from '../../session-catalog/session-catalog-store';
import { RecentSessions } from './RecentSessions';
import type { SessionSort, SessionView } from './SessionSortMenu';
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
  view?: SessionView;
  context?: 'live' | 'legacy';
  batchCatalogEnabled?: boolean;
  hideSessionId?: string;
  sortBy?: SessionSort;
  groupByParent?: boolean;
  editingRecent?: boolean;
  includeStandalone?: boolean;
  liveStateEnabled?: boolean;
  liveStateChangeToken?: number;
  consumeLiveStateDirtyWorkspaces?: () => ReadonlySet<string> | undefined;
}
let currentOptions: SidebarOptions = {};

function Sidebar({
  visit,
  selection,
  trusted = true,
  view = 'visited',
  context,
  batchCatalogEnabled,
  hideSessionId,
  sortBy,
  groupByParent,
  editingRecent,
  includeStandalone = true,
  liveStateEnabled,
  liveStateChangeToken,
  consumeLiveStateDirtyWorkspaces,
}: {
  visit?: SessionVisit;
  selection?: boolean;
  trusted?: boolean;
} & SidebarOptions) {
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
      sessionContext:
        context === 'live'
          ? { kind: 'live' }
          : context === 'legacy'
            ? undefined
            : visit?.workspaceCwd
              ? { kind: 'workspace', cwd: visit.workspaceCwd }
              : { kind: 'standalone' },
    },
    {
      active: true,
      primaryWorkspaceCwd: '/one',
      workspaces,
      includeStandalone,
    },
  );
  return (
    <RecentSessions
      key={String(includeStandalone)}
      client={client}
      view={view}
      visits={visits}
      batchCatalogEnabled={batchCatalogEnabled}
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
      renderSession={({ session, workspaceCwd }, ambiguous) =>
        session.sessionId === hideSessionId ? null : (
          <div data-row data-ambiguous={ambiguous} tabIndex={0}>
            {workspaceCwd ?? 'solo'}:{session.displayName}
          </div>
        )
      }
    />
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
  expect(await render()).toEqual([]);
  expect(container.textContent).toContain('sidebar.noSessions');
});

it.each([false, true])(
  'retains only eligible visits on failed full reload, batch=%s',
  async (batchCatalogEnabled) => {
    const batch = vi.fn().mockResolvedValue({
      workspaces: ['/one', '/two'].map((cwd) => ({
        cwd,
        workspace: cwd,
        sessions: [session('0')],
      })),
    });
    const standalone = vi.fn().mockResolvedValue({ sessions: [session('0')] });
    Object.assign(client, {
      listSessionsCatalog: batch,
      listStandaloneSessionsPage: standalone,
    });
    await render(one, false, true, { batchCatalogEnabled });
    await render(two);
    const expected = ['solo:0', '/two:0'];
    await render({ sessionId: '0' });
    act(() => markSessionCatalogDeleted(client, ['0'], '/one'));
    expect(await render()).toEqual(expected);
    const fail = new Error('transient 500');
    const workspaceRead = batchCatalogEnabled ? batch : list;
    workspaceRead.mockClear().mockRejectedValue(fail);
    standalone.mockClear().mockRejectedValue(fail);
    refreshKey++;
    expect(await render()).toEqual(expected);
    expect(workspaceRead).toHaveBeenCalledTimes(batchCatalogEnabled ? 1 : 2);
    expect(standalone).toHaveBeenCalledOnce();
    const retry = container.querySelector<HTMLButtonElement>(
      '[data-focus-key="retry"]',
    )!;
    expect(retry.textContent).toBe('sidebar.loadFailed');
    expect(await render(undefined, false, true, { view: 'activity' })).toEqual(
      [],
    );
    expect(await render(undefined, false, true, { view: 'visited' })).toEqual(
      expected,
    );
    batch.mockResolvedValue({
      workspaces: ['/one', '/two'].map((cwd) => ({
        cwd,
        workspace: cwd,
        sessions: [],
      })),
    });
    list.mockResolvedValue({ sessions: [] });
    standalone.mockResolvedValue({ sessions: [] });
    await act(async () => retry.click());
    expect(container.querySelector('[data-focus-key="retry"]')).toBeNull();
    expect(container.textContent).toContain('sidebar.noSessions');
  },
);

it('ignores live sessions but resolves a legacy session to the primary workspace', async () => {
  await render({ sessionId: '0' }, false, true, { context: 'live' });
  expect(container.querySelector('[data-row]')).toBeNull();
  expect(
    await render({ sessionId: '1' }, false, true, { context: 'legacy' }),
  ).toEqual(['/one:1']);
});

it('recovers a standalone visit outside a partial page until a complete read', async () => {
  const target = { sessionId: 'older-standalone' };
  const lookup = vi.fn().mockResolvedValue({
    ...session('older-standalone'),
    sourceType: 'standalone',
    context: { kind: 'standalone' },
  });
  const standaloneList = vi.fn().mockResolvedValue({
    sessions: Array.from({ length: 50 }, (_, i) => ({
      ...session(`standalone-${i}`),
      sourceType: 'standalone',
    })),
    nextCursor: 'more',
  });
  Object.assign(client, {
    listStandaloneSessionsPage: standaloneList,
    getStandaloneSession: lookup,
  });
  await render();
  await render(target);
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
  expect(await render(target)).toEqual(['solo:older-standalone']);
  expect(lookup).toHaveBeenCalledWith('older-standalone');

  standaloneList.mockResolvedValue({ sessions: [] });
  refreshKey++;
  expect(await render(target)).toEqual([]);
  standaloneList.mockResolvedValue({ sessions: [], nextCursor: 'more' });
  refreshKey++;
  expect(await render(target)).toEqual([]);
});

it('recovers a first visit outside a partial page from the tree only until a complete read', async () => {
  const target = { workspaceCwd: '/two', sessionId: 'older' };
  list.mockResolvedValueOnce({
    sessions: [{ ...session('older'), workspaceCwd: '/two' }],
  });
  await loadSessionCatalogOnce(client, {
    routeKind: 'legacy',
    workspaceCwd: '/two',
    options: { archiveState: 'active', pageSize: 1000 },
  });
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 10_000);
  list.mockClear().mockResolvedValue({
    sessions: Array.from({ length: 50 }, (_, i) => session(`new-${i}`)),
    nextCursor: 'more',
  });
  await render();
  expect(await render(target)).toEqual(['/two:older']);
  expect(
    list.mock.calls.some(
      ([cwd, options]) => cwd === '/two' && options.pageSize === 50,
    ),
  ).toBe(true);
  expect(await render(target, false, true, { view: 'activity' })).not.toContain(
    '/two:older',
  );
  act(() => markSessionCatalogArchived(client, ['older'], '/two'));
  expect(await render(target, false, true, { view: 'visited' })).toEqual([]);
  act(() => unmarkSessionCatalogArchived(client, ['older'], '/two'));
  expect(await render(target)).toEqual(['/two:older']);
  list.mockResolvedValue({ sessions: [] });
  refreshKey++;
  expect(await render(target)).toEqual([]);
  expect(
    await render(target, false, false, { includeStandalone: false }),
  ).toEqual([]);
  list.mockRejectedValue(new Error('offline'));
  refreshKey++;
  expect(
    await render(target, false, true, { includeStandalone: true }),
  ).toEqual([]);
  refreshKey++;
  expect(await render(target)).toEqual([]);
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
  expect(container.querySelector('section')?.getAttribute('aria-label')).toBe(
    'sidebar.recentlyVisited',
  );
});

it('never changes the supplemental list to visit order on navigation', async () => {
  document.body.appendChild(container);
  const initial = await render(undefined, false, true, { view: 'workspace' });
  const toggle = container.querySelector<HTMLButtonElement>(
    '[data-focus-key="toggle"]',
  )!;
  toggle.focus();
  expect(await render(two)).toEqual(initial);
  expect(toggle.textContent).toBe('sidebar.recentActivity');
  expect(document.activeElement).toBe(toggle);
  expect(container.querySelector('[data-focus-key="switch"]')).toBeNull();
});

it('returns focus to the visited list when its last row disappears inside a ShadowRoot', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const mount = document.createElement('div');
  shadow.appendChild(mount);
  const shadowRoot = createRoot(mount);
  await act(async () => shadowRoot.render(<Sidebar visit={one} />));
  const row = shadow.querySelector<HTMLElement>('[data-row]')!;
  row.focus();
  expect(shadow.activeElement).toBe(row);
  act(() => markSessionCatalogArchived(client, ['0'], '/one'));
  expect(row.isConnected).toBe(false);
  expect(shadow.activeElement).toBe(shadow.querySelector('section'));
  await act(async () => shadowRoot.unmount());
  host.remove();
});

it('does not steal focus from outside the section when the row disappears', async () => {
  document.body.appendChild(container);
  const outside = document.createElement('button');
  document.body.appendChild(outside);
  await render(one);
  const row = container.querySelector<HTMLElement>('[data-row]')!;
  row.focus();
  expect(document.activeElement).toBe(row);
  outside.focus();
  act(() => markSessionCatalogArchived(client, ['0'], '/one'));
  expect(row.isConnected).toBe(false);
  expect(document.activeElement).toBe(outside);
  outside.remove();
});

it('never fills an empty visited view with unrelated activity', async () => {
  expect(await render(one, false, true, { hideSessionId: '0' })).toEqual([]);
  expect(container.querySelector('section')?.getAttribute('aria-label')).toBe(
    'sidebar.recentlyVisited',
  );
  expect(container.textContent).toContain('sidebar.noSessions');
});

it('hides the entire supplement when its only row is suppressed', async () => {
  list.mockResolvedValue({ sessions: [session('0')] });
  await render(one, false, true, { view: 'workspace', hideSessionId: '0' });
  expect(container.childElementCount).toBe(0);
});

it('keeps a collapsed supplement independent from both explicit views', async () => {
  await render(one, false, true, { view: 'workspace' });
  const toggle = container.querySelector<HTMLButtonElement>(
    '[data-focus-key="toggle"]',
  )!;
  await act(async () => toggle.click());
  expect(await render(two)).toEqual([]);
  expect(await render(two, false, true, { view: 'visited' })).toEqual([
    '/two:0',
    '/one:0',
  ]);
  expect(container.querySelector('button[aria-expanded]')).toBeNull();
  const activity = await render(two, false, true, { view: 'activity' });
  expect(activity.length).toBeGreaterThan(5);
  expect(container.querySelector('section')?.getAttribute('aria-label')).toBe(
    'sidebar.recentActivity',
  );
  expect(await render(two, false, true, { view: 'workspace' })).toEqual([]);
  expect(
    container
      .querySelector('[data-focus-key="toggle"]')
      ?.getAttribute('aria-expanded'),
  ).toBe('false');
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
  expect(container.querySelector('section')?.getAttribute('aria-label')).toBe(
    'sidebar.recentlyVisited',
  );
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
  list.mockClear();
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
  expect(list.mock.calls.map(([cwd]) => cwd)).toEqual(['/one']);
  expect(container.textContent).toContain('/one:one');
  expect(container.textContent).toContain('/two:two');
  await render(undefined, false, true, { view: 'activity' });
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
  expect(container.textContent).toContain('sidebar.noSessions');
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

it('keeps the focus anchor on window blur when the document still owns the row', async () => {
  document.body.appendChild(container);
  await render(one);
  const row = container.querySelector<HTMLElement>('[data-row]')!;
  row.focus();
  row.dispatchEvent(
    new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
  );
  expect(document.activeElement).toBe(row);
  act(() => markSessionCatalogArchived(client, ['0'], '/one'));
  expect(document.activeElement).toBe(container.querySelector('section'));
});

it('moves focus to the visited list when a focused visit row is removed', async () => {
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
  expect(document.activeElement).toBe(container.querySelector('section'));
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
    await render(undefined, false, true, {
      view: 'activity',
      includeStandalone: false,
    }),
  ).toEqual(['/one:0', '/two:0']);
  act(() => {
    markSessionCatalogArchived(client, ['0'], '/one');
    markSessionCatalogArchived(client, ['0'], '/two');
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain('/one:0');
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    'sidebar.noSessions',
  );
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
  expect(await render(two, true)).toEqual(['/two:0', '/one:0']);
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
  expect(await render()).toEqual([]);
  expect(container.textContent).toContain('sidebar.noSessions');
});
