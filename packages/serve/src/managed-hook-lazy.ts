/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import { MANAGED_HOOK_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import { ManagedHookError } from './managed-hook-control.js';
import type {
  ManagedHookManifest,
  ManagedHookRuntime,
} from './managed-hook-runtime.js';
import { createLazyRuntimeController } from './managed-lazy-runtime-controller.js';
import { MANAGED_HOOK_WORKER_ROUTE } from './managed-runtime-route-definitions.js';

export interface ManagedHookExecutorHandle {
  sealAdmission(): void;
  getDrainInspection(): {
    hasActivity: boolean;
    pendingStarts: number;
    pendingInvocations: number;
  };
  hasHolds(runtimeSessionId: string): boolean;
  hasUnsettledExtensionOperations(): boolean;
  close(): Promise<void>;
}

export interface ManagedHookRouteTarget {
  control(
    runtimeSessionId: string,
    operation: unknown,
  ): ReturnType<ManagedHookRuntime['control']>;
}

export interface LazyManagedHookController
  extends ManagedHookExecutorHandle,
    ManagedHookRouteTarget {
  ensureLoaded(runtimeSessionId?: string): Promise<ManagedHookRuntime>;
}

/**
 * Lazy proxy for `ManagedHookRuntime`. Keeps `HookRegistry`, `HookRunner`,
 * and `zod` out of the worker's initial static closure until a Hook request
 * arrives (or `QWEN_MANAGED_HOOK_CONFIG` / `boot.managedExtensions` preloads it).
 */
export function createLazyManagedHookRuntime(
  boot: ManagedContextBoot,
  resolveDirectory: (runtimeSessionId: string) => Promise<string | undefined>,
  manifestSource: {
    readonly manifestPath?: string;
    readonly manifest?: ManagedHookManifest;
  },
): LazyManagedHookController {
  const controller = createLazyRuntimeController<ManagedHookRuntime>({
    load: async () => {
      const mod = await import('./managed-hook-runtime.js');
      const manifest =
        manifestSource.manifest ??
        mod.loadManagedHookManifest(manifestSource.manifestPath);
      return new mod.ManagedHookRuntime(boot, resolveDirectory, manifest);
    },
  });

  return {
    ensureLoaded: controller.ensureLoaded,
    control(runtimeSessionId: string, operation: unknown) {
      return controller.withRuntime(runtimeSessionId, (runtime) =>
        runtime.control(runtimeSessionId, operation),
      );
    },
    sealAdmission: controller.sealAdmission,
    getDrainInspection: controller.getDrainInspection,
    hasHolds(runtimeSessionId: string) {
      if (controller.hasPendingSession(runtimeSessionId)) return true;
      return controller.loaded
        ? controller.loaded.hasHolds(runtimeSessionId)
        : false;
    },
    hasUnsettledExtensionOperations() {
      return controller.loaded
        ? controller.loaded.hasUnsettledExtensionOperations()
        : false;
    },
    close: controller.close,
  };
}

export function registerLazyManagedHookRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  runtime: ManagedHookRouteTarget,
): void {
  app.post(
    MANAGED_HOOK_ROUTE,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(MANAGED_HOOK_WORKER_ROUTE.requestBodyLimitBytes),
    async (req: Request, res: Response) => {
      const body: unknown = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ code: 'managed_hook_invalid' });
        return;
      }
      const request = body as Record<string, unknown>;
      if (
        Object.keys(request).sort().join(',') !==
          'operation,protocolVersion,runtimeSessionId' ||
        request['protocolVersion'] !== 1 ||
        typeof request['runtimeSessionId'] !== 'string' ||
        !request['runtimeSessionId']
      ) {
        res.status(400).json({ code: 'managed_hook_invalid' });
        return;
      }
      try {
        const operation = await runtime.control(
          request['runtimeSessionId'],
          request['operation'],
        );
        res.json({
          protocolVersion: 1,
          runtimeSessionId: request['runtimeSessionId'],
          operation,
        });
      } catch (error) {
        const code =
          error instanceof ManagedHookError
            ? error.code
            : 'managed_hook_unavailable';
        res.status(code === 'managed_hook_invalid' ? 400 : 409).json({ code });
      }
    },
    handleManagedRuntimeJsonError,
  );
}
