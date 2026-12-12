// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  SessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';

function query(
  workspaceCwd: string,
  routeKind: SessionCatalogQuery['routeKind'] = 'legacy',
): SessionCatalogQuery {
  return {
    routeKind,
    workspaceCwd,
    options: { pageSize: 1000, archiveState: 'active' },
  };
}

describe('SessionCatalogStore (createdAt sort)', () => {
  let legacy: ReturnType<typeof vi.fn>;
  let store: SessionCatalogStore;

  beforeEach(() => {
    vi.useFakeTimers();
    legacy = vi.fn();
    const client = {
      listWorkspaceSessionsPage: legacy,
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: vi.fn(),
      })),
    } as unknown as DaemonClient;
    store = new SessionCatalogStore(client);
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
  });

  it('updates live indicators without moving creation-ordered rows', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'newer',
          workspaceCwd: '/work',
          createdAt: '2026-08-17T00:00:02Z',
        },
        {
          sessionId: 'older',
          workspaceCwd: '/work',
          createdAt: '2026-08-17T00:00:01Z',
        },
      ],
    });
    const target = query('/work');
    target.options.sortBy = 'createdAt';
    await store.loadOnce(target, { fresh: true });
    expect(store.getSnapshot(query('/work')).page).toBeUndefined();
    store.applyLiveState('/work', [
      {
        sessionId: 'older',
        clientCount: 2,
        hasActivePrompt: true,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-08-17T00:00:05Z',
        recencyAt: '2026-08-17T00:00:04Z',
      },
    ]);
    expect(store.getSnapshot(target).page!.sessions).toMatchObject([
      { sessionId: 'newer' },
      {
        sessionId: 'older',
        clientCount: 2,
        hasActivePrompt: true,
        createdAt: '2026-08-17T00:00:01Z',
      },
    ]);
  });
});
