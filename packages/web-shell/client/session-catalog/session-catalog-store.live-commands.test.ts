// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  SessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';

function query(workspaceCwd: string): SessionCatalogQuery {
  return { routeKind: 'legacy', workspaceCwd, options: { pageSize: 200 } };
}

describe('SessionCatalogStore running command samples', () => {
  it('replaces command samples without prompt changes, scoped to the workspace', async () => {
    const legacy = vi.fn();
    const client = {
      listWorkspaceSessionsPage: legacy,
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);
    const target = query('/work');
    legacy.mockResolvedValue({
      sessions: [{ sessionId: 'one', workspaceCwd: '/work' }],
    });
    await store.loadOnce(target);
    const live = {
      sessionId: 'one',
      clientCount: 1,
      hasActivePrompt: true,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
    const read = () =>
      store.getSnapshot(target).page?.sessions[0]?.runningCommands;
    for (const runtimeMs of [125, 250]) {
      const runningCommands = [{ kind: 'foreground' as const, runtimeMs }];
      store.applyLiveState('/work', [{ ...live, runningCommands }]);
      store.applyLiveState('/other', [live]);
      expect(read()).toEqual(runningCommands);
      expect(store.getLiveSession('/work', 'one')?.runningCommands).toEqual(
        runningCommands,
      );
    }
    store.applyLiveState('/work', [live]);
    expect(read()).toBeUndefined();
    expect(
      store.getLiveSession('/work', 'one')?.runningCommands,
    ).toBeUndefined();
    store.applyLiveState('/work', [
      { ...live, runningCommands: [{ kind: 'foreground', runtimeMs: 125 }] },
    ]);
    store.markWorkspaceLiveStateUnavailable('/work');
    expect(read()).toBeUndefined();
    expect(store.getSnapshot(target).page?.sessions[0]?.hasActivePrompt).toBe(
      true,
    );
    store.dispose();
  });
});
