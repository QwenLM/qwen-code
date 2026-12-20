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
  let loaded: ManagedHookRuntime | undefined;
  let loading: Promise<ManagedHookRuntime> | undefined;
  let admissionSealed = false;
  let closed = false;
  let pendingLoads = 0;
  const pendingSessionLoads = new Map<string, number>();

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

  const loadRuntime = async (): Promise<ManagedHookRuntime> => {
    if (loaded) return loaded;
    if (!loading) {
      loading = import('./managed-hook-runtime.js')
        .then(async (mod) => {
          const manifest =
            manifestSource.manifest ??
            mod.loadManagedHookManifest(manifestSource.manifestPath);
          const runtime = new mod.ManagedHookRuntime(
            boot,
            resolveDirectory,
            manifest,
          );
          if (admissionSealed) {
            runtime.sealAdmission();
          }
          if (closed) {
            await runtime.close();
          }
          loaded = runtime;
          return runtime;
        })
        .catch((error) => {
          loading = undefined;
          throw error;
        });
    }
    return loading;
  };

  const ensureLoaded = async (
    runtimeSessionId?: string,
  ): Promise<ManagedHookRuntime> => {
    if (loaded) return loaded;
    trackPendingStart(runtimeSessionId);
    try {
      return await loadRuntime();
    } finally {
      trackPendingEnd(runtimeSessionId);
    }
  };

  return {
    ensureLoaded,
    async control(runtimeSessionId: string, operation: unknown) {
      trackPendingStart(runtimeSessionId);
      let controlPromise: ReturnType<ManagedHookRuntime['control']>;
      try {
        const runtime = await loadRuntime();
        controlPromise = runtime.control(runtimeSessionId, operation);
      } finally {
        trackPendingEnd(runtimeSessionId);
      }
      return controlPromise;
    },
    sealAdmission() {
      admissionSealed = true;
      loaded?.sealAdmission();
    },
    getDrainInspection() {
      if (loaded) {
        const inner = loaded.getDrainInspection();
        return {
          hasActivity: inner.hasActivity || pendingLoads > 0,
          pendingStarts: inner.pendingStarts,
          pendingInvocations: inner.pendingInvocations + pendingLoads,
        };
      }
      return {
        hasActivity: pendingLoads > 0,
        pendingStarts: 0,
        pendingInvocations: pendingLoads,
      };
    },
    hasHolds(runtimeSessionId: string) {
      if ((pendingSessionLoads.get(runtimeSessionId) ?? 0) > 0) return true;
      return loaded ? loaded.hasHolds(runtimeSessionId) : false;
    },
    hasUnsettledExtensionOperations() {
      return loaded ? loaded.hasUnsettledExtensionOperations() : false;
    },
    async close() {
      closed = true;
      if (loaded) {
        await loaded.close();
      } else if (loading) {
        const runtime = await loading.catch(() => undefined);
        await runtime?.close();
      }
    },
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
