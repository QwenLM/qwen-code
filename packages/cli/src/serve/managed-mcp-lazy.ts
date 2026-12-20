/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import { MANAGED_MCP_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import type { ManagedMcpOperationView } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import {
  ManagedMcpError,
  parseManagedMcpControl,
} from './managed-mcp-control.js';
import type {
  ManagedMcpManifest,
  ManagedMcpRuntime,
} from './managed-mcp-runtime.js';
import {
  MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
  MANAGED_MCP_RECLAIM_WORKER_ROUTE,
  MANAGED_MCP_WORKER_ROUTE,
} from './managed-runtime-route-definitions.js';

export interface ManagedMcpExecutorHandle {
  sealAdmission(): void;
  getDrainInspection(): {
    pendingStarts: number;
    pendingInvocations: number;
    hasActivity: boolean;
  };
  setFileHistoryActive(runtimeSessionId: string, active: boolean): void;
  hasPendingWork(runtimeSessionId: string): boolean;
  hasHolds(runtimeSessionId: string): boolean;
  hasUnsettledExtensionOperations(): boolean;
  invokeTool(
    runtimeSessionId: string,
    input: unknown,
  ): Promise<ManagedMcpOperationView>;
  toolStatus(runtimeSessionId: string, input: unknown): ManagedMcpOperationView;
  cancelTool(runtimeSessionId: string, input: unknown): void;
  close(): Promise<void>;
}

export interface LazyManagedMcpController extends ManagedMcpExecutorHandle {
  ensureLoaded(runtimeSessionId?: string): Promise<ManagedMcpRuntime>;
}

/**
 * Lazy proxy for `ManagedMcpRuntime`. Keeps `@modelcontextprotocol/sdk` and
 * `zod` out of the worker's initial static closure until an MCP route or
 * `managed_mcp` tool call is actually handled.
 */
export function createLazyManagedMcpRuntime(
  boot: ManagedContextBoot,
  resolveDirectory: (runtimeSessionId: string) => Promise<string | undefined>,
  manifestSource: {
    readonly manifestPath?: string;
    readonly manifest?: ManagedMcpManifest;
  },
): LazyManagedMcpController {
  let loaded: ManagedMcpRuntime | undefined;
  let loading: Promise<ManagedMcpRuntime> | undefined;
  let admissionSealed = false;
  let closed = false;
  const activeFileHistories = new Set<string>();
  const pendingSessionLoads = new Map<string, number>();
  let totalPendingLoads = 0;
  const pendingCancels = new Set<string>();

  const trackPendingStart = (runtimeSessionId?: string) => {
    totalPendingLoads++;
    if (runtimeSessionId) {
      pendingSessionLoads.set(
        runtimeSessionId,
        (pendingSessionLoads.get(runtimeSessionId) ?? 0) + 1,
      );
    }
  };

  const trackPendingEnd = (runtimeSessionId?: string) => {
    totalPendingLoads--;
    if (runtimeSessionId) {
      const next = (pendingSessionLoads.get(runtimeSessionId) ?? 1) - 1;
      if (next <= 0) pendingSessionLoads.delete(runtimeSessionId);
      else pendingSessionLoads.set(runtimeSessionId, next);
    }
  };

  const ensureLoaded = async (
    runtimeSessionId?: string,
  ): Promise<ManagedMcpRuntime> => {
    if (loaded) return loaded;
    trackPendingStart(runtimeSessionId);
    try {
      if (!loading) {
        loading = import('./managed-mcp-runtime.js')
          .then(async (mod) => {
            const manifest =
              manifestSource.manifest ??
              mod.loadManagedMcpManifest(manifestSource.manifestPath);
            const runtime = new mod.ManagedMcpRuntime(
              boot,
              resolveDirectory,
              manifest,
            );
            if (admissionSealed) {
              runtime.sealAdmission();
            }
            for (const sessionId of activeFileHistories) {
              runtime.setFileHistoryActive(sessionId, true);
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
      return await loading;
    } finally {
      trackPendingEnd(runtimeSessionId);
    }
  };

  return {
    ensureLoaded,
    sealAdmission() {
      admissionSealed = true;
      loaded?.sealAdmission();
    },
    getDrainInspection() {
      if (loaded) {
        const inner = loaded.getDrainInspection();
        return {
          pendingStarts: inner.pendingStarts,
          pendingInvocations: inner.pendingInvocations + totalPendingLoads,
          hasActivity: inner.hasActivity || totalPendingLoads > 0,
        };
      }
      return {
        pendingStarts: 0,
        pendingInvocations: totalPendingLoads,
        hasActivity: totalPendingLoads > 0,
      };
    },
    setFileHistoryActive(runtimeSessionId: string, active: boolean) {
      if (active) {
        activeFileHistories.add(runtimeSessionId);
      } else {
        activeFileHistories.delete(runtimeSessionId);
      }
      loaded?.setFileHistoryActive(runtimeSessionId, active);
    },
    hasPendingWork(runtimeSessionId: string) {
      if ((pendingSessionLoads.get(runtimeSessionId) ?? 0) > 0) return true;
      return loaded ? loaded.hasPendingWork(runtimeSessionId) : false;
    },
    hasHolds(runtimeSessionId: string) {
      if ((pendingSessionLoads.get(runtimeSessionId) ?? 0) > 0) return true;
      return loaded ? loaded.hasHolds(runtimeSessionId) : false;
    },
    hasUnsettledExtensionOperations() {
      return loaded ? loaded.hasUnsettledExtensionOperations() : false;
    },
    async invokeTool(runtimeSessionId: string, input: unknown) {
      const control = parseManagedMcpControl(input);
      const cancelKey = `${runtimeSessionId}\0${control.operationId}`;
      trackPendingStart(runtimeSessionId);
      let promise: Promise<ManagedMcpOperationView>;
      try {
        const runtime = await ensureLoaded(runtimeSessionId);
        promise = runtime.invokeTool(runtimeSessionId, input);
        if (pendingCancels.delete(cancelKey)) {
          runtime.cancelTool(runtimeSessionId, input);
        }
      } finally {
        trackPendingEnd(runtimeSessionId);
      }
      return promise;
    },
    toolStatus(runtimeSessionId: string, input: unknown) {
      if (loaded) {
        return loaded.toolStatus(runtimeSessionId, input);
      }
      const control = parseManagedMcpControl(input);
      return {
        operationId: control.operationId,
        state: 'outcome_unknown',
      };
    },
    cancelTool(runtimeSessionId: string, input: unknown) {
      if (loaded) {
        loaded.cancelTool(runtimeSessionId, input);
        return;
      }
      const control = parseManagedMcpControl(input);
      pendingCancels.add(`${runtimeSessionId}\0${control.operationId}`);
    },
    async close() {
      closed = true;
      pendingCancels.clear();
      if (loaded) {
        await loaded.close();
      } else if (loading) {
        const runtime = await loading.catch(() => undefined);
        await runtime?.close();
      }
    },
  };
}

export function registerLazyManagedMcpRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  getRuntime: (runtimeSessionId?: string) => Promise<ManagedMcpRuntime>,
): void {
  app.post(
    MANAGED_MCP_DEFINITIONS_WORKER_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(
      MANAGED_MCP_DEFINITIONS_WORKER_ROUTE.requestBodyLimitBytes,
    ),
    async (req: Request, res: Response) => {
      const request = req.body as Record<string, unknown> | undefined;
      if (
        !request ||
        Object.keys(request).sort().join(',') !==
          'protocolVersion,tenantId,workspaceId' ||
        request['protocolVersion'] !== 1 ||
        typeof request['tenantId'] !== 'string' ||
        typeof request['workspaceId'] !== 'string'
      ) {
        res.status(400).json({ code: 'managed_mcp_invalid' });
        return;
      }
      try {
        const runtime = await getRuntime();
        res.json({
          protocolVersion: 1,
          servers: runtime.publishedDefinitions(
            request['tenantId'] as string,
            request['workspaceId'] as string,
          ),
        });
      } catch (cause) {
        res.status(409).json({
          code:
            cause instanceof ManagedMcpError
              ? cause.code
              : 'managed_mcp_unavailable',
        });
      }
    },
    handleManagedRuntimeJsonError,
  );
  app.post(
    MANAGED_MCP_RECLAIM_WORKER_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(
      MANAGED_MCP_RECLAIM_WORKER_ROUTE.requestBodyLimitBytes,
    ),
    async (req: Request, res: Response) => {
      const request = req.body as Record<string, unknown> | undefined;
      if (
        !request ||
        Object.keys(request).sort().join(',') !==
          'protocolVersion,runtimeSessionId' ||
        request['protocolVersion'] !== 1 ||
        typeof request['runtimeSessionId'] !== 'string' ||
        !request['runtimeSessionId']
      ) {
        res.status(400).json({ code: 'managed_mcp_invalid' });
        return;
      }
      try {
        const runtime = await getRuntime(request['runtimeSessionId']);
        await runtime.drainSession(request['runtimeSessionId']);
        res.json({
          protocolVersion: 1,
          runtimeSessionId: request['runtimeSessionId'],
          reclaimed: true,
        });
      } catch (cause) {
        res.status(409).json({
          code:
            cause instanceof ManagedMcpError
              ? cause.code
              : 'managed_mcp_unavailable',
        });
      }
    },
    handleManagedRuntimeJsonError,
  );
  app.post(
    MANAGED_MCP_ROUTE,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(MANAGED_MCP_WORKER_ROUTE.requestBodyLimitBytes),
    async (req: Request, res: Response) => {
      const body: unknown = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ code: 'managed_mcp_invalid' });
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
        res.status(400).json({ code: 'managed_mcp_invalid' });
        return;
      }
      try {
        const runtime = await getRuntime(request['runtimeSessionId']);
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
          error instanceof ManagedMcpError
            ? error.code
            : 'managed_mcp_unavailable';
        res.status(code === 'managed_mcp_invalid' ? 400 : 409).json({ code });
      }
    },
    handleManagedRuntimeJsonError,
  );
}
