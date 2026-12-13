import { expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { getTranslator } from '../../i18n';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { makeSidebarSession as makeSession } from '../../test/sidebarHarness';
import { resolveHeaderParentSession } from './SessionTreeControls';

it('keeps connection cwd for an uncached parent when the current summary is unavailable', async () => {
  const child = makeSession('child-a', {
    workspaceCwd: '/child-cwd',
    parentSessionId: 'parent-not-cached',
  });
  const client = {
    listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [child] })),
  } as unknown as DaemonClient;
  await getSessionCatalogStore(client).loadOnce(
    {
      routeKind: 'legacy',
      workspaceCwd: child.workspaceCwd,
      options: { pageSize: 200 },
    },
    { fresh: true },
  );
  const onOpen = vi.fn();
  const result = resolveHeaderParentSession({
    enabled: true,
    sessionId: child.sessionId,
    sessionContextKind: undefined,
    currentSessionSummary: undefined,
    client,
    workspaces: [{ id: '/ws-a', cwd: '/ws-a', primary: false, trusted: true }],
    workspaceCatalogAdvertised: true,
    primaryWorkspaceCwd: '/ws-a',
    lockedWorkspaceCwd: undefined,
    workspaceCwd: child.workspaceCwd,
    onOpen,
    t: getTranslator('en'),
  });

  expect(result?.hasResolvedName).toBe(false);
  expect(result?.label).toBe('Parent session');
  result?.onOpen?.();
  await Promise.resolve();
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledWith(
    'parent-not-cached',
    '/child-cwd',
    undefined,
  );
});
