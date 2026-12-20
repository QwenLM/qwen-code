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
  let closed = false;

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
      loadedProvider ? loadedProvider.hasActiveSession(sessionId) : false,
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
      pendingLoads++;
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
        pendingLoads--;
      }
      await handlePromise;
    },
    handleManagedRuntimeJsonError,
  );
}
