// @vitest-environment jsdom

import type { PropsWithChildren } from 'react';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { makeSidebarSession as makeSession } from '../../test/sidebarHarness';
import { useHeaderParentSession } from './SessionTreeControls';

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
  const { result, unmount } = renderHook(
    () =>
      useHeaderParentSession({
        enabled: true,
        connection: {
          sessionId: child.sessionId,
          workspaceCwd: child.workspaceCwd,
        },
        currentSessionSummary: undefined,
        client,
        workspaces: [
          { id: '/ws-a', cwd: '/ws-a', primary: false, trusted: true },
        ],
        workspaceCatalogAdvertised: true,
        primaryWorkspaceCwd: '/ws-a',
        lockedWorkspaceCwd: undefined,
        onOpen,
      }),
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <I18nProvider language="en">{children}</I18nProvider>
      ),
    },
  );

  expect(result.current?.hasResolvedName).toBe(false);
  expect(result.current?.label).toBe('Parent session');
  act(() => result.current?.onOpen?.());
  await Promise.resolve();
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledWith(
    'parent-not-cached',
    '/child-cwd',
    undefined,
  );
  unmount();
});
