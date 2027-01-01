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
import { operationKey, receiveImport, withStaging } from './input.js';
import {
  portabilityError,
  importOptions,
  operationsDir,
  importSession,
  operationPath,
  readImport,
  type ImportDeps,
} from './import-session.js';
import { getWorkspaceRuntimeCoordinatorIfSupported } from '../workspace-runtime-coordinator.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import {
  check,
  sessionIdSchema,
  exportHistory,
  type PortableContext,
  type SessionPortabilityPolicy,
} from './bundle.js';

export interface PortabilityDeps extends ImportDeps {
  workspaceRegistry: WorkspaceRegistry;
  policy?: SessionPortabilityPolicy;
}

export function portableRoute(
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
        retryable:
          error.status >= 500 || error.code === 'operation_in_progress',
      });
    }
  };
}

export function supported(runtime: WorkspaceRuntime) {
  return (
    runtime.trusted &&
    !!runtime.generationGuard &&
    !runtime.generationGuard.closed &&
    runtime.provenance !== 'live-conversation' &&
    !runtime.routeFileSystemFactory.sshWorkspace
  );
}

export function portableContext(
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

// Reading a pending receipt can also roll back an interrupted restore.
export function runImportOperation<T>(
  runtime: WorkspaceRuntime,
  run: () => Promise<T>,
) {
  const coordinator = getWorkspaceRuntimeCoordinatorIfSupported(runtime);
  return runWithWorkspaceRuntimeStorage(runtime, () =>
    coordinator ? coordinator.runManagementOperation(run) : run(),
  );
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
        typeof workspaceGeneration === 'string' &&
          (includeArtifacts === 'false' || includeArtifacts === 'true'),
      );
      const ctx = portableContext(
        deps,
        req.params['workspace']!,
        workspaceGeneration,
      );
      const { runtime } = ctx;

      const send = async (stage?: string) => {
        const stream = await deps.archiveCoordinator.runSharedMany(
          [sessionId],
          () =>
            runWithWorkspaceRuntimeStorage(runtime, () =>
              exportHistory(ctx, sessionId, stage),
            ),
        );
        try {
          ctx.assertCurrent();
        } catch (error) {
          stream.destroy();
          throw error;
        }
        if (res.destroyed) {
          stream.destroy();
          return;
        }
        res
          .type('application/zip')
          .set(
            'Content-Disposition',
            'attachment; filename="' + sessionId + '.zip"',
          )
          .set('X-Content-Type-Options', 'nosniff');
        await pipeline(stream, res);
      };
      if (includeArtifacts === 'true')
        await withStaging(operationsDir(runtime), send);
      else await send();
    }),
  );
  app.post(
    '/workspaces/:workspace/session-imports',
    strict,
    portableRoute(async (req, res) => {
      const operationId = operationKey.parse(req.get('Idempotency-Key'));
      const workspaceId = req.params['workspace']!;
      const { runtime } = portableContext(deps, workspaceId);
      await withStaging(operationsDir(runtime), async (stage) => {
        const incoming = await receiveImport(req, stage);
        const options = importOptions.parse(incoming.options);
        const ctx = portableContext(
          deps,
          workspaceId,
          options.workspaceGeneration,
        );
        check(
          ctx.runtime === runtime,
          'workspace_changed',
          'Workspace has changed.',
          409,
        );
        const result = await runImportOperation(runtime, () =>
          importSession(deps, ctx, {
            ...incoming,
            operationId,
            stage,
            options,
          }),
        );
        res.status(200).json(result.state);
      });
    }),
  );
  app.get(
    '/workspaces/:workspace/session-imports/:operationId',
    strict,
    portableRoute(async (req, res) => {
      const ctx = portableContext(deps, req.params['workspace']!);
      const key = operationPath(ctx.runtime, req.params['operationId']!);
      const receipt = await runImportOperation(ctx.runtime, () =>
        readImport(ctx, key),
      );
      check(receipt, 'operation_not_found', 'Unknown import operation.', 404);
      ctx.assertCurrent();
      res.json(receipt.state);
    }),
  );
}
