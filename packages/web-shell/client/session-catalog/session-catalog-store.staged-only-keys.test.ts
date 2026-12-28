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
  getSessionCatalogQueryKey,
  type SessionCatalogQuery,
} from './session-catalog-store';

const query = (
  pageSize: number,
  workspaceCwd = '/work',
): SessionCatalogQuery => ({
  routeKind: 'legacy',
  workspaceCwd,
  options: { pageSize, archiveState: 'active' },
});

describe('SessionCatalogStore (staged refresh scoped to keys)', () => {
  let list: ReturnType<typeof vi.fn>;
  let store: SessionCatalogStore;

  beforeEach(() => {
    list = vi.fn().mockResolvedValue({ sessions: [] });
    const client = {
      listWorkspaceSessionsPage: list,
      workspaceByCwd: vi.fn(() => ({ listWorkspaceSessionsPage: vi.fn() })),
    } as unknown as DaemonClient;
    store = new SessionCatalogStore(client);
  });

  afterEach(() => {
    store.dispose();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
  });

  it('stages only the keys the caller named, not a sibling subscription', async () => {
    const mine = query(100);
    const sibling = query(1000);
    const unsubscribeMine = store.subscribe(mine, () => undefined, {
      autoLoad: true,
    });
    const unsubscribeSibling = store.subscribe(sibling, () => undefined, {
      autoLoad: true,
    });
    store.retainWorkspaceLiveState('/work');
    list.mockClear();

    const staged = await store.stageWorkspaceRefresh('/work', {
      onlyKeys: [getSessionCatalogQueryKey(mine)],
    });
    store.commitWorkspaceRefresh(staged);

    expect(staged.pages.map((page) => page.key)).toEqual([
      getSessionCatalogQueryKey(mine),
    ]);

    unsubscribeMine();
    unsubscribeSibling();
  });
});
