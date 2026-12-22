/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync } from 'node:fs';
import * as path from 'node:path';
import type { Application, RequestHandler, Response } from 'express';
import { HistoryAttachmentUnsafeError } from '@qwen-code/acp-bridge/sessionAttachments';
import {
  assertSessionArchiveReadIdentity,
  readSessionArchiveGeneration,
} from '@qwen-code/qwen-code-core/services/session-archive-write-fence.js';
import { SessionTranscriptChangedError } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  SessionConflictError,
  SessionNotFoundError,
} from '../../acp-session-bridge.js';
import type { DaemonLogger } from '../../daemon-logger.js';
import {
  UntrustedHistoryError,
  verifyHistorySession,
  type PersistedWorkspaceHistory,
} from '../../persisted-workspace-history.js';
import { requireSessionId } from '../../server/request-helpers.js';
import {
  readPersistedWorkspaceArtifactLibrary,
  removeWorkspaceLibraryArtifact,
} from '../../server/session-artifact-library.js';
import type { WorkspaceArtifactCache } from '../../server/workspace-artifact-cache.js';
import {
  WORKSPACE_SESSION_READ_SUFFIX,
  readWorkspaceSessionResource,
  sendWorkspaceSessionAttachmentResponse,
  type WorkspaceSessionReadOp,
} from '../../server/workspace-session-context.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../../workspace-registry.js';
import {
  sendDaemonDrainingError,
  sendUntrustedWorkspaceResponse,
  sendWorkspaceMismatch,
  sendWorkspaceRuntimeUnavailable,
} from '../../workspace-route-runtime.js';
import { runWithWorkspaceRuntimeStorage } from '../../workspace-runtime-storage.js';
import {
  sendAmbiguousSessionOwnerResponse,
  sendSessionWorkspaceConflictResponse,
} from '../session-routing-errors.js';
import type { SessionTranscriptRouteDeps } from './transcript-routes.js';

interface ResourceRouteDeps
  extends Pick<
    SessionTranscriptRouteDeps,
    | 'resolveHistory'
    | 'resolveQualifiedSessionRuntime'
    | 'captureRuntimeGenerationAssertion'
    | 'archiveCoordinator'
    | 'mutate'
    | 'sendBridgeError'
  > {
  workspaceRegistry: WorkspaceRegistry;
  daemonLog?: DaemonLogger;
  sessionArtifactsPersistenceAvailable?: boolean;
  artifactCache(runtime: WorkspaceRuntime): WorkspaceArtifactCache;
  invalidateArtifactCache(runtime: WorkspaceRuntime, id: string): void;
  runOwnerRuntimeActivity<T>(
    runtime: WorkspaceRuntime,
    run: () => Promise<T>,
  ): Promise<T>;
  sendArtifactValidationError(res: Response, error: unknown): boolean;
}

async function readHistoryResource(
  source: PersistedWorkspaceHistory,
  sessionId: string,
  operation: 'read' | WorkspaceSessionReadOp,
  attachmentId: string | undefined,
  res: Response,
  registry: WorkspaceRegistry,
) {
  const current = async () => {
    try {
      return await source.assertCurrent(sessionId);
    } catch (error) {
      if (error instanceof SessionConflictError) throw error;
      if (sendDaemonDrainingError(res, error)) return;
      if (error instanceof UntrustedHistoryError)
        sendUntrustedWorkspaceResponse(res);
      else sendWorkspaceMismatch(res, registry);
      return;
    }
  };
  const selected = await current();
  if (res.headersSent) return;
  if (!selected) throw new SessionNotFoundError(sessionId);
  const { storedId, state } = selected;
  // Archive generations always live beside the active transcript.
  const active = path.join(source.chats, storedId + '.jsonl');
  const generation = readSessionArchiveGeneration(active);
  const { file, identity } = await verifyHistorySession(
    source,
    storedId,
    state,
  );
  const before = lstatSync(file, { bigint: true });
  let result;
  if (operation === 'read') {
    const library = await readPersistedWorkspaceArtifactLibrary(
      source,
      storedId,
    );
    result = { ...library, sessionId };
  } else {
    result = await readWorkspaceSessionResource(
      operation,
      source,
      sessionId,
      false,
      attachmentId,
    );
  }
  const latest = await current();
  if (res.headersSent) return;
  const after = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (
    latest?.storedId !== storedId ||
    latest.state !== state ||
    !after?.isFile() ||
    after.nlink !== 1n ||
    before.ctimeNs !== after.ctimeNs ||
    readSessionArchiveGeneration(active) !== generation
  ) {
    throw new SessionTranscriptChangedError();
  }
  assertSessionArchiveReadIdentity(file, identity, true);
  return result;
}

