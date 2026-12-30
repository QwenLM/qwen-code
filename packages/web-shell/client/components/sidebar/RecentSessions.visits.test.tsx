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
import { markSessionCatalogDeleted } from '../../session-catalog/session-catalog-store';
import { RecentSessions } from './RecentSessions';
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

function Sidebar({
  visit,
  selection,
  trusted = true,
}: {
  visit?: SessionVisit;
  selection?: boolean;
  trusted?: boolean;
}) {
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
    { active: true, workspaces, includeStandalone: true },
  );
  return (
    <RecentSessions
      client={client}
      visits={visits}
      selectionMode={selection}
      workspaces={workspaces}
      includeStandalone
      organizationEnabled
      sourceMetadataEnabled
      foldWorking
      refreshKey={refreshKey}
      onNewSession={() => {}}
      newSessionDisabled={false}
      renderSession={({ session, workspaceCwd }, ambiguous) => (
        <div data-row data-ambiguous={ambiguous}>
          {workspaceCwd ?? 'solo'}:{session.displayName}
        </div>
      )}
    />
  );
}

async function render(visit?: SessionVisit, selection = false, trusted = true) {
  await act(async () =>
    root.render(
      <Sidebar visit={visit} selection={selection} trusted={trusted} />,
    ),
  );
  return [...container.querySelectorAll('[data-row]')].map(
    (node) => node.textContent,
  );
}

beforeEach(() => {
  window.localStorage.clear();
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
  markSessionCatalogDeleted(client, ['0'], '/one');
  expect(await render()).toEqual(['/two:0']);
  list.mockRejectedValue(new Error('unavailable'));
  refreshKey++;
  expect(await render()).toEqual(['solo:0']);
  expect(container.textContent).toContain('sidebar.loadFailed');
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
