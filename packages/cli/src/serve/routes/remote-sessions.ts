/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import type { Application, Request, Response } from 'express';
import { hasStoredQwenHostSessionOwnership } from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import type {
  RemoteSessionTarget,
  RemoteSessionTargetKind,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import {
  encodeSessionTranscriptCursor,
  SESSION_TRANSCRIPT_MAX_LIMIT,
  SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
  SessionTranscriptReader,
  SessionTranscriptSnapshotUnavailableError,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type {
  RemoteSessionAccessMode,
  RemoteSessionCapabilities,
  RemoteSessionResolutionResponse,
} from '@qwen-code/sdk/daemon';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { replayTranscriptRecordPage } from '../../acp-integration/session/history-replay-page.js';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../../runtime/agent-session-source.js';
import {
  SessionArchivedError,
  SessionConflictError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  resolveWriterIdleBudgetMs,
  type SseAdmissionCaps,
} from '../daemon-status.js';
import { sendBridgeError } from '../server/error-response.js';
import { omitSkillDetailsForSdkSurface } from '../skill-details-redaction.js';
import { checkSseAdmission, countSseStream } from '../sse-occupancy.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { resolveWorkspaceEntryBySelector } from '../workspace-route-runtime.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { forceCloseSseResponse } from './sse-events.js';

const MAX_ID_LENGTH = 256;
const DEFAULT_TRANSCRIPT_LIMIT = 100;
const GENERATION_WATCH_INTERVAL_MS = 2_000;
const HEARTBEAT_INTERVAL_MS = 15_000;

export interface RemoteSessionRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  isPrimaryWorkspaceTrusted: () => boolean;
  admissionCaps?: SseAdmissionCaps;
  daemonLog?: DaemonLogger;
  writerIdleTimeoutMs?: number;
}

function isNonEmptyBoundedString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH
  );
}

function isTargetKind(value: unknown): value is RemoteSessionTargetKind {
  return (
    value === 'qwen-session' ||
    value === 'qwen-agent-session' ||
    value === 'adapter-session'
  );
}

function parseRemoteTargetBody(body: unknown): RemoteSessionTarget | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const raw = body as Record<string, unknown>;
  if (
    raw['version'] !== 1 ||
    !isTargetKind(raw['kind']) ||
    !isNonEmptyBoundedString(raw['workspaceId']) ||
    !isNonEmptyBoundedString(raw['program']) ||
    !isNonEmptyBoundedString(raw['nativeSessionId']) ||
    !isNonEmptyBoundedString(raw['workspaceGeneration']) ||
    (raw['ownerId'] !== undefined && !isNonEmptyBoundedString(raw['ownerId']))
  ) {
    return undefined;
  }
  return {
    version: 1,
    kind: raw['kind'],
    ...(raw['ownerId'] !== undefined ? { ownerId: raw['ownerId'] } : {}),
    workspaceId: raw['workspaceId'],
    program: raw['program'],
    nativeSessionId: raw['nativeSessionId'],
    workspaceGeneration: raw['workspaceGeneration'],
  };
}

interface ValidatedWorkspaceBinding {
  entry: WorkspaceEntry;
  runtime: WorkspaceRuntime;
  workspaceGeneration: string;
}

