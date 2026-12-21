/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import { MANAGED_RUNTIME_PROVIDER_ROUTE } from './managed-runtime-route-definitions.js';
import type { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import type {
  ManagedRuntimeProviderContext,
  ManagedRuntimeProviderWorker,
} from './managed-runtime-provider-worker.js';

type ProviderWorkerModule =
  typeof import('./managed-runtime-provider-worker.js');

const PROVIDER_SESSION_ID = /^[A-Za-z0-9._-]{1,512}$/;

function providerAcquireSessionId(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return undefined;
  const operation = (body as Record<string, unknown>)['operation'];
  if (
    !operation ||
    typeof operation !== 'object' ||
    Array.isArray(operation) ||
    (operation as Record<string, unknown>)['kind'] !== 'acquire'
  )
    return undefined;
  const session = (body as Record<string, unknown>)['session'];
  if (!session || typeof session !== 'object' || Array.isArray(session))
    return undefined;
  const runtimeSessionId = (session as Record<string, unknown>)[
    'runtimeSessionId'
  ];
  return typeof runtimeSessionId === 'string' &&
    PROVIDER_SESSION_ID.test(runtimeSessionId) &&
    runtimeSessionId !== '.' &&
    !runtimeSessionId.includes('..')
    ? runtimeSessionId
    : undefined;
}

export type ManagedRuntimeProviderContextResolver = (
  sessionId: string,
) => Promise<ManagedRuntimeProviderContext | undefined>;

/**
 * Registers the Managed Runtime provider route without statically importing
 * `managed-runtime-provider-worker.ts` (which pulls full `Config` / `deriveConfig`
 * and `ManagedToolRuntime`). The implementation is loaded once on the first
 * provider request.
 */
export function registerLazyManagedRuntimeProviderRoute(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  executor: ManagedToolExecutor,
  contextFor: ManagedRuntimeProviderContextResolver,
  sshForegroundOnly = false,
): void {
  let loadedModule: ProviderWorkerModule | undefined;
  let loadedProvider: ManagedRuntimeProviderWorker | undefined;
  let loading:
    | Promise<{
        mod: ProviderWorkerModule;
        provider: ManagedRuntimeProviderWorker;
      }>
    | undefined;
  let pendingLoads = 0;
  const pendingSessionLoads = new Map<string, number>();
  let closed = false;

  const trackPendingStart = (runtimeSessionId?: string) => {
    pendingLoads++;
    if (runtimeSessionId) {
      pendingSessionLoads.set(
        runtimeSessionId,
        (pendingSessionLoads.get(runtimeSessionId) ?? 0) + 1,
      );
    }
  };

  const trackPendingEnd = (runtimeSessionId?: string) => {
    pendingLoads--;
    if (runtimeSessionId) {
      const next = (pendingSessionLoads.get(runtimeSessionId) ?? 1) - 1;
      if (next <= 0) pendingSessionLoads.delete(runtimeSessionId);
      else pendingSessionLoads.set(runtimeSessionId, next);
    }
  };

  const ensureLoaded = async (): Promise<{
    mod: ProviderWorkerModule;
    provider: ManagedRuntimeProviderWorker;
  }> => {
    if (loadedModule && loadedProvider) {
      return { mod: loadedModule, provider: loadedProvider };
    }
    if (!loading) {
      loading = import('./managed-runtime-provider-worker.js')
        .then(async (mod) => {
          const provider = new mod.ManagedRuntimeProviderWorker(
            executor,
            contextFor,
          );
          if (closed) {
            await provider.close();
          }
          loadedModule = mod;
          loadedProvider = provider;
          return { mod, provider };
        })
        .catch((error) => {
          loading = undefined;
          throw error;
        });
    }
    return loading;
  };

  executor.attachProvider({
    hasActiveSession: (sessionId: string) =>
      (pendingSessionLoads.get(sessionId) ?? 0) > 0 ||
      (loadedProvider ? loadedProvider.hasActiveSession(sessionId) : false),
    getDrainInspection: () => {
      if (loadedProvider) {
        const inner = loadedProvider.getDrainInspection();
        return {
          pendingInvocations: inner.pendingInvocations + pendingLoads,
          hasActivity: inner.hasActivity || pendingLoads > 0,
        };
      }
      return {
        pendingInvocations: pendingLoads,
        hasActivity: pendingLoads > 0,
      };
    },
    close: async () => {
      closed = true;
      if (loadedProvider) {
        await loadedProvider.close();
      } else if (loading) {
        const result = await loading.catch(() => undefined);
        await result?.provider.close();
      }
    },
  });

  app.post(
    MANAGED_RUNTIME_PROVIDER_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(
      MANAGED_RUNTIME_PROVIDER_ROUTE.requestBodyLimitBytes,
    ),
    async (req: Request, res: Response) => {
      // Only acquire claims a Session synchronously in the eager provider;
      // other operations must not make their own load window look active.
      const runtimeSessionId = providerAcquireSessionId(req.body);
      trackPendingStart(runtimeSessionId);
      let handlePromise: Promise<void> | undefined;
      try {
        const resolved = await ensureLoaded();
        // Enter handleManagedRuntimeProviderRequest synchronously while
        // `pendingLoads` is still held so drain inspection cannot observe a
        // zero-activity gap before the provider records the invocation.
        handlePromise = resolved.mod.handleManagedRuntimeProviderRequest(
          resolved.provider,
          req,
          res,
          sshForegroundOnly,
        );
      } catch (error) {
        res.status(409).json({
          code: 'managed_runtime_provider_operation_failed',
          error:
            error instanceof Error
              ? error.message
              : 'Managed Runtime provider operation failed.',
        });
        return;
      } finally {
        trackPendingEnd(runtimeSessionId);
      }
      await handlePromise;
    },
    handleManagedRuntimeJsonError,
  );
}
