import { describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  SessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';

function query(workspaceCwd: string): SessionCatalogQuery {
  return { routeKind: 'legacy', workspaceCwd, options: { pageSize: 200 } };
}

describe('SessionCatalogStore.peekSessionSummary', () => {
  it('peeks a cached session summary from the preferred workspace and falls back across workspaces', async () => {
    const parentInA: DaemonSessionSummary = {
      sessionId: 'parent-a',
      workspaceCwd: '/ws-a',
      displayName: 'Parent A',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    const childInB: DaemonSessionSummary = {
      sessionId: 'child-b',
      workspaceCwd: '/ws-b',
      parentSessionId: 'parent-a',
      displayName: 'Child B',
      updatedAt: '2026-01-03T00:00:00.000Z',
    };
    const client = {
      listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
        sessions: cwd === '/ws-a' ? [parentInA] : [childInB],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);

    await store.loadOnce(query('/ws-a'), { fresh: true });
    await store.loadOnce(query('/ws-b'), { fresh: true });

    expect(store.peekSessionSummary('parent-a', '/ws-a')?.displayName).toBe(
      'Parent A',
    );
    const cross = store.peekSessionSummary('parent-a', '/ws-b');
    expect(cross?.displayName).toBe('Parent A');
    expect(cross?.workspaceCwd).toBe('/ws-a');
    expect(store.peekSessionSummary('missing', '/ws-b')).toBeUndefined();
  });

  it('prefers the requested workspace over a fresher cache entry in another workspace', async () => {
    const inPreferred: DaemonSessionSummary = {
      sessionId: 'shared-id',
      workspaceCwd: '/ws-a',
      displayName: 'Preferred Workspace Session',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const inOther: DaemonSessionSummary = {
      sessionId: 'shared-id',
      workspaceCwd: '/ws-b',
      displayName: 'Other Workspace Session',
      updatedAt: '2026-01-05T00:00:00.000Z',
    };
    const client = {
      listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
        sessions: cwd === '/ws-a' ? [inPreferred] : [inOther],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);

    await store.loadOnce(query('/ws-a'), { fresh: true });
    await store.loadOnce(query('/ws-b'), { fresh: true });

    const peeked = store.peekSessionSummary('shared-id', '/ws-a');
    expect(peeked?.displayName).toBe('Preferred Workspace Session');
    expect(peeked?.workspaceCwd).toBe('/ws-a');
  });

  it('back-fills workspaceCwd from the catalog entry when the cached row omits it', async () => {
    const cwdLess: DaemonSessionSummary = {
      sessionId: 'parent-cwdless',
      displayName: 'Cwd-less Parent',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    const client = {
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: [cwdLess],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);

    await store.loadOnce(query('/ws-a'), { fresh: true });

    const peeked = store.peekSessionSummary('parent-cwdless', '/ws-b');
    expect(peeked?.displayName).toBe('Cwd-less Parent');
    expect(peeked?.workspaceCwd).toBe('/ws-a');
  });
});
