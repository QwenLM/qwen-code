/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  isValidSessionAgentsSessionId,
  readSessionAgents,
} from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import {
  SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES,
  SessionTranscriptPageTooLargeError,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type { SendBridgeError } from '../server/error-response.js';
import { requireSessionId } from '../server/request-helpers.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

// Chosen cap for one serialized transcript response, kept proportional to
// the core expanded-page ceiling so the two cannot drift arbitrarily. This
// is not a derived guarantee: a single aggregated record can exceed any
// page budget (the reader always takes at least one record so pagination
// cannot dead-end), and replayed SessionUpdate objects are not a fixed
// multiple of their source records. A page this route cannot serialize
// returns transcript_page_too_large for that anchor.
const WORKSPACE_TRANSCRIPT_RESPONSE_MAX_BYTES =
  2 * SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES;

export function serializeWorkspaceTranscriptResponse(
  result: unknown,
  sessionId: string,
  maxBytes = WORKSPACE_TRANSCRIPT_RESPONSE_MAX_BYTES,
): string {
  const serialized = JSON.stringify(result);
  const responseBytes = Buffer.byteLength(serialized);
  if (responseBytes > maxBytes) {
    throw new SessionTranscriptPageTooLargeError(
      sessionId,
      responseBytes,
      maxBytes,
    );
  }
  return serialized;
}

export function registerAgentTranscriptRoute(
  app: Application,
  {
    archiveCoordinator,
    resolveQualifiedSessionTarget,
    withRequestAbortSignal,
    readTranscript,
    sendBridgeError,
  }: {
    archiveCoordinator: SessionArchiveCoordinator;
    resolveQualifiedSessionTarget: (
      req: Request,
      res: Response,
    ) =>
      | { kind: 'ordinary'; runtime: WorkspaceRuntime }
      | { kind: 'internal' }
      | undefined;
    withRequestAbortSignal: <T>(
      req: Request,
      res: Response,
      read: (signal: AbortSignal) => Promise<T>,
    ) => Promise<T | undefined>;
    readTranscript: (
      runtime: WorkspaceRuntime,
      sessionId: string,
      signal: AbortSignal,
      assertOpen: () => void,
    ) => Promise<unknown>;
    sendBridgeError: SendBridgeError;
  },
): void {
  app.get(
    '/workspaces/:workspace/session/:id/agent-transcript',
    async (req, res) => {
      const route = 'GET /workspaces/:workspace/session/:id/agent-transcript';
      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      const target = resolveQualifiedSessionTarget(req, res);
      if (!target) return;
      const { sourceSessionId, agentId, runId, workspaceGeneration } =
        req.query;
      const unavailable = () => {
        res.status(404).json({ error: 'Remote agent session is unavailable' });
      };
      if (
        target.kind !== 'ordinary' ||
        target.runtime.workspaceId !== req.params['workspace'] ||
        !isValidSessionAgentsSessionId(sourceSessionId) ||
        typeof agentId !== 'string' ||
        typeof runId !== 'string'
      ) {
        unavailable();
        return;
      }
      const { runtime } = target;
      const guard = runtime.generationGuard;
      if (!guard?.id || guard.closed || guard.id !== workspaceGeneration) {
        unavailable();
        return;
      }

      try {
        const result = await withRequestAbortSignal(req, res, (signal) =>
          runWithoutDebugLogSession(() =>
            archiveCoordinator.runSharedMany([sessionId], async () => {
              signal.throwIfAborted();
              const state = await readSessionAgents(
                runtime.workspaceCwd,
                sourceSessionId,
              );
              const binding = state.bindings[agentId];
              if (
                !binding?.remotePersona ||
                binding.nativeSessionId !== sessionId ||
                !state.runs.some(
                  (run) =>
                    run.id === runId &&
                    run.agentId === agentId &&
                    run.lease === undefined,
                )
              ) {
                return undefined;
              }
              guard.assertOpen();
              return readTranscript(runtime, sessionId, signal, () =>
                guard.assertOpen(),
              );
            }),
          ),
        );
        if (!result) {
          unavailable();
          return;
        }
        res
          .status(200)
          .set('Cache-Control', 'no-store')
          .type('application/json')
          .send(serializeWorkspaceTranscriptResponse(result, sessionId));
      } catch (err) {
        sendBridgeError(res, err, { route, sessionId });
      }
    },
  );
}
