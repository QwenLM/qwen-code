/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import { z } from 'zod';
import { appendPromptLedgerRecoveryDismissed } from '@qwen-code/acp-bridge/promptLedger';
import { addDaemonRequestAttribute } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import { isHiddenCatalogSource } from '@qwen-code/serve/support/runtime/agent-session-source.js';
import { normalizeSessionIdForLookup } from '@qwen-code/serve/support/config/session-id.js';
import {
  SessionArchivingError,
  SessionConflictError,
} from '../acp-session-bridge.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { notifyRestartRecoveryLedgerChanged } from '../restart-recovery-cache.js';
import { readRestartRecoveryState } from '../restart-recovery-scan.js';
import { errorMessage } from '../server/error-response.js';
import {
  DaemonDrainingError,
  resolveSessionIdForRestore,
  type SessionArchiveCoordinator,
} from '../server/session-archive.js';
import { parseVirtualSubagentSessionId } from '../virtual-subagent-sessions.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  captureWorkspaceEntryCurrency,
  isGenerationClosedError,
  MAX_SELECTOR_CHARS,
  resolveWorkspaceEntryBySelector,
} from '../workspace-route-runtime.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';

const SESSION_FILE_ID_PATTERN = /^[0-9a-fA-F-]{32,36}$/;

const restartRecoveryDismissRequest = z
  .object({
    sessions: z
      .array(
        z
          .object({
            workspace: z.string().min(1).max(MAX_SELECTOR_CHARS),
            sessionId: z.string().min(1).max(256),
          })
          .strict(),
      )
      .min(1)
      .max(10),
  })
  .strict();

export interface RegisterRestartRecoveryDismissRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  mutate: (options?: { strict?: boolean }) => RequestHandler;
  daemonLog?: DaemonLogger;
  isSessionNotFoundError: (error: unknown) => boolean;
  logSessionRoutingFailure: (
    route: string,
    resolutionKind: string,
    details?: Record<string, unknown>,
  ) => void;
  inspectRestartRecoverySession: (
    runtime: WorkspaceRuntime,
    sessionService: ReturnType<typeof createWorkspaceRuntimeSessionService>,
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<{
    loaded: boolean;
    sourceTypes: string[];
    sourceUnknown: boolean;
  }>;
}

/**
 * Registers `POST /sessions/recovery/dismiss`.
 *
 * Route ownership: process-global batch envelope resolving each member solely
 * through its requested workspace selector, enforcing workspace trust, current
 * runtime generation, archive shared coordination, hidden-session refusal, and
 * live active-prompt refusal without ever loading the transcript or falling
 * back to the primary runtime.
 */
