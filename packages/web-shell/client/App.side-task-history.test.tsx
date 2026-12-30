/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import {
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

const item = (text: string) =>
  Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (row) => row.textContent?.includes(text),
  );
const first = { sessionId: 'a', displayName: 'Alpha' };
const second = { sessionId: 'b', displayName: 'Beta' };

async function setup() {
  mockConnection.capabilities.features = [
    'session_side_task',
    'session_archive',
    'session_archive_idle_guard',
  ];
  const more = vi.fn(async () => ({
    sessions: [first, second],
    nextCursor: 'opaque',
  }));
  mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
    async (
      _cwd: string,
      options?: { sourceId?: string; cursor?: string; archiveState?: string },
    ) => {
      if (options?.archiveState !== 'active' || !options.sourceId)
        return { sessions: [] };
      if (options.sourceId === 'session-2')
        return { sessions: [{ sessionId: 'c', displayName: 'Gamma' }] };
      if (options.cursor === 'opaque') return more();
      return { sessions: [first], nextCursor: 'opaque' };
    },
  );
  const open = { open: true, tabs: [], activeTabId: null };
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      '/tmp/project\0session-1': open,
      '/tmp/project\0session-2': open,
    }),
  );
  const { rerender } = renderApp();
  await flush();
  const trigger = Array.from(
    document.querySelectorAll(
      '[data-testid="right-panel-empty-actions"] button',
    ),
  ).find((row) => row.textContent?.includes('Side task'))!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  await flush();
  expect(item('Alpha')).toBeDefined();
  return { more, rerender };
}

it('retains results on failure, retries the same page once and stops a repeated cursor', async () => {
  const { more } = await setup();
  more.mockRejectedValueOnce(new Error('offline'));
  const load = item('Load more')!;
  await act(async () => {
    load.click();
    load.click();
  });
  expect(more).toHaveBeenCalledOnce();
  expect(item('Alpha')).toBeDefined();
  await act(async () => item('Try again')!.click());
  expect(more).toHaveBeenCalledTimes(2);
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).toEqual(['Alpha', 'Beta']);
  expect(item('Load more')).toBeUndefined();
  expect(testState.latestArtifactPanelProps?.tabs).toEqual([]);
});

it.each(['archive', 'restore'])(
  'ignores a late %s while another parent is paging',
  async (action) => {
    const { rerender } = await setup();
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mutation = vi.fn(async () => {
      await pending;
      return {
        archived: ['c'],
        unarchived: ['c'],
        alreadyArchived: [],
        alreadyActive: [],
        notFound: [],
        errors: [],
      };
    });
    mockWorkspace.client.workspaceByCwd.mockReturnValue({
      ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
      archiveSessionsData: mutation,
      unarchiveSessionsData: mutation,
    });
    const props = testState.latestArtifactPanelProps!;
    const mutate =
      action === 'archive'
        ? props.onArchiveSideTasks
        : props.onUnarchiveSideTasks;
    const done = mutate!(props.sideTasks!);
    expect(mutation).toHaveBeenCalledOnce();
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    await act(async () =>
      testState.latestArtifactPanelProps!.sideTaskMore!.load(),
    );
    const titles = () =>
      testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title);
    expect(titles()).toEqual(['Alpha', 'Beta']);
    await act(async () => {
      release();
      await done;
    });
    await flush();
    expect(titles()).toEqual(['Alpha', 'Beta']);
  },
);

it('discards a late page after switching parents', async () => {
  const { more, rerender } = await setup();
  let release!: () => void;
  more.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { sessions: [second], nextCursor: 'stale' };
  });
  await act(async () => item('Load more')!.click());
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  release();
  await flush();
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).toEqual(['Gamma']);
});
