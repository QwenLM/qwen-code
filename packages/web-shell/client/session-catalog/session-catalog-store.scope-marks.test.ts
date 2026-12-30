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
  store.markSessionsDeleted(['same'], '/ws-a');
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
