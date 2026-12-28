/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import {
  STATUS_SCHEMA_VERSION,
  type ServeWorkspaceRuntimeStatus,
} from '@qwen-code/acp-bridge/status';
import type { SendBridgeError } from '../server/error-response.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  getWorkspaceRuntimeCoordinatorIfSupported,
  WorkspaceRuntimeStillStartingError,
} from '../workspace-runtime-coordinator.js';

const STANDBY_ENSURE_WAIT_TIMEOUT_MS = 30_000;

export interface StandbyPrimaryReadinessProvider {
  isVirtualActive(workspaceCwd: string): boolean;
  isReady(): boolean;
  canBecomeReady?(afterWait?: boolean): boolean;
  waitForReady(timeoutMs: number): Promise<boolean>;
}

interface RegisterWorkspaceRuntimeRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
  standbyPrimaryReadiness?: StandbyPrimaryReadinessProvider;
}

function buildStandbyVirtualPrimaryStatus(
  workspaceCwd: string,
  ready: boolean,
): ServeWorkspaceRuntimeStatus {
  if (ready) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
      capabilities: {
        mcp: { state: 'ready', revision: 1, runtimeEpoch: 1 },
        skills: { state: 'ready', revision: 1, runtimeEpoch: 1 },
      },
    };
  }
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    state: 'starting',
    runtimeLive: false,
    runtimeEpoch: 0,
    capabilities: {
      mcp: { state: 'not_started', revision: 0 },
      skills: { state: 'not_started', revision: 0 },
    },
  };
}

type ResolveRuntime = (req: Request, res: Response) => WorkspaceRuntime | null;

function requireRuntimeCoordinator(runtime: WorkspaceRuntime, res: Response) {
  const coordinator = getWorkspaceRuntimeCoordinatorIfSupported(runtime);
  if (coordinator) return coordinator;
  res.status(501).json({
    error: 'Workspace runtime lifecycle is not supported',
    code: 'workspace_runtime_not_supported',
  });
  return null;
}

function registerFor(
  app: Application,
  base: string,
  resolveRuntime: ResolveRuntime,
  deps: Pick<
    RegisterWorkspaceRuntimeRoutesDeps,
    'mutate' | 'safeBody' | 'sendBridgeError' | 'standbyPrimaryReadiness'
  >,
): void {
  const { mutate, safeBody, sendBridgeError, standbyPrimaryReadiness } = deps;

  app.post(`${base}/runtime/ensure`, mutate(), async (req, res) => {
    const runtime = resolveRuntime(req, res);
    if (!runtime) return;
    const coordinator = requireRuntimeCoordinator(runtime, res);
    if (!coordinator) return;
    const route = `POST ${base}/runtime/ensure`;
    if (Object.keys(safeBody(req)).length > 0) {
      res.status(400).json({
        error: 'Workspace runtime ensure does not accept parameters',
        code: 'workspace_runtime_ensure_takes_no_parameters',
      });
      return;
    }
    if (
      runtime.primary &&
      standbyPrimaryReadiness &&
      standbyPrimaryReadiness.isVirtualActive(runtime.workspaceCwd) &&
      !coordinator.status().runtimeLive &&
      (standbyPrimaryReadiness.isReady() ||
        standbyPrimaryReadiness.canBecomeReady?.(false) !== false)
    ) {
      try {
        const ready =
          standbyPrimaryReadiness.isReady() ||
          (await standbyPrimaryReadiness.waitForReady(
            STANDBY_ENSURE_WAIT_TIMEOUT_MS,
          )) ||
          standbyPrimaryReadiness.isReady();
        runtime.generationGuard?.assertOpen();
        if (!standbyPrimaryReadiness.isVirtualActive(runtime.workspaceCwd)) {
          const liveStatus = coordinator.status();
          res
            .status(200)
            .json(
              liveStatus.runtimeLive ? liveStatus : await coordinator.ensure(),
            );
          return;
        }
        if (!ready) {
          if (standbyPrimaryReadiness.canBecomeReady?.(true) === false) {
            res.status(200).json(await coordinator.ensure());
            return;
          }
          sendBridgeError(res, new WorkspaceRuntimeStillStartingError(), {
            route,
          });
          return;
        }
        res
          .status(200)
          .json(buildStandbyVirtualPrimaryStatus(runtime.workspaceCwd, true));
      } catch (error) {
        sendBridgeError(res, error, { route });
      }
      return;
    }
    try {
      res.status(200).json(await coordinator.ensure());
    } catch (error) {
      sendBridgeError(res, error, { route });
    }
  });

  app.get(`${base}/runtime/status`, (req, res) => {
    const runtime = resolveRuntime(req, res);
    if (!runtime) return;
    const coordinator = requireRuntimeCoordinator(runtime, res);
    if (!coordinator) return;
    if (
      runtime.primary &&
      standbyPrimaryReadiness &&
      standbyPrimaryReadiness.isVirtualActive(runtime.workspaceCwd) &&
      !coordinator.status().runtimeLive &&
      (standbyPrimaryReadiness.isReady() ||
        standbyPrimaryReadiness.canBecomeReady?.(false) !== false)
    ) {
      res
        .status(200)
        .json(
          buildStandbyVirtualPrimaryStatus(
            runtime.workspaceCwd,
            standbyPrimaryReadiness.isReady(),
          ),
        );
      return;
    }
    res.status(200).json(coordinator.status());
  });
}

export function registerWorkspaceRuntimeRoutes(
  app: Application,
  deps: RegisterWorkspaceRuntimeRoutesDeps,
): void {
  registerFor(
    app,
    '/workspace',
    (_req, res) => {
      const entry = deps.workspaceRegistry.primaryEntry;
      const runtime =
        entry.state === 'active' ? entry.current?.runtime : undefined;
      if (!runtime) {
        sendWorkspaceRuntimeUnavailable(res, entry);
        return null;
      }
      return requireTrustedWorkspaceRuntime(runtime, res) ? runtime : null;
    },
    deps,
  );
}

export function registerWorkspaceQualifiedRuntimeRoutes(
  app: Application,
  deps: Pick<
    RegisterWorkspaceRuntimeRoutesDeps,
    'mutate' | 'safeBody' | 'sendBridgeError' | 'standbyPrimaryReadiness'
  > & { workspaceRegistry: WorkspaceRegistry },
): void {
  registerFor(
    app,
    '/workspaces/:workspace',
    (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return null;
      return requireTrustedWorkspaceRuntime(runtime, res) ? runtime : null;
    },
    deps,
  );
}
