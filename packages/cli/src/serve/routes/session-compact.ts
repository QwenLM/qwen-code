/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import type { Application, Request, RequestHandler, Response } from 'express';
import {
  compactSessionTranscript,
  type SessionTranscriptCompactResult,
} from '@qwen-code/qwen-code-core/services/session-transcript-compactor.js';
import {
  isValidSessionId,
  normalizeSessionIdForLookup,
} from '@qwen-code/serve/support/config/session-id.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type { SendBridgeError } from '../server/error-response.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import { setDaemonTelemetryWorkspace } from '../server/telemetry.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  isGenerationClosedError,
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceEntryBySelectorAsync,
  resolveWorkspaceRuntimeFromParamAsync,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
  sendWorkspaceMismatch,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import {
  sendAmbiguousSessionOwnerResponse,
  sendSessionWorkspaceConflictResponse,
} from './session-routing-errors.js';
import { captureRuntimeGenerationAssertion } from './runtime-generation-assertion.js';

export interface SessionCompactRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  mutate: (options?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  daemonLog?: DaemonLogger;
}

function sendInvalidSessionId(res: Response): void {
  res.status(400).json({
    error: '`sessionId` must be a valid session id',
    code: 'invalid_session_id',
  });
}

function resolveSessionIdParam(req: Request, res: Response): string | null {
  const raw = req.params['id'] ?? '';
  const sessionId = normalizeSessionIdForLookup(raw);
  if (!sessionId || !isValidSessionId(sessionId)) {
    sendInvalidSessionId(res);
    return null;
  }
  return sessionId;
}

function sendSessionBusy(res: Response, sessionId: string): void {
  res.status(409).json({
    error: `Session ${sessionId} is live or its transcript writer is busy; close it before compacting`,
    code: 'session_busy',
    sessionId,
  });
}

function sendSessionNotFound(res: Response, sessionId: string): void {
  res.status(404).json({
    error: `No session with id "${sessionId}"`,
    code: 'session_not_found',
    sessionId,
  });
}

function compactResponseBody(
  sessionId: string,
  result: SessionTranscriptCompactResult,
): Record<string, unknown> {
  return {
    v: 1,
    sessionId,
    status: result.status,
    beforeBytes: result.beforeBytes,
    afterBytes: result.afterBytes,
    savedBytes: result.savedBytes,
    removedRecords: result.removedRecords,
    rewiredParentUuids: result.rewiredParentUuids,
    migratedAttributionSidecar: result.migratedAttributionSidecar,
  };
}

/** Reads `dryRun`, answering 400 for a present non-boolean value (fail closed). */
function readDryRun(req: Request, res: Response): boolean | undefined {
  const body: unknown = req.body;
  if (typeof body !== 'object' || body === null) return false;
  const dryRun = (body as { dryRun?: unknown })['dryRun'];
  if (dryRun === undefined) return false;
  if (typeof dryRun !== 'boolean') {
    res.status(400).json({
      error: '`dryRun` must be a boolean.',
      code: 'invalid_dry_run',
    });
    return undefined;
  }
  return dryRun;
}

