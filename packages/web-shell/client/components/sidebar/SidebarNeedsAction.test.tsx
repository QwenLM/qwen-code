// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { makeSidebarSession } from '../../test/sidebarHarness';
import { useSidebarActionQueue } from './use-sidebar-action-queue';

afterEach(cleanup);
const cwd = '/tmp/project';
const workspaces = [
  { id: 'a', cwd, primary: true, trusted: true },
  { id: 'b', cwd: '/b', primary: false, trusted: true },
  { id: 'c', cwd: '/untrusted', primary: false, trusted: false },
];
const live = {
  sessionId: 'cont',
  clientCount: 1,
  hasActivePrompt: false,
  isWaitingForPermission: false,
  isWaitingForUserQuestion: false,
};
const retryStatus = { attempt: 1, maxRetries: 3, delayMs: 100, retryAt: 123 };
function mount(
  sessions: DaemonSessionSummary[],
  cached: DaemonSessionSummary[] = [],
  liveStateCwds = [cwd, '/b'],
) {
  const client = { workspaceByCwd: vi.fn() } as unknown as DaemonClient;
  const store = getSessionCatalogStore(client);
  vi.spyOn(store, 'peekWorkspaceSessions').mockImplementation((cwd) =>
    cached.filter((s) => s.workspaceCwd === cwd),
  );
  const refresh = vi.spyOn(store, 'requestWorkspaceLiveStateRefresh');
  const onSelect = vi.fn();
  const { result, rerender } = renderHook(
    (nextSessions: DaemonSessionSummary[]) =>
      useSidebarActionQueue({
        client,
        visible: true,
        attentionReady: true,
        liveStateCwds,
        workspaces,
        sessions: nextSessions,
        daemonScope: 'test',
        includeStandalone: false,
        autofix: null,
        currentIdentity: null,
        onSelect,
      })!,
    {
      initialProps: sessions,
      wrapper: ({ children }) => (
        <I18nProvider language="en">{children}</I18nProvider>
      ),
    },
  );
  const reasons = () => result.current.rows.flatMap((row) => row.manualReasons);
  return { store, client, onSelect, rerender, result, reasons, refresh };
}

it('deduplicates loaded rows within each owner and routes to the chosen session', () => {
  const a = makeSidebarSession('same', {
    isWaitingForUserQuestion: true,
    hasActivePrompt: true,
  });
  const b = makeSidebarSession('same', {
    workspaceCwd: '/b',
    isWaitingForPermission: true,
  });
  const { result, onSelect } = mount(
    [a],
    [makeSidebarSession('resume', { needsContinuation: true }), a, b],
  );
  expect(result.current.view.enabled).toBe(false);
  expect(result.current.coverage).toBe('partial');
  expect(result.current.rows).toMatchObject([
    { sessionId: 'resume', manualReasons: ['continuation'] },
    { workspaceCwd: cwd, sessionId: 'same', manualReasons: ['question'] },
    { workspaceCwd: '/b', sessionId: 'same', manualReasons: ['permission'] },
  ]);
  result.current.onSelect(result.current.rows[2]!);
  expect(onSelect.mock.calls).toEqual([[b, false]]);
});

it('counts standalone separately without exposing its private cwd, and honors the lock and readiness gate', () => {
  const client = {
    listStandaloneSessionsPage: vi.fn(),
  } as unknown as DaemonClient;
  const session = makeSidebarSession('same', { needsContinuation: true });
  const standalone = {
    ...session,
    sourceType: 'standalone',
    workspaceCwd: '/private',
  };
  const { result, rerender } = renderHook(
    ({ lockedWorkspaceCwd, attentionReady }) =>
      useSidebarActionQueue({
        client,
        visible: true,
        attentionReady,
        liveStateCwds: [cwd],
        workspaces,
        sessions: [session],
        standaloneSessions: [standalone],
        daemonScope: 'test',
        lockedWorkspaceCwd,
        includeStandalone: true,
        autofix: null,
        currentIdentity: null,
        onSelect: vi.fn(),
      })!,
    {
      initialProps: {
        lockedWorkspaceCwd: undefined as string | undefined,
        attentionReady: true,
      },
      wrapper: ({ children }) => (
        <I18nProvider language="en">{children}</I18nProvider>
      ),
    },
  );
  expect(result.current.rows.map((row) => row.workspaceCwd)).toEqual([cwd, '']);
  rerender({ lockedWorkspaceCwd: cwd, attentionReady: true });
  expect(result.current.rows.map((row) => row.workspaceCwd)).toEqual([cwd]);
  rerender({ lockedWorkspaceCwd: undefined, attentionReady: false });
  expect(result.current.rows).toEqual([]);
  expect(client.listStandaloneSessionsPage).not.toHaveBeenCalled();
});

it('hides inactive, retrying and inaccessible rows', () => {
  const wait = { isWaitingForPermission: true };
  const { result } = mount([
    makeSidebarSession('ordinary'),
    makeSidebarSession('busy', {
      needsContinuation: true,
      hasActivePrompt: true,
    }),
    makeSidebarSession('queued', {
      needsContinuation: true,
      pendingPromptCount: 1,
    }),
    makeSidebarSession('retry', {
      ...wait,
      needsContinuation: true,
      retryStatus,
    }),
    makeSidebarSession('unknown', { ...wait, workspaceCwd: '/untrusted' }),
    makeSidebarSession('archived', { ...wait, isArchived: true }),
    makeSidebarSession('channel', { ...wait, sourceType: 'channel' }),
    makeSidebarSession('', wait),
  ]);
  expect(result.current.rows).toEqual([]);
});