export function registerRestartRecoveryDismissRoute(
  app: Application,
  deps: RegisterRestartRecoveryDismissRouteDeps,
): void {
  const {
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    daemonLog,
    isSessionNotFoundError,
    logSessionRoutingFailure,
    inspectRestartRecoverySession,
  } = deps;

  const isLiveSessionActive = (
    runtime: WorkspaceRuntime,
    sessionIds: readonly string[],
  ): boolean => {
    for (const sessionId of sessionIds) {
      try {
        const summary = runtime.bridge.getSessionSummary(sessionId);
        if (summary.hasActivePrompt || (summary.pendingPromptCount ?? 0) > 0) {
          return true;
        }
      } catch (error) {
        if (!isSessionNotFoundError(error)) throw error;
      }
    }
    return false;
  };

  app.post(
    '/sessions/recovery/dismiss',
    mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /sessions/recovery/dismiss';
      const parsed = restartRecoveryDismissRequest.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          code: 'invalid_restart_recovery_dismiss_request',
          error: 'Invalid restart recovery dismiss request.',
        });
        return;
      }

      const controller = new AbortController();
      const abort = () => controller.abort();
      const onClose = () => {
        if (!res.writableEnded) abort();
      };
      req.once('aborted', abort);
      res.once('close', onClose);
      if (req.aborted || res.destroyed) abort();

      const dismissOne = async (requested: {
        workspace: string;
        sessionId: string;
      }): Promise<Record<string, unknown>> => {
        const base = {
          workspace: requested.workspace,
          sessionId: requested.sessionId,
        };
        const entry = resolveWorkspaceEntryBySelector(
          workspaceRegistry,
          requested.workspace,
        );
        if (!entry) {
          return { ...base, status: 'error', code: 'workspace_not_found' };
        }
        const { generation, isCurrent } = captureWorkspaceEntryCurrency(
          workspaceRegistry,
          entry,
        );
        if (!generation || !isCurrent()) {
          return {
            ...base,
            status: 'error',
            code: 'workspace_runtime_unavailable',
          };
        }
        const runtime = generation.runtime;
        if (!runtime.trusted) {
          logSessionRoutingFailure(route, 'untrusted_workspace', {
            workspaceId: runtime.workspaceId,
            workspaceCwd: runtime.workspaceCwd,
          });
          return { ...base, status: 'error', code: 'untrusted_workspace' };
        }
        if (parseVirtualSubagentSessionId(requested.sessionId)) {
          return {
            ...base,
            status: 'rejected',
            code: 'virtual_subagent',
          };
        }
        // The ledger path is derived from this value; reject anything that is
        // not a persisted session id before touching the filesystem.
        if (!SESSION_FILE_ID_PATTERN.test(requested.sessionId)) {
          return {
            ...base,
            status: 'rejected',
            code: 'invalid_session_id',
          };
        }

        const dismissLocked = async (): Promise<Record<string, unknown>> => {
          if (!isCurrent()) {
            return {
              ...base,
              status: 'error',
              code: 'workspace_runtime_unavailable',
            };
          }
          const sessionService = createWorkspaceRuntimeSessionService(runtime);
          let storedSessionId: string | undefined;
          try {
            storedSessionId = await resolveSessionIdForRestore(
              sessionService,
              requested.sessionId,
            );
          } catch (error) {
            if (controller.signal.aborted) throw error;
            if (error instanceof SessionConflictError) {
              return {
                ...base,
                status: 'rejected',
                code: 'invalid_session_id',
              };
            }
            throw error;
          }
          controller.signal.throwIfAborted();
          if (!isCurrent()) {
            return {
              ...base,
              status: 'error',
              code: 'workspace_runtime_unavailable',
            };
          }
          const normalizedSessionId = normalizeSessionIdForLookup(
            requested.sessionId,
          );
          const resolvedSessionId = storedSessionId ?? normalizedSessionId;
          const liveCandidateIds = [
            ...new Set([
              requested.sessionId,
              normalizedSessionId,
              ...(storedSessionId === undefined ? [] : [storedSessionId]),
            ]),
          ];
          if (isLiveSessionActive(runtime, liveCandidateIds)) {
            return { ...base, status: 'rejected', code: 'session_active' };
          }
          const ledgerPath =
            sessionService.getPromptLedgerPath(resolvedSessionId);
          const state = await readRestartRecoveryState(
            ledgerPath,
            controller.signal,
          );
          if (state.kind !== 'interrupted') {
            return {
              ...base,
              status: 'already_settled',
              code: state.kind === 'settled' ? 'already_moved' : 'no_evidence',
            };
          }

          const { sourceTypes, sourceUnknown } =
            await inspectRestartRecoverySession(
              runtime,
              sessionService,
              resolvedSessionId,
              controller.signal,
            );
          if (!isCurrent()) {
            return {
              ...base,
              status: 'error',
              code: 'workspace_runtime_unavailable',
            };
          }
          if (sourceTypes.some(isHiddenCatalogSource)) {
            return {
              ...base,
              status: 'rejected',
              code: 'hidden_session',
            };
          }
          if (sourceUnknown) {
            return {
              ...base,
              status: 'rejected',
              code: 'metadata_unreadable',
            };
          }
          if (isLiveSessionActive(runtime, liveCandidateIds)) {
            return { ...base, status: 'rejected', code: 'session_active' };
          }
          controller.signal.throwIfAborted();

          // Keep the final liveness guard and the watermark append in one
          // synchronous turn: prompt admission writes its in_flight record
          // synchronously (createPromptLedgerSink.appendSync in
          // prompt-terminal-ledger.ts -> appendPromptLedgerRecord ->
          // appendFileSync), so an admission can either trip the guard or land
          // after the watermark, never between them.
          appendPromptLedgerRecoveryDismissed(ledgerPath);
          notifyRestartRecoveryLedgerChanged(ledgerPath);
          return { ...base, status: 'dismissed' };
        };

        try {
          return await archiveCoordinator.runSharedMany(
            [requested.sessionId],
            dismissLocked,
          );
        } catch (error) {
          if (controller.signal.aborted) {
            throw error;
          }
          if (error instanceof DaemonDrainingError) {
            return { ...base, status: 'error', code: 'daemon_draining' };
          }
          if (error instanceof SessionArchivingError) {
            return { ...base, status: 'error', code: 'session_archiving' };
          }
          if (isGenerationClosedError(error) || !isCurrent()) {
            return {
              ...base,
              status: 'error',
              code: 'workspace_runtime_unavailable',
            };
          }
          if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
            return {
              ...base,
              status: 'already_settled',
              code: 'no_evidence',
            };
          }
          daemonLog?.error(
            errorMessage(error),
            error instanceof Error ? error : undefined,
            {
              route,
              workspaceId: entry.workspaceId,
              sessionId: requested.sessionId,
            },
          );
          return { ...base, status: 'error', code: 'dismiss_failed' };
        }
      };

      const results: Array<Record<string, unknown>> = [];
      try {
        for (const requested of parsed.data.sessions) {
          if (controller.signal.aborted) return;
          results.push(await dismissOne(requested));
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (controller.signal.aborted) return;
        addDaemonRequestAttribute(
          'qwen-code.daemon.restart_recovery_dismiss_batch.members',
          results.length,
        );
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({ results });
      } catch (error) {
        if (controller.signal.aborted) return;
        throw error;
      } finally {
        req.off('aborted', abort);
        res.off('close', onClose);
      }
    },
  );
}
