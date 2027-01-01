/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler, Response } from 'express';
import { SessionConflictError } from '../../acp-session-bridge.js';
import { SessionIdCaseConflictError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import type { SendBridgeError } from '../../server/error-response.js';
import {
  parseClientIdHeader,
  requireSessionId,
  safeBody,
} from '../../server/request-helpers.js';
import type { SessionArchiveCoordinator } from '../../server/session-archive.js';
import { sessionReport } from '../../server/report-draft.js';
import { isValidSessionId } from '../../support/config/session-id.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../../workspace-registry.js';
import {
  captureWorkspaceEntryCurrency,
  sendWorkspaceRuntimeUnavailable,
} from '../../workspace-route-runtime.js';
import { createWorkspaceRuntimeSessionService } from '../../workspace-runtime-storage.js';

class ReportWriteDenied extends Error {
  constructor(readonly code: 'untrusted_workspace' | 'report_write_denied') {
    super('Report writes are not allowed');
  }
}

export function registerReportDraftRoutes(
  app: Application,
  deps: {
    mutate: (opts: { strict: boolean }) => RequestHandler;
    archiveCoordinator: SessionArchiveCoordinator;
    workspaceRegistry: WorkspaceRegistry;
    resolveSessionAnyStateRuntime: (
      res: Response,
      route: string,
      id: string,
      ignoreCase?: boolean,
    ) => Promise<WorkspaceRuntime | undefined>;
    runOwnerRuntimeActivity: <T>(
      runtime: WorkspaceRuntime,
      operation: () => Promise<T>,
    ) => Promise<T>;
    isStandaloneOwner: (runtime: WorkspaceRuntime, id: string) => boolean;
    sendStandaloneActionUnsupported: (
      res: Response,
      route: string,
      id: string,
    ) => void;
    sendUntrustedSessionOwner: (
      res: Response,
      route: string,
      id: string,
      runtime: WorkspaceRuntime,
    ) => void;
    sendBridgeError: SendBridgeError;
  },
) {
  const { workspaceRegistry, mutate } = deps;
  const handler =
    (method: 'GET' | 'PUT' | 'DELETE' | 'POST'): RequestHandler =>
    async (req, res) => {
      const id = requireSessionId(req, res);
      if (!id || parseClientIdHeader(req, res) === null) return;
      if (!isValidSessionId(id)) {
        res
          .status(400)
          .json({ code: 'invalid_session_id', error: 'Invalid session id' });
        return;
      }
      const route = `${method} /session/:id/report${method === 'POST' ? '/preview' : ''}`;
      res.set('Cache-Control', 'no-store');
      try {
        await deps.archiveCoordinator.runSharedMany([id], async () => {
          const runtime = await deps.resolveSessionAnyStateRuntime(
            res,
            route,
            id,
            true,
          );
          if (!runtime) return;
          const entry = workspaceRegistry.getManagedEntryByWorkspaceId(
            runtime.workspaceId,
          );
          if (entry?.current?.runtime !== runtime)
            return sendWorkspaceRuntimeUnavailable(res);
          const { isCurrent } = captureWorkspaceEntryCurrency(
            workspaceRegistry,
            entry,
          );
          const service = createWorkspaceRuntimeSessionService(runtime);
          const live = workspaceRegistry.resolveLiveSessionOwner(id);
          let storageId = id;
          if (live.kind === 'not_found') {
            try {
              storageId =
                (await service.findSessionIdIgnoringCase(id)) ?? storageId;
            } catch (error) {
              if (error instanceof SessionIdCaseConflictError)
                throw new SessionConflictError(id);
              throw error;
            }
            const location = await service.getSessionLocation(storageId);
            if (location === 'conflict') throw new SessionConflictError(id);
            if (location !== 'active' && location !== 'archived') {
              res.status(404).json({
                code: 'session_not_found',
                error: 'Session not found',
              });
              return;
            }
          } else if (live.kind !== 'found' || live.runtime !== runtime) {
            return sendWorkspaceRuntimeUnavailable(res);
          }
          const assertCurrent = () => {
            if (!isCurrent()) throw new WorkspaceGenerationClosedError();
            runtime.generationGuard?.assertOpen();
            if (method === 'PUT' || method === 'DELETE') {
              if (!runtime.trusted)
                throw new ReportWriteDenied('untrusted_workspace');
              try {
                runtime.routeFileSystemFactory.assertCanWrite();
              } catch (err) {
                if (err instanceof WorkspaceGenerationClosedError) throw err;
                throw new ReportWriteDenied('report_write_denied');
              }
            }
          };
          await deps.runOwnerRuntimeActivity(runtime, async () => {
            if (live.kind === 'found' && deps.isStandaloneOwner(runtime, id)) {
              return deps.sendStandaloneActionUnsupported(res, route, id);
            }
            const result = await sessionReport(
              service,
              storageId,
              method,
              safeBody(req),
              assertCurrent,
              () => {
                const owner = workspaceRegistry.resolveLiveSessionOwner(id);
                if (live.kind === 'not_found' && owner.kind === 'not_found')
                  return false;
                if (
                  owner.kind !== 'found' ||
                  owner.runtime !== runtime ||
                  deps.isStandaloneOwner(runtime, id)
                )
                  throw new WorkspaceGenerationClosedError();
                return true;
              },
            );
            assertCurrent();
            res.status(result.status).json(result.body);
          });
        });
      } catch (err) {
        if (err instanceof WorkspaceGenerationClosedError)
          return sendWorkspaceRuntimeUnavailable(res);
        if (err instanceof ReportWriteDenied) {
          res.status(403).json({
            code: err.code,
            error: err.message,
          });
          return;
        }
        deps.sendBridgeError(res, err, { route, sessionId: id });
      }
    };
  app.get('/session/:id/report', mutate({ strict: true }), handler('GET'));
  app.put('/session/:id/report', mutate({ strict: true }), handler('PUT'));
  app.delete(
    '/session/:id/report',
    mutate({ strict: true }),
    handler('DELETE'),
  );
  app.post(
    '/session/:id/report/preview',
    mutate({ strict: true }),
    handler('POST'),
  );
}
