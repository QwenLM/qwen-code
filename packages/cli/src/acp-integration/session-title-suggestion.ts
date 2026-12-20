/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  BridgeSessionTitleSuggestionReason,
  BridgeSessionTitleSuggestionResult,
} from '@qwen-code/acp-bridge';
import type { Config, ResumedSessionData } from '@qwen-code/qwen-code-core';
import type { SessionExecutionEngine } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { extractSessionTitleInputs } from '@qwen-code/qwen-code-core/services/session-title-inputs.js';
import { SessionTranscriptTooLargeError } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  tryGenerateSessionTitleFromHistory,
  type SessionTitleOutcome,
} from '@qwen-code/qwen-code-core/services/sessionTitle.js';
import { isValidSessionId } from '@qwen-code/serve/support/config/session-id.js';

const REQUEST_KEY_PREFIX = 'title-suggest:';
// Must be less than SESSION_TITLE_SUGGESTION_TIMEOUT_MS (30s) in acp-bridge
// so the child aborts cleanly and returns a structured `aborted` result before
// the bridge's backstop timer rejects with a transport timeout.
export const SESSION_TITLE_SUGGESTION_CHILD_TIMEOUT_MS = 25_000;
// Symmetric byte cap applied to both cold active and archived transcripts so
// on-demand title generation never allocates hundreds of MiB inside the shared
// ACP child just to read the recent tail.
export const COLD_TITLE_SUGGESTION_MAX_BYTES = 16 * 1024 * 1024;

export function abortControllerMaps(
  ...maps: ReadonlyArray<Map<string, AbortController>>
): void {
  for (const map of maps) {
    for (const controller of map.values()) {
      controller.abort();
    }
    map.clear();
  }
}

export interface LiveSessionTitleContext {
  assertHistoryContextAvailable(): void;
  getConfig(): Config;
}

export interface SessionTitleSuggestionHost {
  readonly workspaceConfig: Config;
  readonly hostExecutionEngine: SessionExecutionEngine;
  readonly controllers: Map<string, AbortController>;
  getLiveSession(sessionId: string): LiveSessionTitleContext | undefined;
  runWithPinnedRuntimeBaseDir<T>(
    cwd: string,
    fn: (
      requestSettings: { merged?: { worktree?: { root?: string } } } | null,
    ) => Promise<T>,
  ): Promise<T>;
  createSessionService?: (
    cwd: string,
    options?: { worktreeRoot?: string },
  ) => Pick<
    SessionService,
    'getSessionLocation' | 'loadSession' | 'loadArchivedSession'
  > & {
    getChatsDirForArchiveState?: SessionService['getChatsDirForArchiveState'];
  };
  statFile?: (filePath: string) => Promise<{ size: number }>;
}

function mapTitleOutcome(
  sessionId: string,
  outcome: SessionTitleOutcome,
  timedOut = false,
): BridgeSessionTitleSuggestionResult {
  if (outcome.ok) {
    return { sessionId, title: outcome.title };
  }
  let reason: BridgeSessionTitleSuggestionReason =
    outcome.reason === 'no_fast_model' ? 'no_model' : outcome.reason;
  // The child's own generation timeout aborts the same controller that carries
  // caller cancellation; report it as a timeout so consumers surface an
  // actionable error instead of treating it as a silent user abort.
  if (reason === 'aborted' && timedOut) {
    reason = 'timeout';
  }
  return { sessionId, title: null, reason };
}

function parseOptionalArchiveState(
  value: unknown,
): 'active' | 'archived' | undefined {
  if (value === undefined) return undefined;
  if (value === 'active' || value === 'archived') return value;
  throw RequestError.invalidParams(undefined, 'Invalid archiveState');
}

function parseOptionalStorageSessionId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && isValidSessionId(value)) return value;
  throw RequestError.invalidParams(undefined, 'Invalid storageSessionId');
}

export function cancelSessionTitleSuggestion(
  controllers: Map<string, AbortController>,
  params: Record<string, unknown>,
): { requestId: string; cancelled: boolean } {
  const requestId = params['requestId'];
  if (typeof requestId !== 'string' || requestId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing requestId');
  }
  const key = `${REQUEST_KEY_PREFIX}${requestId}`;
  const controller = controllers.get(key);
  const cancelled = controller !== undefined;
  if (cancelled) {
    controller.abort();
    controllers.delete(key);
  }
  return { requestId, cancelled };
}

