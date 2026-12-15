/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import type { WorkspaceRuntime } from '../workspace-registry.js';

export type WithOwnerReadSessionFactory = (
  operation: string,
  handler: (
    req: Request,
    res: Response,
    sessionId: string,
    runtime: WorkspaceRuntime,
  ) => Promise<void>,
) => RequestHandler;

export interface SessionContextCompositionRouteDeps {
  withOwnerReadSession: WithOwnerReadSessionFactory;
}

/**
 * Live-session-owner scoped read-only route for on-demand Context Composition
 * inspection. Delegates workspace resolution, trust checks, and failure
 * semantics to `withOwnerReadSession` so unknown, untrusted, ambiguous,
 * bootstrapping, draining, or removed workspaces fail closed without falling
 * back to the primary runtime.
 */
export function registerSessionContextCompositionRoutes(
  app: Application,
  deps: SessionContextCompositionRouteDeps,
): void {
  app.get(
    '/session/:id/context-composition',
    deps.withOwnerReadSession(
      'GET /session/:id/context-composition',
      async (_req, res, sessionId, runtime) => {
        res
          .status(200)
          .json(await runtime.bridge.getSessionContextComposition(sessionId));
      },
    ),
  );
}
