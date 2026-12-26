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
import { createLazyRuntimeController } from './managed-lazy-runtime-controller.js';
import { MANAGED_RUNTIME_PROVIDER_ROUTE } from './managed-runtime-route-definitions.js';
import type { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import type {
  ManagedRuntimeProviderContext,
  ManagedRuntimeProviderWorker,
} from './managed-runtime-provider-worker.js';

type ProviderWorkerModule =
  typeof import('./managed-runtime-provider-worker.js');

interface LoadedProviderWorker {
  readonly mod: ProviderWorkerModule;
  readonly provider: ManagedRuntimeProviderWorker;
  sealAdmission(): void;
  getDrainInspection(): {
    pendingStarts: number;
    pendingInvocations: number;
    hasActivity: boolean;
  };
  close(): Promise<void>;
}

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
  const controller = createLazyRuntimeController<LoadedProviderWorker>({
    load: async () => {
      const mod = await import('./managed-runtime-provider-worker.js');
      const provider = new mod.ManagedRuntimeProviderWorker(
        executor,
        contextFor,
      );
      return {
        mod,
        provider,
        // Provider admission is sealed on the executor, not the worker.
        sealAdmission() {},
        getDrainInspection: () => ({
          pendingStarts: 0,
          ...provider.getDrainInspection(),
        }),
        close: () => provider.close(),
      };
    },
  });

  executor.attachProvider({
    hasActiveSession: (sessionId: string) =>
      controller.hasPendingSession(sessionId) ||
      (controller.loaded?.provider.hasActiveSession(sessionId) ?? false),
    getDrainInspection: () => {
      const { pendingInvocations, hasActivity } =
        controller.getDrainInspection();
      return { pendingInvocations, hasActivity };
    },
    close: controller.close,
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
      let handlePromise: Promise<void> | undefined;
      try {
        await controller.withRuntime(runtimeSessionId, ({ mod, provider }) => {
          // Enter handleManagedRuntimeProviderRequest synchronously while
          // `pendingLoads` is still held so drain inspection cannot observe a
          // zero-activity gap before the provider records the invocation.
          handlePromise = mod.handleManagedRuntimeProviderRequest(
            provider,
            req,
            res,
            sshForegroundOnly,
          );
        });
      } catch (error) {
        res.status(409).json({
          code: 'managed_runtime_provider_operation_failed',
          error:
            error instanceof Error
              ? error.message
              : 'Managed Runtime provider operation failed.',
        });
        return;
      }
      await handlePromise;
    },
    handleManagedRuntimeJsonError,
  );
}