/** The workspace selector a legacy `/session/:id/compact` caller may supply. */
function workspaceSelector(req: Request): string | undefined {
  const body: unknown = req.body;
  const fromBody =
    typeof body === 'object' && body !== null
      ? (body as { workspace?: unknown; cwd?: unknown })
      : {};
  for (const candidate of [
    fromBody.workspace,
    fromBody.cwd,
    req.query['workspace'],
  ]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return undefined;
}

/**
 * Registers lossless transcript compaction:
 * - `POST /session/:id/compact` (`persisted-workspace`; an explicit workspace
 *   selector is honored, otherwise the persisted owner is resolved across
 *   managed runtimes — never the primary runtime by default)
 * - `POST /workspaces/:workspace/session/:id/compact` (`persisted-workspace`;
 *   unknown/untrusted/draining/removed follow the shared workspace failure
 *   semantics and never fall back to primary)
 */
export function registerSessionCompactRoutes(
  app: Application,
  deps: SessionCompactRouteDeps,
): void {
  const {
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    daemonLog,
  } = deps;

  const isLiveSession = (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): boolean => {
    try {
      runtime.bridge.getSessionSummary(sessionId);
      return true;
    } catch (err) {
      if (err instanceof SessionNotFoundError) return false;
      throw err;
    }
  };

  const executeCompact = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
    dryRun: boolean,
    res: Response,
    route: string,
  ): Promise<void> => {
    const assertCurrent = captureRuntimeGenerationAssertion(
      workspaceRegistry,
      runtime,
    );
    try {
      await archiveCoordinator.runSharedMany([sessionId], async () => {
        assertCurrent?.();
        if (isLiveSession(runtime, sessionId)) {
          sendSessionBusy(res, sessionId);
          return;
        }
        const service = createWorkspaceRuntimeSessionService(runtime);
        const location = await runWithWorkspaceRuntimeStorage(runtime, () =>
          service.getSessionLocation(sessionId),
        );
        assertCurrent?.();
        if (location === 'conflict') {
          sendSessionBusy(res, sessionId);
          return;
        }
        if (location !== 'active' && location !== 'archived') {
          sendSessionNotFound(res, sessionId);
          return;
        }
        const filePath = join(
          service.getChatsDirForArchiveState(location),
          `${sessionId}.jsonl`,
        );
        const result = await compactSessionTranscript({
          filePath,
          sessionId,
          runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          processKind: 'daemon',
          ...(dryRun ? { dryRun: true } : {}),
          onWarning: (message) =>
            daemonLog?.warn(message, { route, sessionId }),
        });
        assertCurrent?.();
        if (res.writableEnded) return;
        if (result.status === 'busy') {
          sendSessionBusy(res, sessionId);
          return;
        }
        if (result.status === 'not_found') {
          sendSessionNotFound(res, sessionId);
          return;
        }
        if (result.status === 'unsafe') {
          res.status(422).json({
            error: `Transcript ${sessionId} cannot be compacted losslessly`,
            code: 'transcript_compact_unsafe',
            sessionId,
          });
          return;
        }
        res.status(200).json(compactResponseBody(sessionId, result));
      });
    } catch (err) {
      if (res.writableEnded) return;
      if (isGenerationClosedError(err)) {
        sendGenerationClosedError(res, err);
        return;
      }
      sendBridgeError(res, err, { route, sessionId });
    }
  };

  /**
   * `persisted-workspace` resolution for the legacy route: an explicit selector
   * wins, otherwise the live owner, otherwise the unique managed runtime whose
   * persisted storage holds the session. Never the primary runtime by default.
   * Returns undefined once a failure response has been sent.
   */
  const resolveLegacyRuntime = async (
    req: Request,
    res: Response,
    sessionId: string,
    route: string,
  ): Promise<WorkspaceRuntime | undefined> => {
    const selector = workspaceSelector(req);
    let runtime: WorkspaceRuntime | undefined;
    if (selector !== undefined) {
      const entry = await resolveWorkspaceEntryBySelectorAsync(
        workspaceRegistry,
        selector,
      );
      if (!entry) {
        sendWorkspaceMismatch(res, workspaceRegistry);
        return undefined;
      }
      runtime = entry.state === 'active' ? entry.current?.runtime : undefined;
      if (!runtime) {
        sendWorkspaceRuntimeUnavailable(res, entry);
        return undefined;
      }
    } else {
      const liveOwner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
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
      if (liveOwner.kind === 'found') {
        runtime = liveOwner.runtime;
      } else {
        const owners: WorkspaceRuntime[] = [];
        let unavailableEntry: WorkspaceEntry | undefined;
        for (const entry of workspaceRegistry.listEntries()) {
          const candidate = entry.current?.runtime;
          if (!candidate) continue;
          const location = await runWithWorkspaceRuntimeStorage(candidate, () =>
            createWorkspaceRuntimeSessionService(candidate).getSessionLocation(
              sessionId,
            ),
          );
          if (location !== 'active' && location !== 'archived') continue;
          if (entry.state !== 'active') {
            unavailableEntry ??= entry;
            continue;
          }
          owners.push(candidate);
        }
        if (owners.length > 1) {
          sendAmbiguousSessionOwnerResponse(
            res,
            route,
            sessionId,
            owners,
            daemonLog,
          );
          return undefined;
        }
        if (owners.length === 0 && unavailableEntry) {
          sendWorkspaceRuntimeUnavailable(res, unavailableEntry);
          return undefined;
        }
        runtime = owners[0];
      }
    }
    if (!runtime) {
      sendSessionNotFound(res, sessionId);
      return undefined;
    }
    if (!runtime.primary && !runtime.trusted) {
      sendUntrustedWorkspaceResponse(res, {
        sessionId,
        workspaceCwd: runtime.workspaceCwd,
        workspaceId: runtime.workspaceId,
      });
      return undefined;
    }
    return runtime;
  };

  app.post(
    '/session/:id/compact',
    mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /session/:id/compact';
      const sessionId = resolveSessionIdParam(req, res);
      if (!sessionId) return;
      const dryRun = readDryRun(req, res);
      if (dryRun === undefined) return;
      try {
        const runtime = await resolveLegacyRuntime(req, res, sessionId, route);
        if (!runtime) return;
        setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
        await executeCompact(runtime, sessionId, dryRun, res, route);
      } catch (err) {
        if (res.writableEnded) return;
        if (isGenerationClosedError(err)) {
          sendGenerationClosedError(res, err);
          return;
        }
        sendBridgeError(res, err, { route, sessionId });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/session/:id/compact',
    mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/session/:id/compact';
      const sessionId = resolveSessionIdParam(req, res);
      if (!sessionId) return;
      const runtime = await resolveWorkspaceRuntimeFromParamAsync(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);

      const liveOwner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
      if (liveOwner.kind === 'unavailable') {
        sendWorkspaceRuntimeUnavailable(res);
        return;
      }
      if (liveOwner.kind === 'ambiguous') {
        sendAmbiguousSessionOwnerResponse(
          res,
          route,
          sessionId,
          liveOwner.runtimes,
          daemonLog,
        );
        return;
      }
      if (
        liveOwner.kind === 'found' &&
        liveOwner.runtime.workspaceId !== runtime.workspaceId
      ) {
        sendSessionWorkspaceConflictResponse(
          res,
          route,
          sessionId,
          runtime,
          liveOwner.runtime,
          daemonLog,
        );
        return;
      }
      const dryRun = readDryRun(req, res);
      if (dryRun === undefined) return;
      await executeCompact(runtime, sessionId, dryRun, res, route);
    },
  );
}
