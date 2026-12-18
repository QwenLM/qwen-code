/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  ForkSessionRequest,
  ForkSessionResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
} from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import { SessionExecutionEngineError } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import type { SessionExecutionEngine } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import {
  computeUniqueBranchTitle,
  normalizeDerivedBranchTitle,
  SessionForkSourceUnavailableError,
  SessionService,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { LoadedSettings } from '../config/settings.js';
import { normalizeSessionIdForLookup } from '../config/session-id.js';
import { loadSessionSettings } from './workspace-settings.js';

const debugLogger = createDebugLogger('ACP_AGENT');

/** The subset of a live `Session` a fork reads and briefly holds still. */
export interface LiveForkSource {
  getConfig(): Config;
  isTurnIdle(): boolean;
  assertCanStartTurn(): Promise<void>;
  beginHistoryMutation(): () => void;
}

/**
 * The agent-owned state a fork needs: the session registry and the mutation /
 * runtime-base-dir gates stay private to the agent and are reached through
 * this host.
 */
export interface ForkSessionHost {
  readonly hostExecutionEngine: SessionExecutionEngine;
  /**
   * The daemon's own workspace root. A fork names a wire-supplied cwd, so a
   * foreign one must resolve settings without publishing its `.env`.
   */
  daemonWorkspaceRoot(): string;
  getLiveSession(sessionId: string): LiveForkSource | undefined;
  requestedExecutionEngine(
    meta: Record<string, unknown> | null | undefined,
    sessionId: string,
    hostEngine: SessionExecutionEngine,
  ): SessionExecutionEngine | undefined;
  resolvePersistedSessionIdForRestore(
    sessionService: SessionService,
    sessionId: string,
  ): Promise<string | undefined>;
  assertLiveSessionScope(
    config: Config,
    settings: LoadedSettings,
    cwd: string,
  ): Promise<void>;
  runExclusiveHistoryMutation<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T>;
  runWithPinnedRuntimeBaseDir<T>(
    settings: LoadedSettings,
    cwd: string,
    operation: () => T,
  ): T;
  resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse>;
}

export async function forkSession(
  host: ForkSessionHost,
  params: ForkSessionRequest,
): Promise<ForkSessionResponse> {
  if (
    typeof params.sessionId !== 'string' ||
    params.sessionId.trim().length === 0
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  if (typeof params.cwd !== 'string' || params.cwd.trim().length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing cwd');
  }

  const sourceSessionId = normalizeSessionIdForLookup(params.sessionId);
  host.requestedExecutionEngine(
    params._meta,
    sourceSessionId,
    host.hostExecutionEngine,
  );

  const newSessionId = randomUUID();
  const settings = loadSessionSettings(host.daemonWorkspaceRoot(), params.cwd);
  const liveSource = host.getLiveSession(sourceSessionId);

  const deriveForkTitle = async (
    sessionService: SessionService,
    canonicalSourceId: string,
    sourceCustomTitle?: string,
  ): Promise<string> => {
    const persistedDisplayName =
      sourceCustomTitle === undefined
        ? await sessionService.getSessionDisplayName(canonicalSourceId)
        : undefined;
    const sourceDisplayName = sourceCustomTitle ?? persistedDisplayName;
    const derivedBaseName = sourceDisplayName
      ? normalizeDerivedBranchTitle(sourceDisplayName)
      : undefined;
    const baseName =
      (derivedBaseName?.trim() || undefined) ?? canonicalSourceId.slice(0, 8);
    return computeUniqueBranchTitle(baseName, sessionService);
  };

  try {
    if (liveSource) {
      await host.assertLiveSessionScope(
        liveSource.getConfig(),
        settings,
        params.cwd,
      );
      if (!liveSource.isTurnIdle()) {
        throw RequestError.invalidParams(
          { errorKind: 'session_busy' },
          'Cannot fork while a prompt is running',
        );
      }
      await host.runExclusiveHistoryMutation(sourceSessionId, async () => {
        if (host.getLiveSession(sourceSessionId) !== liveSource) {
          throw RequestError.resourceNotFound(`session:${sourceSessionId}`);
        }
        await liveSource.assertCanStartTurn();
        const releaseHistoryMutation = liveSource.beginHistoryMutation();
        try {
          const sourceConfig = liveSource.getConfig();
          const recording = sourceConfig.getChatRecordingService();
          const sessionService = sourceConfig.getSessionService();
          const canonicalSourceId = sourceConfig.getSessionId();
          const title = await deriveForkTitle(
            sessionService,
            canonicalSourceId,
            recording?.getCurrentCustomTitle(),
          );
          const fork = () =>
            sessionService.forkSession(canonicalSourceId, newSessionId, {
              title,
            });
          if (recording) {
            await recording.runWithWriteBarrier(fork);
          } else {
            await fork();
          }
        } finally {
          releaseHistoryMutation();
        }
      });
    } else {
      await host.runWithPinnedRuntimeBaseDir(settings, params.cwd, async () => {
        const worktreeRoot = settings?.merged?.worktree?.root;
        const sessionService =
          worktreeRoot !== undefined
            ? new SessionService(params.cwd, { worktreeRoot })
            : new SessionService(params.cwd);
        const persistedSessionId =
          await host.resolvePersistedSessionIdForRestore(
            sessionService,
            sourceSessionId,
          );
        if (!persistedSessionId) {
          throw RequestError.resourceNotFound(`session:${sourceSessionId}`);
        }
        const title = await deriveForkTitle(sessionService, persistedSessionId);
        await sessionService.forkSession(persistedSessionId, newSessionId, {
          title,
        });
      });
    }
  } catch (error) {
    if (error instanceof SessionForkSourceUnavailableError) {
      throw RequestError.resourceNotFound(`session:${sourceSessionId}`);
    }
    if (error instanceof SessionExecutionEngineError) {
      throw new RequestError(-32024, error.message, {
        errorKind: 'session_execution_engine_unavailable',
        sessionId: sourceSessionId,
      });
    }
    throw error;
  }

  try {
    const resumed = await host.resumeSession({
      sessionId: newSessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      ...(params._meta !== undefined ? { _meta: params._meta } : {}),
    });
    return {
      ...resumed,
      sessionId: newSessionId,
    };
  } catch (error) {
    await host
      .runWithPinnedRuntimeBaseDir(settings, params.cwd, async () => {
        const worktreeRoot = settings?.merged?.worktree?.root;
        const sessionService =
          worktreeRoot !== undefined
            ? new SessionService(params.cwd, { worktreeRoot })
            : new SessionService(params.cwd);
        await sessionService.removeSession(newSessionId);
      })
      .catch((cleanupError) => {
        debugLogger.debug(
          `Failed to clean up forked session ${newSessionId} after resume error: ${
            cleanupError instanceof Error
              ? cleanupError.message
              : String(cleanupError)
          }`,
        );
      });
    throw error;
  }
}
