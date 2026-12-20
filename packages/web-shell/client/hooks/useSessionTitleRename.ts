import { useCallback } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type {
  DaemonSessionActions,
  DaemonSessionOwnerGuard,
} from '../daemon/session/types';
import type { useSessionCatalogController } from '../session-catalog/session-catalog-hooks';

interface RenameOptions {
  sessionId?: string | null;
  standalone: boolean;
  cwd?: string | null;
  actions: Pick<DaemonSessionActions, 'renameSession'>;
  client: Pick<DaemonClient, 'renameStandaloneSession'>;
  catalog: ReturnType<typeof useSessionCatalogController>;
  guard: DaemonSessionOwnerGuard;
  onConfirmed?: (cwd: string | undefined, id: string, name: string) => void;
  reportError: (error: unknown, message: string) => void;
}

export function useSessionTitleRename({
  sessionId,
  standalone,
  cwd,
  actions,
  client,
  catalog,
  guard,
  onConfirmed,
  reportError,
}: RenameOptions) {
  const rename = useCallback(
    async (displayName: string) => {
      if (!sessionId) return;
      const owner = guard.capture();
      const workspace = standalone ? undefined : (cwd ?? undefined);
      try {
        const result = standalone
          ? await client.renameStandaloneSession(sessionId, displayName)
          : await actions.renameSession(displayName);
        const stored = result?.displayName || displayName;
        if (onConfirmed) onConfirmed(workspace, sessionId, stored);
        else if (workspace) catalog.renamed(workspace, sessionId, stored);
      } catch (error) {
        if (workspace) catalog.invalidateWorkspace(workspace);
        if (owner.isCurrent()) reportError(error, 'Failed to rename session');
      }
    },
    [
      sessionId,
      standalone,
      cwd,
      actions,
      client,
      catalog,
      guard,
      onConfirmed,
      reportError,
    ],
  );
  return sessionId ? { sessionId, rename } : undefined;
}