it('keeps both distinct live waits once, ahead of a continuation', () => {
  const { reasons } = mount([
    makeSidebarSession('both', {
      isWaitingForPermission: true,
      isWaitingForUserQuestion: true,
      needsContinuation: true,
    }),
  ]);
  expect(reasons()).toEqual(['permission', 'question']);
});

it('prefers fresh session props over stale cached waits', () => {
  const cached = makeSidebarSession('same', {
    isWaitingForPermission: true,
    hasActivePrompt: true,
  });
  const fresh = makeSidebarSession('same', { needsContinuation: true });
  const { reasons } = mount([fresh], [cached]);
  expect(reasons()).toEqual(['continuation']);
});

it('rejects delayed, cached and returning snapshots until the archive mark is removed', () => {
  const session = makeSidebarSession('cont', { needsContinuation: true });
  const cached = makeSidebarSession('cached', { isWaitingForPermission: true });
  const { store, rerender, reasons } = mount([], [cached]);
  expect(reasons()).toEqual(['permission']);
  act(() => store.markSessionsArchived(['cont', 'cached'], cwd));
  rerender([session]);
  expect(reasons()).toEqual([]);
  act(() => store.unmarkSessionsArchived(['cont'], cwd));
  expect(reasons()).toEqual(['continuation']);
  act(() => store.markSessionsArchived(['cont'], cwd));
  expect(reasons()).toEqual([]);
  rerender([]);
  rerender([session]);
  expect(reasons()).toEqual([]);
});

it('drops filtered cached waits, but retains fresh waits and persisted continuations', () => {
  const fresh = makeSidebarSession('fresh', { isWaitingForUserQuestion: true });
  const cached = makeSidebarSession('cached', { isWaitingForPermission: true });
  const cont = makeSidebarSession('cont', { needsContinuation: true });
  const { reasons } = mount([fresh], [cached, cont], ['/b']);
  expect(reasons()).toEqual(['continuation', 'question']);
});

it('hides continuation while work is ongoing or superseded by newer activity', () => {
  const { store, reasons } = mount([
    makeSidebarSession('cont', { needsContinuation: true }),
  ]);
  expect(reasons()).toEqual(['continuation']);
  for (const state of [
    { hasActivePrompt: true },
    { hasRunningBackgroundTasks: true },
    { activeWorkState: 'active' as const },
    { updatedAt: '2026-01-02T00:00:00.000Z' },
  ]) {
    act(() => {
      store.applyLiveState(cwd, [{ ...live, ...state }]);
    });
    expect(reasons()).toEqual([]);
  }
  act(() => {
    store.applyLiveState(cwd, [
      { ...live, updatedAt: '2025-12-31T00:00:00.000Z' },
    ]);
  });
  expect(reasons()).toEqual(['continuation']);
});

it('keeps persisted continuation when unavailable live state leaves obsolete waits, work and retries', () => {
  const { store, reasons } = mount([
    makeSidebarSession('cont', {
      needsContinuation: true,
      isWaitingForPermission: true,
      hasActivePrompt: true,
      retryStatus,
    }),
  ]);
  let release: () => void;
  act(() => {
    release = store.retainWorkspaceLiveState(cwd);
  });
  expect(reasons()).toEqual(['continuation']);
  act(() => {
    store.applyLiveState(cwd, []);
  });
  expect(reasons()).toEqual(['continuation']);
  act(() => {
    store.applyLiveState(cwd, [
      {
        ...live,
        hasActivePrompt: true,
        isWaitingForPermission: true,
        retryStatus,
        updatedAt: '2099-01-01T00:00:00.000Z',
      },
    ]);
  });
  expect(reasons()).toEqual([]);
  act(() => store.recordLiveStateError(cwd, new Error('offline')));
  expect(reasons()).toEqual(['continuation']);
  act(() => store.clearLiveStateError(cwd));
  expect(reasons()).toEqual([]);
  act(() => release());
});

it('removes resolved, unavailable and deleted waits without refetching', () => {
  const { store, client, refresh, reasons } = mount([
    makeSidebarSession('cont', { isWaitingForPermission: true }),
  ]);
  expect(reasons()).toEqual(['permission']);
  let release: () => void;
  act(() => {
    release = store.retainWorkspaceLiveState(cwd);
  });
  act(() => {
    store.applyLiveState(cwd, [{ ...live, isWaitingForPermission: true }]);
  });
  expect(reasons()).toEqual(['permission']);
  act(() => {
    store.applyLiveState(cwd, []);
  });
  expect(reasons()).toEqual([]);
  act(() => store.markWorkspaceLiveStateUnavailable(cwd));
  expect(reasons()).toEqual([]);
  act(() => {
    store.applyLiveState(cwd, [{ ...live, isWaitingForUserQuestion: true }]);
  });
  expect(reasons()).toEqual(['question']);
  act(() => store.recordLiveStateError(cwd, new Error('offline')));
  expect(reasons()).toEqual([]);
  act(() => store.clearLiveStateError(cwd));
  expect(reasons()).toEqual(['question']);
  act(() => store.markSessionsDeleted(['cont'], cwd));
  expect(reasons()).toEqual([]);
  expect(refresh).not.toHaveBeenCalled();
  expect(client.workspaceByCwd).not.toHaveBeenCalled();
  act(() => release());
});