function resolveStrictWorkspaceBinding(
  deps: RemoteSessionRouteDeps,
  workspaceParam: string,
  expectedWorkspaceId: string | undefined,
  expectedGeneration: string,
  res: Response,
): ValidatedWorkspaceBinding | undefined {
  const entry = resolveWorkspaceEntryBySelector(
    deps.workspaceRegistry,
    workspaceParam,
  );
  if (!entry || entry.state === 'removed') {
    res.status(404).json({
      error: 'Workspace not found.',
      code: 'workspace_not_found',
    });
    return undefined;
  }
  if (entry.state === 'draining') {
    res.status(503).json({
      error: 'Workspace is draining.',
      code: 'draining',
    });
    return undefined;
  }
  if (
    entry.state !== 'active' ||
    !entry.current ||
    entry.current.guard.closed
  ) {
    res.status(503).json({
      error: 'Workspace runtime is not ready.',
      code: 'not_ready',
    });
    return undefined;
  }
  const runtime = entry.current.runtime;
  const trusted = entry.primary
    ? deps.isPrimaryWorkspaceTrusted()
    : runtime.trusted;
  if (!trusted) {
    res.status(403).json({
      error: 'Workspace is not trusted.',
      code: 'workspace_untrusted',
    });
    return undefined;
  }
  if (
    expectedWorkspaceId !== undefined &&
    entry.workspaceId !== expectedWorkspaceId
  ) {
    res.status(404).json({
      error: 'Workspace id does not match target.',
      code: 'workspace_not_found',
    });
    return undefined;
  }
  if (
    !entry.current.workspaceGeneration ||
    entry.current.workspaceGeneration !== expectedGeneration
  ) {
    res.status(409).json({
      error: 'Workspace runtime generation changed.',
      code: 'generation_mismatch',
    });
    return undefined;
  }
  return {
    entry,
    runtime,
    workspaceGeneration: entry.current.workspaceGeneration,
  };
}

interface SessionOwnershipCheck {
  ok: true;
  accessMode: RemoteSessionAccessMode;
  live: boolean;
  capabilities: RemoteSessionCapabilities;
}

interface SessionOwnershipError {
  ok: false;
  status: number;
  code: string;
  error: string;
}

async function verifySessionOwnership(
  runtime: WorkspaceRuntime,
  kind: RemoteSessionTargetKind,
  program: string,
  nativeSessionId: string,
): Promise<SessionOwnershipCheck | SessionOwnershipError> {
  if (kind === 'adapter-session') {
    return {
      ok: false,
      status: 422,
      code: 'unsupported_adapter',
      error: `Direct session view is not supported for adapter program "${program}".`,
    };
  }
  if (program !== 'qwen') {
    return {
      ok: false,
      status: 422,
      code: 'unsupported_adapter',
      error: `Direct session view is not supported for program "${program}".`,
    };
  }
  if (kind !== 'qwen-agent-session') {
    return {
      ok: false,
      status: 422,
      code: 'unsupported_session_kind',
      error: 'Direct session view only supports hidden Qwen agent sessions.',
    };
  }

  let live = false;
  let liveSourceType: string | undefined;
  try {
    const summary = runtime.bridge.getSessionSummary(nativeSessionId);
    live = true;
    liveSourceType = summary.sourceType;
  } catch (error) {
    if (!(error instanceof SessionNotFoundError)) {
      throw error;
    }
  }

  const hiddenOwned = live
    ? liveSourceType === AGENT_SESSION_SOURCE_TYPE ||
      liveSourceType === AGENT_HOST_SESSION_SOURCE_TYPE
    : await runWithWorkspaceRuntimeStorage(runtime, () =>
        hasStoredQwenHostSessionOwnership(
          runtime.workspaceCwd,
          nativeSessionId,
        ),
      );
  if (!hiddenOwned) {
    return {
      ok: false,
      status: 404,
      code: 'session_not_found',
      error: 'Hidden Qwen agent session ownership record was not found.',
    };
  }

  return {
    ok: true,
    accessMode: 'read-only',
    live,
    capabilities: {
      readTranscript: true,
      subscribeEvents: live,
      answerQuestion: false,
      approveTool: false,
      stopTurn: false,
      sendPrompt: false,
    },
  };
}

function parseLimitQuery(value: unknown): number {
  if (typeof value !== 'string' || !value.trim()) {
    return DEFAULT_TRANSCRIPT_LIMIT;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TRANSCRIPT_LIMIT;
  }
  return Math.min(parsed, SESSION_TRANSCRIPT_MAX_LIMIT);
}

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Selected-runtime and persisted-workspace routes for Phase 1 direct remote
 * session access. Mounted behind the daemon's standard bearer auth gate.
 */
