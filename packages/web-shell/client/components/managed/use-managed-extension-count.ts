/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import type { ManagedAgentProvider } from './managed-agent-provider';

export function useManagedExtensionCount(
  provider: ManagedAgentProvider | undefined,
  clientId: string,
  workspaceId: string,
  sessionId?: string,
) {
  const scope = useMemo(
    () => ({ provider, clientId, workspaceId, sessionId }),
    [provider, clientId, workspaceId, sessionId],
  );
  const [result, setResult] = useState<{
    scope: typeof scope;
    overview: { fetchedAt: number; extensions: { total: number } };
  }>();
  useEffect(() => {
    const extensions = scope.provider?.extensions;
    if (!extensions) return;
    const abort = new AbortController();
    const { signal } = abort;
    const load = async () => {
      const catalog = await extensions.list(scope.workspaceId, {
        clientId: scope.clientId,
        signal,
      });
      if (
        !signal.aborted &&
        catalog.supported === true &&
        Array.isArray(catalog.extensions)
      ) {
        setResult({
          scope,
          overview: {
            fetchedAt: Date.now(),
            extensions: { total: catalog.extensions.length },
          },
        });
      }
    };
    void load().catch(() => undefined);
    return () => abort.abort();
  }, [scope]);
  return result?.scope === scope ? result.overview : undefined;
}