export async function handleSessionTitleSuggest(
  host: SessionTitleSuggestionHost,
  params: Record<string, unknown>,
): Promise<BridgeSessionTitleSuggestionResult> {
  const sessionId = params['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const archiveState = parseOptionalArchiveState(params['archiveState']);
  const storageSessionId = parseOptionalStorageSessionId(
    params['storageSessionId'],
  );
  const requestId = params['requestId'];
  if (
    requestId !== undefined &&
    (typeof requestId !== 'string' || requestId.length === 0)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid requestId');
  }

  const controllerKey =
    requestId !== undefined ? `${REQUEST_KEY_PREFIX}${requestId}` : undefined;
  if (controllerKey && host.controllers.has(controllerKey)) {
    throw RequestError.invalidParams(
      undefined,
      'Duplicate title suggestion requestId',
    );
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, SESSION_TITLE_SUGGESTION_CHILD_TIMEOUT_MS);
  if (controllerKey) {
    host.controllers.set(controllerKey, controller);
  }

  const lookupId = storageSessionId ?? sessionId;
  const makeSessionService =
    host.createSessionService ??
    ((cwd: string, options?: { worktreeRoot?: string }) =>
      options?.worktreeRoot !== undefined
        ? new SessionService(cwd, { worktreeRoot: options.worktreeRoot })
        : new SessionService(cwd));

  const readPersistedSession = async (
    allowMissing: boolean,
  ): Promise<
    | { status: 'loaded'; data: ResumedSessionData }
    | { status: 'missing' }
    | { status: 'too_large' }
  > => {
    const cwd = host.workspaceConfig.getTargetDir();
    return await host.runWithPinnedRuntimeBaseDir(
      cwd,
      async (requestSettings) => {
        const worktreeRoot = requestSettings?.merged?.worktree?.root;
        const sessionService = makeSessionService(
          cwd,
          worktreeRoot !== undefined ? { worktreeRoot } : undefined,
        );
        const location =
          archiveState ?? (await sessionService.getSessionLocation(lookupId));
        if (location === 'conflict') {
          throw new RequestError(
            -32602,
            `Session "${sessionId}" exists in both active and archived storage`,
            { errorKind: 'session_conflict', sessionId },
          );
        }
        if (!location) {
          if (allowMissing) return { status: 'missing' };
          throw RequestError.resourceNotFound(`session:${sessionId}`);
        }
        try {
          if (
            location === 'active' &&
            sessionService.getChatsDirForArchiveState
          ) {
            const activeFilePath = path.join(
              sessionService.getChatsDirForArchiveState('active'),
              `${lookupId}.jsonl`,
            );
            const statFn = host.statFile ?? fs.stat;
            try {
              const stats = await statFn(activeFilePath);
              if (stats.size > COLD_TITLE_SUGGESTION_MAX_BYTES) {
                return { status: 'too_large' };
              }
            } catch (statErr) {
              if ((statErr as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw statErr;
              }
            }
          }
          const loaded =
            location === 'archived'
              ? await sessionService.loadArchivedSession(lookupId, {
                  maxBytes: COLD_TITLE_SUGGESTION_MAX_BYTES,
                  throwOnNonEnoentError: true,
                })
              : await sessionService.loadSession(lookupId, {
                  maxBytes: COLD_TITLE_SUGGESTION_MAX_BYTES,
                  throwOnNonEnoentError: true,
                });
          if (!loaded) {
            if (allowMissing) return { status: 'missing' };
            throw RequestError.resourceNotFound(`session:${sessionId}`);
          }
          return { status: 'loaded', data: loaded };
        } catch (err) {
          if (err instanceof SessionTranscriptTooLargeError) {
            return { status: 'too_large' };
          }
          throw err;
        }
      },
    );
  };

  try {
    const liveSession = host.getLiveSession(sessionId);
    if (liveSession) {
      liveSession.assertHistoryContextAvailable();
      const sessionConfig = liveSession.getConfig();
      const liveHistory =
        sessionConfig.getLlmClient?.()?.getHistoryShallow() ?? [];
      if (liveHistory.length >= 2) {
        const recording = sessionConfig.getChatRecordingService?.();
        const outcome = await tryGenerateSessionTitleFromHistory(
          sessionConfig,
          liveHistory,
          controller.signal,
          {
            preferOpening: false,
            userDisplayTexts: recording?.getUserDisplayTextsForTitle?.(),
            modPromptKeys: recording?.getModPromptKeysForTitle?.(),
            allowMainModelFallback: true,
          },
        );
        return mapTitleOutcome(sessionId, outcome, timedOut);
      }
      if (
        host.hostExecutionEngine === 'managed' ||
        !isValidSessionId(lookupId)
      ) {
        return { sessionId, title: null, reason: 'empty_history' };
      }
      const persisted = await readPersistedSession(true);
      if (persisted.status === 'too_large') {
        return { sessionId, title: null, reason: 'transcript_too_large' };
      }
      if (persisted.status === 'missing') {
        return { sessionId, title: null, reason: 'empty_history' };
      }
      const inputs = extractSessionTitleInputs(
        persisted.data.conversation.messages,
      );
      const outcome = await tryGenerateSessionTitleFromHistory(
        sessionConfig,
        inputs.history,
        controller.signal,
        {
          preferOpening: false,
          userDisplayTexts: inputs.userDisplayTexts,
          modPromptKeys: inputs.modPromptKeys,
          allowMainModelFallback: true,
        },
      );
      return mapTitleOutcome(sessionId, outcome, timedOut);
    }

    if (!isValidSessionId(lookupId)) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    if (host.hostExecutionEngine === 'managed') {
      throw RequestError.resourceNotFound(`session:${sessionId}`);
    }

    const persisted = await readPersistedSession(false);
    if (persisted.status === 'too_large') {
      return { sessionId, title: null, reason: 'transcript_too_large' };
    }
    if (persisted.status === 'missing') {
      throw RequestError.resourceNotFound(`session:${sessionId}`);
    }
    const inputs = extractSessionTitleInputs(
      persisted.data.conversation.messages,
    );
    const outcome = await tryGenerateSessionTitleFromHistory(
      host.workspaceConfig,
      inputs.history,
      controller.signal,
      {
        preferOpening: false,
        userDisplayTexts: inputs.userDisplayTexts,
        modPromptKeys: inputs.modPromptKeys,
        allowMainModelFallback: true,
      },
    );
    return mapTitleOutcome(sessionId, outcome, timedOut);
  } finally {
    clearTimeout(timeout);
    if (controllerKey && host.controllers.get(controllerKey) === controller) {
      host.controllers.delete(controllerKey);
    }
  }
}