export function registerRemoteSessionRoutes(
  app: Application,
  deps: RemoteSessionRouteDeps,
): void {
  app.post(
    '/workspaces/:workspace/remote-sessions/resolve',
    async (req: Request, res: Response) => {
      const target = parseRemoteTargetBody(req.body);
      if (!target) {
        res.status(400).json({
          error: 'Invalid remote session target payload.',
          code: 'invalid_target',
        });
        return;
      }
      const binding = resolveStrictWorkspaceBinding(
        deps,
        String(req.params['workspace']),
        target.workspaceId,
        target.workspaceGeneration,
        res,
      );
      if (!binding) return;

      try {
        const ownership = await verifySessionOwnership(
          binding.runtime,
          target.kind,
          target.program,
          target.nativeSessionId,
        );
        if (!ownership.ok) {
          res.status(ownership.status).json({
            error: ownership.error,
            code: ownership.code,
          });
          return;
        }
        const response: RemoteSessionResolutionResponse = {
          target,
          workspaceCwd: binding.runtime.workspaceCwd,
          accessMode: ownership.accessMode,
          live: ownership.live,
          capabilities: ownership.capabilities,
        };
        res.status(200).set('Cache-Control', 'no-store').json(response);
      } catch (error) {
        res.status(500).json({
          error:
            error instanceof Error
              ? error.message
              : 'Failed to resolve remote session.',
          code: 'internal_error',
        });
      }
    },
  );

  app.get(
    '/workspaces/:workspace/remote-sessions/:id/transcript',
    async (req: Request, res: Response) => {
      const sessionId = String(req.params['id'] ?? '');
      const generation = queryString(req, 'workspaceGeneration');
      const kindRaw = queryString(req, 'kind');
      const program = queryString(req, 'program') ?? 'qwen';
      if (
        !isNonEmptyBoundedString(sessionId) ||
        !isNonEmptyBoundedString(generation) ||
        !isTargetKind(kindRaw)
      ) {
        res.status(400).json({
          error: 'Missing or invalid remote session query parameters.',
          code: 'invalid_target',
        });
        return;
      }
      const binding = resolveStrictWorkspaceBinding(
        deps,
        String(req.params['workspace']),
        undefined,
        generation,
        res,
      );
      if (!binding) return;

      try {
        const ownership = await verifySessionOwnership(
          binding.runtime,
          kindRaw,
          program,
          sessionId,
        );
        if (!ownership.ok) {
          res.status(ownership.status).json({
            error: ownership.error,
            code: ownership.code,
          });
          return;
        }

        // A dangling tool call is finalized unless a prompt is running, the
        // same rule the daemon's own transcript route uses; `ownership.live`
        // only says the summary read succeeded, so a live-but-idle session
        // would replay an abandoned call as still running.
        const readActivePrompt = (): boolean => {
          if (!ownership.live) return false;
          try {
            return binding.runtime.bridge.getSessionSummary(sessionId)
              .hasActivePrompt;
          } catch (error) {
            if (error instanceof SessionNotFoundError) return false;
            throw error;
          }
        };
        const activePromptBeforeRead = readActivePrompt();
        // Watermark captured BEFORE the page read: the client resumes the SSE
        // stream from here, so frames published between this snapshot and the
        // subscribe are replayed instead of lost.
        const resumeWatermark = ownership.live
          ? (() => {
              try {
                return binding.runtime.bridge.getSessionLastEventId(sessionId);
              } catch (error) {
                if (error instanceof SessionNotFoundError) return undefined;
                throw error;
              }
            })()
          : undefined;
        const limit = parseLimitQuery(req.query['limit']);
        const cursor = queryString(req, 'cursor');
        const page = await runWithWorkspaceRuntimeStorage(
          binding.runtime,
          async () => {
            if (ownership.live && cursor === undefined) {
              try {
                await binding.runtime.bridge.flushSessionTranscript?.(
                  sessionId,
                );
              } catch (error) {
                if (!(error instanceof SessionNotFoundError)) {
                  throw error;
                }
              }
            }
            const reader = new SessionTranscriptReader(
              binding.runtime.workspaceCwd,
            );
            try {
              const records = await reader.readPage(sessionId, {
                limit,
                ...(cursor !== undefined
                  ? { cursor }
                  : { direction: 'backward' }),
                maxBytes: SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
              });
              if (
                records.records.some((record) => record.sessionId !== sessionId)
              ) {
                throw new SessionTranscriptSnapshotUnavailableError(sessionId);
              }
              const activePromptAfterRead = readActivePrompt();
              const replay = await replayTranscriptRecordPage({
                sessionId,
                page: records,
                finalizeDangling:
                  !activePromptBeforeRead && !activePromptAfterRead,
                encodeCursor: (state) =>
                  encodeSessionTranscriptCursor(
                    state,
                    binding.runtime.workspaceCwd,
                  ),
              });
              const { updates, ...metadata } = replay;
              return {
                ...metadata,
                events: updates.map((data) =>
                  omitSkillDetailsForSdkSurface({
                    v: 1,
                    type: 'session_update',
                    data,
                  }),
                ),
              };
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                if (cursor !== undefined) {
                  throw new SessionTranscriptSnapshotUnavailableError(
                    sessionId,
                  );
                }
                const service = createWorkspaceRuntimeSessionService(
                  binding.runtime,
                );
                const location = await service.getSessionLocation(sessionId);
                if (location === 'archived')
                  throw new SessionArchivedError(sessionId);
                if (location === 'conflict')
                  throw new SessionConflictError(sessionId);
                if (ownership.live) return { events: [], hasMore: false };
                throw new SessionNotFoundError(sessionId);
              }
              throw error;
            }
          },
        );
        res
          .status(200)
          .set('Cache-Control', 'no-store')
          .json({
            ...page,
            sessionId,
            accessMode: ownership.accessMode,
            live: ownership.live,
            ...(resumeWatermark !== undefined
              ? { lastEventId: resumeWatermark }
              : {}),
          });
      } catch (error) {
        sendBridgeError(
          res,
          error,
          {
            route: 'GET /workspaces/:workspace/remote-sessions/:id/transcript',
            sessionId,
          },
          deps.daemonLog,
        );
      }
    },
  );

  app.get(
    '/workspaces/:workspace/remote-sessions/:id/events',
    async (req: Request, res: Response) => {
      const sessionId = String(req.params['id'] ?? '');
      const generation = queryString(req, 'workspaceGeneration');
      const kindRaw = queryString(req, 'kind');
      const program = queryString(req, 'program') ?? 'qwen';
      if (
        !isNonEmptyBoundedString(sessionId) ||
        !isNonEmptyBoundedString(generation) ||
        !isTargetKind(kindRaw)
      ) {
        res.status(400).json({
          error: 'Missing or invalid remote session query parameters.',
          code: 'invalid_target',
        });
        return;
      }
      const binding = resolveStrictWorkspaceBinding(
        deps,
        String(req.params['workspace']),
        undefined,
        generation,
        res,
      );
      if (!binding) return;

      let ownership: SessionOwnershipCheck | SessionOwnershipError;
      try {
        ownership = await verifySessionOwnership(
          binding.runtime,
          kindRaw,
          program,
          sessionId,
        );
      } catch (error) {
        res.status(500).json({
          error:
            error instanceof Error
              ? error.message
              : 'Failed to verify remote session ownership.',
          code: 'internal_error',
        });
        return;
      }
      if (!ownership.ok) {
        res.status(ownership.status).json({
          error: ownership.error,
          code: ownership.code,
        });
        return;
      }
      if (!ownership.live) {
        res.status(404).json({
          error: 'Session is not currently live.',
          code: 'session_not_live',
        });
        return;
      }

      if (
        !checkSseAdmission({
          surface: 'restEvents',
          req,
          res,
          caps: deps.admissionCaps,
          daemonLog: deps.daemonLog,
          logContext: { sessionId },
        })
      )
        return;

      const abort = new AbortController();
      const lastEventIdHeader = req.header('last-event-id');
      const lastEventIdRaw =
        lastEventIdHeader ?? queryString(req, 'lastEventId');
      const lastEventId =
        lastEventIdRaw !== undefined && /^\d+$/.test(lastEventIdRaw)
          ? Number.parseInt(lastEventIdRaw, 10)
          : undefined;
      const snapshot = req.query['snapshot'] === '1';

      let iter: AsyncIterator<BridgeEvent>;
      try {
        const iterable = binding.runtime.bridge.subscribeEvents(sessionId, {
          signal: abort.signal,
          ...(lastEventId !== undefined ? { lastEventId } : {}),
          ...(snapshot ? { snapshot: true } : {}),
        });
        iter = iterable[Symbol.asyncIterator]();
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          res.status(404).json({
            error: 'Session is not currently live.',
            code: 'session_not_live',
          });
          return;
        }
        res.status(500).json({
          error:
            error instanceof Error
              ? error.message
              : 'Failed to subscribe to remote session events.',
          code: 'internal_error',
        });
        return;
      }

      const releaseSseCount = countSseStream('restEvents', req, res);
      const writerIdleBudgetMs = resolveWriterIdleBudgetMs(
        deps.writerIdleTimeoutMs,
      );
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');

      let closed = false;
      const closeStream = (staleReason?: string) => {
        if (closed) return;
        closed = true;
        clearInterval(generationTimer);
        clearInterval(heartbeatTimer);
        releaseSseCount();
        abort.abort();
        if (res.destroyed || res.writableEnded) return;
        try {
          if (staleReason) {
            res.write(
              `event: remote_session_stale\ndata: ${JSON.stringify({ reason: staleReason })}\n\n`,
            );
          }
          res.end();
        } catch {
          // Socket torn down mid-flush; the abort above already released the
          // bridge subscription.
        }
      };

      const isGenerationStale = (): string | undefined => {
        if (binding.entry.state === 'draining') return 'draining';
        if (binding.entry.state === 'removed') return 'removed';
        if (
          binding.entry.state !== 'active' ||
          !binding.entry.current ||
          binding.entry.current.guard.closed ||
          binding.entry.current.workspaceGeneration !==
            binding.workspaceGeneration
        ) {
          return 'generation_changed';
        }
        const trusted = binding.entry.primary
          ? deps.isPrimaryWorkspaceTrusted()
          : binding.entry.current.runtime.trusted;
        if (!trusted) return 'workspace_untrusted';
        return undefined;
      };

      const generationTimer = setInterval(() => {
        const staleReason = isGenerationStale();
        if (staleReason) {
          closeStream(staleReason);
        }
      }, GENERATION_WATCH_INTERVAL_MS);
      generationTimer.unref?.();

      const writeFrame = async (frame: string): Promise<void> => {
        if (closed || res.destroyed || res.writableEnded || res.write(frame)) {
          return;
        }
        const timer =
          writerIdleBudgetMs > 0
            ? setTimeout(() => forceCloseSseResponse(res), writerIdleBudgetMs)
            : undefined;
        timer?.unref();
        try {
          await once(res, 'drain', { signal: abort.signal });
        } finally {
          clearTimeout(timer);
        }
      };
      const heartbeatTimer = setInterval(() => {
        if (!res.writableNeedDrain) {
          void writeFrame(': heartbeat\n\n').catch(() => closeStream());
        }
      }, HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref();

      res.once('close', () => {
        closeStream();
      });
      if (res.destroyed) closeStream();

      try {
        res.flushHeaders?.();
        while (!closed) {
          const next = await iter.next();
          if (next.done || closed) break;
          const staleReason = isGenerationStale();
          if (staleReason) {
            closeStream(staleReason);
            break;
          }
          const ev = omitSkillDetailsForSdkSurface(next.value);
          const id = typeof ev.id === 'number' ? `id: ${ev.id}\n` : '';
          await writeFrame(`${id}data: ${JSON.stringify(ev)}\n\n`);
        }
      } catch {
        // Abort / teardown ends the stream cleanly.
      } finally {
        closeStream();
        await iter.return?.().catch(() => undefined);
      }
    },
  );
}