export function registerWorkspaceResourceRoutes(
  app: Application,
  deps: ResourceRouteDeps,
): void {
  const {
    archiveCoordinator,
    workspaceRegistry,
    daemonLog,
    mutate,
    sendBridgeError,
    sendArtifactValidationError,
    resolveQualifiedSessionRuntime,
    captureRuntimeGenerationAssertion,
    runOwnerRuntimeActivity,
    artifactCache,
  } = deps;
  // Persisted workspace management neither borrows a session client identity
  // nor loads cold sessions.
  for (const operation of [
    'read',
    'remove',
    'context',
    'goal',
    'attachments',
    'attachment',
  ] as const) {
    const isArtifactOp = operation === 'read' || operation === 'remove';
    const route =
      '/workspaces/:workspace/session/:id' +
      (isArtifactOp
        ? '/artifact-library' + (operation === 'remove' ? '/:artifactId' : '')
        : WORKSPACE_SESSION_READ_SUFFIX[operation]);
    const handler: RequestHandler = async (req, res) => {
      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      const attachmentId =
        operation === 'attachment' ? req.params['attachmentId'] : undefined;
      if (operation === 'attachment' && !attachmentId) {
        res.status(400).json({ error: '`attachmentId` is required' });
        return;
      }
      if (isArtifactOp && deps.sessionArtifactsPersistenceAvailable === false) {
        res.status(409).json({
          code: 'artifact_library_unavailable',
          error: 'Artifact persistence is unavailable',
        });
        return;
      }
      try {
        const ownerFor = (
          runtime: WorkspaceRuntime | PersistedWorkspaceHistory,
        ) => {
          const liveOwner =
            workspaceRegistry.resolveLiveSessionOwner(sessionId);
          if (liveOwner.kind === 'unavailable') {
            sendWorkspaceRuntimeUnavailable(res);
            return undefined;
          }
          if (liveOwner.kind === 'ambiguous') {
            sendAmbiguousSessionOwnerResponse(
              res,
              route,
              sessionId,
              liveOwner.runtimes,
              daemonLog,
            );
            return undefined;
          }
          if (liveOwner.kind === 'found' && liveOwner.runtime !== runtime) {
            sendSessionWorkspaceConflictResponse(
              res,
              route,
              sessionId,
              runtime,
              liveOwner.runtime,
              daemonLog,
              'bridge' in runtime,
            );
            return undefined;
          }
          return liveOwner;
        };
        if (req.method === 'GET' && operation !== 'remove') {
          const history = await deps.resolveHistory?.(
            req.params['workspace'] ?? '',
            res,
          );
          if (history === null) return;
          if (history) {
            await archiveCoordinator.runSharedMany([sessionId], async () => {
              if (!ownerFor(history)) return;
              const result = await runWithWorkspaceRuntimeStorage(history, () =>
                runWithoutDebugLogSession(() =>
                  readHistoryResource(
                    history,
                    sessionId,
                    operation,
                    attachmentId,
                    res,
                    workspaceRegistry,
                  ),
                ),
              );
              if (!result || !ownerFor(history)) return;
              if (operation === 'attachment') {
                sendWorkspaceSessionAttachmentResponse(res, result);
                return;
              }
              res.status(200).set('Cache-Control', 'no-store').json(result);
            });
            return;
          }
        }
        const runtime = await resolveQualifiedSessionRuntime(
          req,
          res,
          route,
          [sessionId],
          'any',
        );
        if (!runtime) return;
        const assertOpen = captureRuntimeGenerationAssertion(runtime);
        const run = async () => {
          assertOpen?.();
          const liveOwner = ownerFor(runtime);
          if (!liveOwner) return;
          if (operation === 'remove')
            deps.invalidateArtifactCache(runtime, sessionId);
          const result = await runWithWorkspaceRuntimeStorage(
            runtime,
            async () => {
              if (operation === 'read')
                return artifactCache(runtime).read(sessionId);
              if (operation === 'remove') {
                return removeWorkspaceLibraryArtifact(
                  runtime,
                  sessionId,
                  req.params['artifactId']!,
                  () => assertOpen?.(),
                );
              }
              return readWorkspaceSessionResource(
                operation,
                runtime,
                sessionId,
                liveOwner.kind === 'found',
                attachmentId,
              );
            },
          );
          assertOpen?.();
          return result;
        };
        const result = await runOwnerRuntimeActivity(runtime, () =>
          operation === 'remove'
            ? archiveCoordinator.runExclusiveMany([sessionId], run)
            : archiveCoordinator.runSharedMany([sessionId], run),
        );
        if (!result) return;
        if (operation === 'attachment') {
          sendWorkspaceSessionAttachmentResponse(res, result);
          return;
        }
        res.status(200).set('Cache-Control', 'no-store').json(result);
      } catch (error) {
        if (error instanceof HistoryAttachmentUnsafeError) {
          res.status(409).json({
            error: error.message,
            code: 'session_storage_conflict',
            sessionId,
          });
          return;
        }
        if (isArtifactOp && sendArtifactValidationError(res, error)) return;
        sendBridgeError(res, error, { route, sessionId });
      }
    };
    if (operation === 'remove')
      app.delete(route, mutate({ strict: true }), handler);
    else app.get(route, handler);
  }
}
