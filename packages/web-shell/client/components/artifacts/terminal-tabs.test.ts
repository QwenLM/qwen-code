/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ArtifactPanelTab } from './ArtifactPanel';
import {
  confirmTerminalClose,
  nextTerminalTitle,
  recentTerminal,
  renameTerminalTitle,
  restoreTerminalTab,
  useTerminalTabs,
} from './terminal-tabs';

const one = {
  kind: 'terminal' as const,
  id: '1',
  title: 'Terminal',
  workspaceCwd: '/one',
};
const three = { ...one, id: '3', title: 'Terminal (3)' };
const other = { ...one, id: '4', workspaceCwd: '/other', selectedAt: 10 };

afterEach(() => {
  vi.restoreAllMocks();
});

it('uses selection order within the workspace, falling back to tab order for old snapshots', () => {
  const tabs = [{ ...one, selectedAt: 5 }, { ...three, selectedAt: 3 }, other];
  expect(recentTerminal(tabs, '4', '/one')?.id).toBe('1');
  expect(recentTerminal(tabs, '3', '/one')?.id).toBe('3');
  expect(recentTerminal([one, three], null, '/one')).toBe(three);
  expect(recentTerminal(tabs, '4', '/missing')).toBeUndefined();
});

it('skips unavailable terminals even when active or selected most recently', () => {
  const ended = { ...one, selectedAt: 20, unavailable: true };
  expect(recentTerminal([ended, other], '1', '/one')).toBeUndefined();
  expect(recentTerminal([three, ended], null, '/one')).toBe(three);
});

it('keeps terminal reuse within the requested session', () => {
  const first = {
    ...one,
    id: 'a',
    sessionId: 'A',
    selectedAt: 20,
  };
  const second = {
    ...one,
    id: 'b',
    sessionId: 'B',
    selectedAt: 10,
  };
  expect(recentTerminal([first, second], null, '/one', 'B')?.id).toBe('b');
  expect(recentTerminal([first, second], null, '/one', 'A')?.id).toBe('a');
  expect(recentTerminal([one], null, '/one', 'B')).toBeUndefined();
});

it('restores unavailable state from the in-memory session tabs', () => {
  const ended = { ...one, unavailable: true };
  expect(restoreTerminalTab(one, [ended])).toMatchObject({
    ...one,
    initialized: false,
    unavailable: true,
  });
  expect(restoreTerminalTab(one, [other])).toMatchObject({
    ...one,
    initialized: false,
    unavailable: undefined,
  });
});

it('fills gaps without duplicating numbered or renamed terminals', () => {
  expect(nextTerminalTitle([one, three], 'Terminal')).toBe('Terminal (2)');
  expect(
    nextTerminalTitle([{ ...one, title: 'Build' }, three], 'Terminal'),
  ).toBe('Terminal');
});

it('asks once for just the targeted terminals before closing a mixed set', () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const tabs = [
    one,
    three,
    other,
    {
      id: 'files',
      kind: 'files' as const,
      title: 'Files',
      workspaceCwd: '/one',
    },
  ];
  expect(confirmTerminalClose(tabs, new Set(['files']), 'Stop?')).toBe(true);
  expect(
    confirmTerminalClose(tabs, new Set(['files', '1', '3']), 'Stop?'),
  ).toBe(false);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledWith('Stop?\n\nTerminal\nTerminal (3)');
});

it('skips confirmation for exited terminals but confirms restored ones', () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const ended = { ...one, id: 'ended', unavailable: true };
  const restoring = { ...three, id: 'restoring', initialized: false };
  expect(confirmTerminalClose([ended], new Set(['ended']), 'Stop?')).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(
    confirmTerminalClose([restoring], new Set(['restoring']), 'Stop?'),
  ).toBe(false);
  expect(confirm).toHaveBeenCalledWith('Stop?\n\nTerminal (3)');
});

it('refuses renaming a terminal to a sibling terminal title', () => {
  const tabs = [one, three];
  const refused = renameTerminalTitle(tabs, '1', 'Terminal (3)');
  expect(refused.refused).toBe(true);
  expect(refused.tabs.find((tab) => tab.id === '3')).toMatchObject({
    title: 'Terminal (3)',
  });
  expect(refused.tabs.find((tab) => tab.id === '1')).toMatchObject({
    title: 'Terminal',
  });
  expect(renameTerminalTitle(tabs, '1', 'Build')).toMatchObject({
    refused: false,
    tabs: [{ title: 'Build' }, { title: 'Terminal (3)' }],
  });
});

it('returns the id of the terminal tab it appends', () => {
  let api: ReturnType<typeof useTerminalTabs> | undefined;
  const setTabs = vi.fn();
  const setActiveId = vi.fn();
  const setOpen = vi.fn();
  const selectTab = vi.fn();
  function Harness() {
    api = useTerminalTabs({
      t: (key) => (key === 'terminal.title' ? 'Terminal' : key),
      tabsRef: { current: [] },
      activeIdRef: { current: null },
      panelOpen: true,
      panelStateKey: '/one\0session-1',
      restoredKeyRef: { current: '/one\0session-1' },
      workspaceCwd: '/one',
      sessionId: 'session-1',
      setTabs,
      setActiveId,
      selectTab,
      setOpen,
    });
    return null;
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(createElement(Harness)));
  let id: string | undefined;
  act(() => {
    id = api!.createTerminalTab();
  });
  expect(id).toMatch(/^terminal:/);
  expect(setTabs).toHaveBeenCalledOnce();
  const updater = setTabs.mock.calls[0]![0] as (
    tabs: ArtifactPanelTab[],
  ) => ArtifactPanelTab[];
  const next = updater([one]);
  expect(next).toHaveLength(2);
  expect(next[1]).toMatchObject({
    id,
    kind: 'terminal',
    title: 'Terminal (2)',
    workspaceCwd: '/one',
    sessionId: 'session-1',
    initialized: true,
  });
  expect(setActiveId).toHaveBeenCalledWith(id);
  expect(setOpen).toHaveBeenCalledWith(true);
  act(() => root.unmount());
  host.remove();
});

it('only allows the pending-jump escape hatch when not restoring', () => {
  let api: ReturnType<typeof useTerminalTabs> | undefined;
  const setTabs = vi.fn();
  const restoredKeyRef = { current: '/one\0other' };
  function Harness({
    restoring,
    pending,
  }: {
    restoring: boolean;
    pending?: () => boolean;
  }) {
    api = useTerminalTabs({
      t: (key) => (key === 'terminal.title' ? 'Terminal' : key),
      tabsRef: { current: [] },
      activeIdRef: { current: null },
      panelOpen: true,
      panelStateKey: '/one\0session-1',
      restoredKeyRef,
      restoring,
      terminalJumpPending: pending,
      workspaceCwd: '/one',
      sessionId: 'session-1',
      setTabs,
      setActiveId: vi.fn(),
      selectTab: vi.fn(),
      setOpen: vi.fn(),
    });
    return null;
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      createElement(Harness, { restoring: true, pending: () => true }),
    ),
  );
  expect(api!.createTerminalTab()).toBeUndefined();
  expect(setTabs).not.toHaveBeenCalled();
  act(() => root.render(createElement(Harness, { restoring: false })));
  expect(api!.createTerminalTab()).toBeUndefined();
  expect(setTabs).not.toHaveBeenCalled();
  act(() =>
    root.render(
      createElement(Harness, { restoring: false, pending: () => true }),
    ),
  );
  expect(api!.createTerminalTab()).toMatch(/^terminal:/);
  expect(setTabs).toHaveBeenCalledOnce();
  act(() => root.unmount());
  host.remove();
});
