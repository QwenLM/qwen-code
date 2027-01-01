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
    authorizeReportPublication?: import('../../server/report-publish.js').AuthorizeReportPublication;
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
  const preflights = new WeakMap<
    WorkspaceRuntime,
    import('../../server/report-publication.js').ReportPublicationPreflight
  >();
  const handler =
    (
      method: 'GET' | 'PUT' | 'DELETE' | 'POST',
      action?: 'prepare' | 'publish',
    ): RequestHandler =>
    async (req, res) => {
      const id = requireSessionId(req, res);
      if (!id) return;
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;
      if (!isValidSessionId(id)) {
        res
          .status(400)
          .json({ code: 'invalid_session_id', error: 'Invalid session id' });
        return;
      }
      const route = `${method} /session/:id/report${method === 'POST' ? `/${action ?? 'preview'}` : ''}`;
      res.set('Cache-Control', 'no-store');
      try {
        const run = async () => {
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
            if (action || method === 'PUT' || method === 'DELETE') {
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
            if (action) {
              const generation = entry.current;
              if (
                !generation?.guard.id ||
                live.kind !== 'found' ||
                !deps.authorizeReportPublication ||
                !runtime.bridge.reportArtifactOwner
              )
                return void res.status(403).json({
                  code: 'report_publication_forbidden',
                  error: 'Publication unavailable',
                });
              const { handlePublication, ReportPublicationPreflight } =
                await import('../../server/report-publish.js');
              let preflight = preflights.get(runtime);
              if (!preflight) {
                preflight = new ReportPublicationPreflight();
                preflights.set(runtime, preflight);
                const created = preflight;
                generation.guard.onClose?.(() => {
                  if (preflights.get(runtime) === created)
                    preflights.delete(runtime);
                });
              }
              const result = await handlePublication({
                req,
                res,
                action,
                service,
                id,
                clientId,
                runtime,
                workspaceGeneration: String(generation.generationId),
                guard: generation.guard,
                runtimeGeneration: generation.guard.id,
                authorize: deps.authorizeReportPublication,
                preflight,
                runShared: (operation) =>
                  deps.archiveCoordinator.runSharedMany([id], operation),
                assertCurrent() {
                  assertCurrent();
                  generation.guard.assertOpen();
                  const owner = workspaceRegistry.resolveLiveSessionOwner(id);
                  if (
                    owner.kind !== 'found' ||
                    owner.runtime !== runtime ||
                    deps.isStandaloneOwner(runtime, id)
                  )
                    throw new WorkspaceGenerationClosedError();
                },
              });
              if (!res.destroyed) res.status(result.status).json(result.body);
              return;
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
        };
        if (action) await run();
        else await deps.archiveCoordinator.runSharedMany([id], run);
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
  app.post(
    '/session/:id/report/prepare',
    mutate({ strict: true }),
    handler('POST', 'prepare'),
  );
  app.post(
    '/session/:id/report/publish',
    mutate({ strict: true }),
    handler('POST', 'publish'),
  );
}
