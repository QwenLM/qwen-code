/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { pipeline } from 'node:stream/promises';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import {
  check,
  sessionIdSchema,
  PortabilityError,
  exportHistory,
  type PortableContext,
  type SessionPortabilityPolicy,
} from './bundle.js';

export interface PortabilityDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  policy?: SessionPortabilityPolicy;
}

function portabilityError(error: unknown) {
  if (error instanceof PortabilityError) return error;
  return new PortabilityError(
    422,
    'invalid_session_bundle',
    'Expected a valid native session history.',
  );
}

function portableRoute(
  action: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await action(req, res);
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy();
        return;
      }
      const error = portabilityError(err);
      res.status(error.status).json({
        code: error.code,
        error: error.message,
        retryable: error.status >= 500,
      });
    }
  };
}

function supported(runtime: WorkspaceRuntime) {
  return (
    runtime.trusted &&
    !!runtime.generationGuard &&
    !runtime.generationGuard.closed &&
    runtime.provenance !== 'live-conversation' &&
    !runtime.routeFileSystemFactory.sshWorkspace
  );
}

function portableContext(
  deps: PortabilityDeps,
  id: string,
  generation?: unknown,
): PortableContext {
  const active = () => {
    const entry = deps.workspaceRegistry.getManagedEntryByWorkspaceId(id);
    return entry && !entry.internal && entry.state === 'active'
      ? entry.current?.runtime
      : undefined;
  };
  const runtime = active();
  check(
    runtime && supported(runtime),
    'unsupported_workspace',
    'Select an active trusted local workspace.',
    403,
  );
  const assertCurrent = () => {
    check(
      active() === runtime &&
        supported(runtime) &&
        (generation === undefined ||
          generation === runtime.generationGuard?.id),
      'workspace_changed',
      'Workspace has changed. Select it again.',
      409,
    );
  };
  assertCurrent();
  return { runtime, assertCurrent, policy: deps.policy };
}

export function registerPortableSessionRoutes(
  app: Application,
  deps: PortabilityDeps,
  strict: RequestHandler,
) {
  app.get(
    '/workspaces/:workspace/session/:id/bundle',
    strict,
    portableRoute(async (req, res) => {
      const sessionId = sessionIdSchema.parse(req.params['id']);
      const { workspaceGeneration, includeArtifacts = 'false' } = req.query;
      check(
        typeof workspaceGeneration === 'string' && includeArtifacts === 'false',
      );
      const ctx = portableContext(
        deps,
        req.params['workspace']!,
        workspaceGeneration,
      );
      const { runtime } = ctx;

      const stream = await deps.archiveCoordinator.runSharedMany(
        [sessionId],
        () =>
          runWithWorkspaceRuntimeStorage(runtime, () =>
            exportHistory(ctx, sessionId),
          ),
      );
      ctx.assertCurrent();
      res
        .type('application/zip')
        .set(
          'Content-Disposition',
          'attachment; filename="' + sessionId + '.zip"',
        )
        .set('X-Content-Type-Options', 'nosniff');
      await pipeline(stream, res);
    }),
  );
}
