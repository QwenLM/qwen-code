/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  SessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';

it('isolates standalone deletion marks from workspace session ids', () => {
  const store = new SessionCatalogStore({} as DaemonClient);
  store.markStandaloneSessionsDeleted(['same']);
  expect(store.isSessionDeleted('same')).toBe(true);
  expect(store.isSessionDeleted('same', '/ws-a')).toBe(false);
  store.markSessionsDeleted(['same'], '/ws-a/');
  expect(store.isSessionDeleted('same', '/ws-a')).toBe(true);
  expect(store.isSessionDeleted('same', '/ws-b')).toBe(false);
});

it('scopes archived marks by workspace and standalone and clears them explicitly', () => {
  const store = new SessionCatalogStore({} as DaemonClient);
  store.markSessionsArchived(['chat'], '/ws-a');
  expect(store.isSessionArchived('chat', '/ws-a')).toBe(true);
  expect(store.isSessionArchived('chat', '/ws-b')).toBe(false);
  expect(store.isSessionArchived('chat')).toBe(false);
  store.markSessionsArchived(['standalone']);
  expect(store.isSessionArchived('standalone')).toBe(true);
  expect(store.isSessionArchived('standalone', '/ws-a')).toBe(false);
  store.unmarkSessionsArchived(['chat'], '/ws-a');
  store.unmarkSessionsArchived(['standalone']);
  expect(store.isSessionArchived('chat', '/ws-a')).toBe(false);
  expect(store.isSessionArchived('standalone')).toBe(false);
});

it('keeps archive and delete marks past the display-name cap', () => {
  const store = new SessionCatalogStore({} as DaemonClient);
  const ids = Array.from({ length: 501 }, (_, i) => `s${i}`);
  store.markSessionsArchived(ids, '/ws-a');
  store.markSessionsDeleted(ids, '/ws-a');
  expect(store.isSessionArchived('s0', '/ws-a')).toBe(true);
  expect(store.isSessionDeleted('s0', '/ws-a')).toBe(true);
});

it('clears cached page archive state when an archive mark is removed', async () => {
  const list = vi.fn().mockResolvedValue({
    sessions: [
      {
        sessionId: 'chat',
        workspaceCwd: '/ws-a',
        displayName: 'Chat',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        clientCount: 0,
        hasActivePrompt: false,
        isArchived: false,
        isPinned: false,
      },
    ],
  });
  const store = new SessionCatalogStore({
    listWorkspaceSessionsPage: list,
  } as unknown as DaemonClient);
  const query: SessionCatalogQuery = {
    routeKind: 'legacy',
    workspaceCwd: '/ws-a',
    options: { pageSize: 1000, archiveState: 'active' },
  };
  const unsubscribe = store.subscribe(query, vi.fn(), { autoLoad: true });
  for (let i = 0; i < 8; i++) await Promise.resolve();
  expect(store.peekSessionSummary('chat', '/ws-a')?.isArchived).toBe(false);
  store.markSessionsArchived(['chat'], '/ws-a');
  expect(store.peekSessionSummary('chat', '/ws-a')?.isArchived).toBe(true);
  store.unmarkSessionsArchived(['chat'], '/ws-a');
  expect(store.peekSessionSummary('chat', '/ws-a')?.isArchived).toBe(false);
  unsubscribe();
  store.dispose();
});

it('patches cached rows whose workspace path differs only by separator normalization', async () => {
  const list = vi.fn().mockResolvedValue({
    sessions: [
      {
        sessionId: 'chat',
        workspaceCwd: '/ws-a/',
        displayName: 'Chat',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        clientCount: 0,
        hasActivePrompt: false,
        isArchived: false,
        isPinned: false,
      },
    ],
  });
  const store = new SessionCatalogStore({
    listWorkspaceSessionsPage: list,
  } as unknown as DaemonClient);
  const query: SessionCatalogQuery = {
    routeKind: 'legacy',
    workspaceCwd: '/ws-a',
    options: { pageSize: 1000, archiveState: 'active' },
  };
  const unsubscribe = store.subscribe(query, vi.fn(), { autoLoad: true });
  for (let i = 0; i < 8; i++) await Promise.resolve();
  store.markSessionsArchived(['chat'], '/ws-a/');
  expect(store.isSessionArchived('chat', '/ws-a')).toBe(true);
  store.patchSession('/ws-a', 'chat', { displayName: 'Renamed' });
  expect(store.peekWorkspaceSessions('/ws-a', 'chat')[0]).toMatchObject({
    displayName: 'Renamed',
    isArchived: true,
  });
  store.unmarkSessionsArchived(['chat'], '/ws-a');
  expect(store.isSessionArchived('chat', '/ws-a/')).toBe(false);
  expect(store.peekWorkspaceSessions('/ws-a', 'chat')[0]?.isArchived).toBe(
    false,
  );
  unsubscribe();
  store.dispose();
});

it('only reconciles marks from active pages requested after the archive', async () => {
  const sessions = ['one', 'two'].map((sessionId) => ({
    sessionId,
    workspaceCwd: '/ws',
    isArchived: false,
  }));
  const list = vi.fn().mockResolvedValue({ sessions });
  const store = new SessionCatalogStore({
    listWorkspaceSessionsPage: list,
  } as unknown as DaemonClient);
  const query: SessionCatalogQuery = {
    routeKind: 'legacy',
    workspaceCwd: '/ws',
    options: { archiveState: 'active' },
  };
  const onPage = vi.fn();
  const unsubscribe = store.subscribe(query, onPage, { autoLoad: false });
  const pending = store.refresh(query);
  expect(list).toHaveBeenCalledTimes(1);
  store.markSessionsArchived(['one', 'two'], '/ws');
  await pending;
  expect(store.isSessionArchived('one', '/ws')).toBe(true);
  expect(store.peekSessionSummary('two', '/ws')?.isArchived).toBe(true);
  await store.refresh(query);
  expect(store.isSessionArchived('one', '/ws')).toBe(false);
  expect(store.peekSessionSummary('two', '/ws')?.isArchived).toBe(false);
  onPage.mockClear();
  store.markSessionsArchived(['one', 'two'], '/ws');
  expect(onPage).toHaveBeenCalledTimes(1);
  unsubscribe();
  store.dispose();
});

it('keeps the original archive revision when the same mark is repeated', () => {
  const store = new SessionCatalogStore({} as DaemonClient);
  store.markSessionsArchived(['same'], '/ws-a');
  const revision = store.getSessionArchivedRevision('same', '/ws-a');
  expect(revision).toBeGreaterThan(0);
  store.markSessionsArchived(['same'], '/ws-a');
  expect(store.getSessionArchivedRevision('same', '/ws-a')).toBe(revision);
  store.markSessionsArchived(['other'], '/ws-a');
  expect(store.getSessionArchivedRevision('other', '/ws-a')).toBeGreaterThan(
    revision,
  );
});
