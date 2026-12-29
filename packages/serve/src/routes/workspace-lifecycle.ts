/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import type { SendBridgeError } from '../server/error-response.js';
import {
  createBuildWorkspaceCtx,
  parseAndValidateWorkspaceClientId,
  parseClientIdHeader,
} from '../server/request-helpers.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceEntryFromParam,
  resolveWorkspaceRuntimeFromParam,
  sendWorkspaceRuntimeUnavailable,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

interface RegisterWorkspaceLifecycleRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  boundWorkspace: string;
  workspace: DaemonWorkspaceService;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
  invalidateServeFeaturesCache: () => void;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  beforePrimaryChildReload?: (runtime: WorkspaceRuntime) => Promise<void>;
}

// Bound the HTTP wait without cancelling a shared monitor drain.
const RELOAD_RECONCILE_TIMEOUT_MS = 5_000;

async function waitForTrustReconcile(req: Request): Promise<boolean> {
  const { requestTrustReconcile } = req.app.locals as {
    requestTrustReconcile?: () => Promise<void>;
  };
  if (!requestTrustReconcile) return true;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      requestTrustReconcile().then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), RELOAD_RECONCILE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // The monitor reports errors separately. Only an active, trusted
    // generation may still serve the request.
    return true;
  } finally {
    clearTimeout(timer);
  }
}

async function reloadWorkspace(
  req: Request,
  res: Response,
  entry: WorkspaceEntry,
  route: string,
  deps: Pick<
    RegisterWorkspaceLifecycleRoutesDeps,
    | 'workspaceRegistry'
    | 'sendBridgeError'
    | 'invalidateServeFeaturesCache'
    | 'isWorkspaceTrusted'
    | 'beforePrimaryChildReload'
  >,
): Promise<void> {
  if (parseClientIdHeader(req, res) === null) return;
  const settled = await waitForTrustReconcile(req);
  if (res.destroyed || res.writableEnded) return;

  // Reconciliation can replace the generation. Never reuse its old bridge
  // or follow a removed workspace into a new registration with the same id.
  const generation = entry.state === 'active' ? entry.current : undefined;
  if (
    !settled ||
    !generation ||
    deps.workspaceRegistry.getManagedEntryByWorkspaceId(entry.workspaceId) !==
      entry
  ) {
    sendWorkspaceRuntimeUnavailable(res, entry);
    return;
  }
  const { runtime, guard } = generation;
  if (!(deps.isWorkspaceTrusted?.() ?? runtime.trusted)) {
    sendUntrustedWorkspaceResponse(res);
    return;
  }
  try {
    guard.assertOpen();
    const clientId = parseAndValidateWorkspaceClientId(
      req,
      res,
      runtime.bridge,
    );
    if (clientId === null) return;
    const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route, clientId);
    const beforeChildReload =
      runtime.primary && deps.beforePrimaryChildReload
        ? () => deps.beforePrimaryChildReload!(runtime)
        : undefined;
    const result = beforeChildReload
      ? await runtime.workspaceService.reload(ctx, { beforeChildReload })
      : await runtime.workspaceService.reload(ctx);
    guard.assertOpen();
    deps.invalidateServeFeaturesCache();
    res.status(200).json(result);
  } catch (err) {
    deps.sendBridgeError(res, err, { route });
  }
}

export function registerWorkspaceLifecycleRoutes(
  app: Application,
  deps: RegisterWorkspaceLifecycleRoutesDeps,
): void {
  const {
    boundWorkspace,
    workspace,
    mutate,
    safeBody,
    sendBridgeError,
    parseAndValidateClientId,
  } = deps;
  const buildWorkspaceCtx = createBuildWorkspaceCtx(boundWorkspace);

  app.post('/workspace/init', mutate({ strict: true }), async (req, res) => {
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    try {
      assertGenerationOpen?.();
    } catch (err) {
      sendBridgeError(res, err, { route: 'POST /workspace/init' });
      return;
    }
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    const body = safeBody(req);
    const force = body['force'];
    if (force !== undefined && typeof force !== 'boolean') {
      res.status(400).json({
        error: '`force` must be a boolean when provided',
        code: 'invalid_force_flag',
      });
      return;
    }
    const clientId = parseAndValidateClientId(req, res);
    if (clientId === null) return;
    try {
      assertGenerationOpen?.();
      const ctx = buildWorkspaceCtx('POST /workspace/init', clientId);
      const result = await workspace.initWorkspace(ctx, {
        force: force === true,
      });
      res.status(200).json(result);
    } catch (err) {
      sendBridgeError(res, err, { route: 'POST /workspace/init' });
    }
  });

  app.post('/workspace/reload', mutate({ strict: true }), (req, res) =>
    reloadWorkspace(
      req,
      res,
      deps.workspaceRegistry.primaryEntry,
      'POST /workspace/reload',
      deps,
    ),
  );
}

export function registerWorkspaceQualifiedLifecycleRoutes(
  app: Application,
  deps: Pick<
    RegisterWorkspaceLifecycleRoutesDeps,
    | 'mutate'
    | 'safeBody'
    | 'sendBridgeError'
    | 'invalidateServeFeaturesCache'
    | 'beforePrimaryChildReload'
  > & {
    workspaceRegistry: WorkspaceRegistry;
  },
): void {
  app.post(
    '/workspaces/:workspace/init',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const body = deps.safeBody(req);
      const force = body['force'];
      if (force !== undefined && typeof force !== 'boolean') {
        res.status(400).json({
          error: '`force` must be a boolean when provided',
          code: 'invalid_force_flag',
        });
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const route = 'POST /workspaces/:workspace/init';
      try {
        const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(
          route,
          clientId,
        );
        const result = await runtime.workspaceService.initWorkspace(ctx, {
          force: force === true,
        });
        res.status(200).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/models/reload',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const refreshModels = deps.safeBody(req)['refreshModels'];
      if (refreshModels !== undefined && typeof refreshModels !== 'boolean') {
        res.status(400).json({
          error: '`refreshModels` must be a boolean',
          code: 'invalid_refresh_models',
        });
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const route = 'POST /workspaces/:workspace/models/reload';
      try {
        runtime.generationGuard?.assertOpen();
        const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(
          route,
          clientId,
        );
        const result =
          refreshModels === true
            ? await runtime.workspaceService.reloadModelProviders(ctx, {
                refreshModels: true,
              })
            : await runtime.workspaceService.reloadModelProviders(ctx);
        runtime.generationGuard?.assertOpen();
        res.status(200).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/reload',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const entry = resolveWorkspaceEntryFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!entry) return;
      await reloadWorkspace(
        req,
        res,
        entry,
        'POST /workspaces/:workspace/reload',
        deps,
      );
    },
  );
}
