/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionLiveState,
  DaemonSessionRetryStatus,
} from '@qwen-code/sdk/daemon';
import {
  SessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';

function makeQuery(workspaceCwd: string): SessionCatalogQuery {
  return {
    routeKind: 'legacy',
    workspaceCwd,
    options: { pageSize: 1000, archiveState: 'active' },
  };
}

describe('SessionCatalogStore live-state retryStatus propagation', () => {
  let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
  let store: SessionCatalogStore;

  beforeEach(() => {
    listWorkspaceSessionsPage = vi.fn();
    const client = {
      listWorkspaceSessionsPage,
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: vi.fn(),
      })),
    } as unknown as DaemonClient;
    store = new SessionCatalogStore(client);
  });

  afterEach(() => {
    store.dispose();
  });

  it('propagates, updates, and clears retryStatus via applyLiveState', async () => {
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'sess-1',
          workspaceCwd: '/work',
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
          clientCount: 0,
          hasActivePrompt: true,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        },
      ],
    });
    const target = makeQuery('/work');
    await store.loadOnce(target, { fresh: true });

    const retry1: DaemonSessionRetryStatus = {
      attempt: 1,
      maxRetries: 2,
      delayMs: 15_000,
      retryAt: 1_797_440_015_000,
      statusCode: 503,
      phase: 'rate_limit',
      errorMessage: '503 auth_unavailable',
    };
    const baseLive: DaemonSessionLiveState = {
      sessionId: 'sess-1',
      clientCount: 1,
      hasActivePrompt: true,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
      retryStatus: retry1,
    };

    store.applyLiveState('/work', [baseLive]);
    expect(store.getSnapshot(target).page?.sessions[0]?.retryStatus).toEqual(
      retry1,
    );

    const retry2: DaemonSessionRetryStatus = { ...retry1, attempt: 2 };
    store.applyLiveState('/work', [{ ...baseLive, retryStatus: retry2 }]);
    expect(store.getSnapshot(target).page?.sessions[0]?.retryStatus).toEqual(
      retry2,
    );

    store.applyLiveState('/work', [{ ...baseLive, retryStatus: undefined }]);
    expect(
      store.getSnapshot(target).page?.sessions[0]?.retryStatus,
    ).toBeUndefined();
  });
});
