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
import { createLazyRuntimeController } from './managed-lazy-runtime-controller.js';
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

export interface ManagedMcpRouteTarget {
  publishedDefinitions(
    tenantId: string,
    workspaceId: string,
  ):
    | ReturnType<ManagedMcpRuntime['publishedDefinitions']>
    | Promise<ReturnType<ManagedMcpRuntime['publishedDefinitions']>>;
  drainSession(runtimeSessionId: string): Promise<void>;
  control(
    runtimeSessionId: string,
    operation: unknown,
  ): Promise<ManagedMcpOperationView>;
}

export interface LazyManagedMcpController
  extends ManagedMcpExecutorHandle,
    ManagedMcpRouteTarget {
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
  const activeFileHistories = new Set<string>();
  const controller = createLazyRuntimeController<ManagedMcpRuntime>({
    load: async () => {
      const mod = await import('./managed-mcp-runtime.js');
      const manifest =
        manifestSource.manifest ??
        mod.loadManagedMcpManifest(manifestSource.manifestPath);
      return new mod.ManagedMcpRuntime(boot, resolveDirectory, manifest);
    },
    replay: (runtime) => {
      for (const sessionId of activeFileHistories) {
        runtime.setFileHistoryActive(sessionId, true);
      }
    },
  });

  return {
    ensureLoaded: controller.ensureLoaded,
    sealAdmission: controller.sealAdmission,
    getDrainInspection: controller.getDrainInspection,
    setFileHistoryActive(runtimeSessionId: string, active: boolean) {
      if (active) {
        activeFileHistories.add(runtimeSessionId);
      } else {
        activeFileHistories.delete(runtimeSessionId);
      }
      controller.loaded?.setFileHistoryActive(runtimeSessionId, active);
    },
    hasPendingWork(runtimeSessionId: string) {
      if (controller.hasPendingSession(runtimeSessionId)) return true;
      return controller.loaded
        ? controller.loaded.hasPendingWork(runtimeSessionId)
        : false;
    },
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
    publishedDefinitions(tenantId: string, workspaceId: string) {
      return controller.withRuntime(undefined, (runtime) =>
        runtime.publishedDefinitions(tenantId, workspaceId),
      );
    },
    drainSession(runtimeSessionId: string) {
      return controller.withRuntime(runtimeSessionId, (runtime) =>
        runtime.drainSession(runtimeSessionId),
      );
    },
    control(runtimeSessionId: string, operation: unknown) {
      return controller.withRuntime(runtimeSessionId, (runtime) =>
        runtime.control(runtimeSessionId, operation),
      );
    },
    invokeTool(runtimeSessionId: string, input: unknown) {
      parseManagedMcpControl(input);
      return controller.withRuntime(runtimeSessionId, (runtime) =>
        runtime.invokeTool(runtimeSessionId, input),
      );
    },
    toolStatus(runtimeSessionId: string, input: unknown) {
      const loaded = controller.loaded;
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
      const loaded = controller.loaded;
      if (loaded) {
        loaded.cancelTool(runtimeSessionId, input);
        return;
      }
      // A cancel during the first load is the eager base's pre-registration
      // outcome_unknown probe; post-dispatch cancellation is deferred and
      // never replayed as a native cancel, so there is nothing to buffer.
      parseManagedMcpControl(input);
    },
    close: controller.close,
  };
}

export function registerLazyManagedMcpRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  runtime: ManagedMcpRouteTarget,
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
        const servers = await runtime.publishedDefinitions(
          request['tenantId'] as string,
          request['workspaceId'] as string,
        );
        res.json({
          protocolVersion: 1,
          servers,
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
