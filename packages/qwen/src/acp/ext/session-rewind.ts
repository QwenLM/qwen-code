/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type {
  SessionRewindParams,
  SessionRewindResult as WireSessionRewindResult,
} from '@qwen-code/acp-protocol/child/families/history.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { asWireRecord, type ProtocolHandlerEntry } from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

export type SessionRewindRequest =
  | SessionRewindParams
  | {
      sessionId: string;
      promptId?: string;
      targetTurnIndex: number;
      rewindFiles?: boolean;
    };

export type SessionRewindExtHandler = (
  params: SessionRewindRequest,
) => Promise<WireSessionRewindResult>;

export interface RewindFileFailure {
  readonly path: string;
  readonly error: string;
}

export interface KernelSessionRewindResult {
  readonly status?: string;
  readonly error?: string;
  readonly filesChanged?: readonly string[];
  readonly failedFiles?: readonly RewindFileFailure[];
}

export type SessionRewindResult = KernelSessionRewindResult;

export interface SessionRewindSnapshotEntry {
  readonly messageId: string;
}

export interface SessionRewindHost {
  isLive(sessionId: string): boolean;
  hasActivePrompt(sessionId: string): boolean;
  isTurnRunning(sessionId: string): boolean;
  getLiveMessages(sessionId: string): readonly unknown[];
  getRewindSnapshots?(sessionId: string): readonly SessionRewindSnapshotEntry[];
  rewind(
    sessionId: string,
    request: {
      userMessageId: string;
      scope: 'conversation' | 'files' | 'both';
    },
  ): Promise<SessionRewindResult>;
  onRewound?(sessionId: string, userMessageId: string): void;
}

export interface SessionRewindController {
  handlers(): readonly [
    ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.sessionRewind>,
  ];
  rewind: SessionRewindExtHandler;
  cleanupSession(sessionId: string): void;
}

const SESSION_BUSY_ERROR_RE =
  /idle session|queued input|prompt is running|input changed|busy/i;

export function createSessionRewindController(
  host: SessionRewindHost,
): SessionRewindController {
  const inFlight = new Map<string, Promise<unknown>>();

  const runExclusive = async <T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const previous = inFlight.get(sessionId);
    const current = (
      previous ? previous.catch(() => {}) : Promise.resolve()
    ).then(fn);
    inFlight.set(sessionId, current);
    try {
      return await current;
    } finally {
      if (inFlight.get(sessionId) === current) {
        inFlight.delete(sessionId);
      }
    }
  };

  const handleSessionRewind: SessionRewindExtHandler = async (
    params: SessionRewindRequest,
  ): Promise<WireSessionRewindResult> => {
    const raw = asWireRecord(params);
    const rawSessionId = raw['sessionId'];
    if (typeof rawSessionId !== 'string' || rawSessionId.trim().length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    const sessionId = normalizeSessionId(rawSessionId);
    if (!host.isLive(sessionId)) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found for id: ${sessionId}`,
      );
    }

    const rawRewindFiles = raw['rewindFiles'];
    if (rawRewindFiles !== undefined && typeof rawRewindFiles !== 'boolean') {
      throw RequestError.invalidParams(
        undefined,
        'rewindFiles must be a boolean when provided',
      );
    }
    const rewindFiles = rawRewindFiles !== false;

    const rawPromptId = raw['promptId'];
    if (
      rawPromptId !== undefined &&
      (typeof rawPromptId !== 'string' || rawPromptId.trim().length === 0)
    ) {
      throw new RequestError(-32602, 'Invalid promptId format', {
        errorKind: 'invalid_rewind_target',
      });
    }
    const promptId =
      typeof rawPromptId === 'string' ? rawPromptId.trim() : undefined;

    const rawTurnIndex = raw['targetTurnIndex'];
    const hasTurnIndex = rawTurnIndex !== undefined && rawTurnIndex !== null;
    if (
      hasTurnIndex &&
      (typeof rawTurnIndex !== 'number' ||
        !Number.isInteger(rawTurnIndex) ||
        rawTurnIndex < 0)
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing targetTurnIndex',
      );
    }
    const explicitTurnIndex = hasTurnIndex
      ? (rawTurnIndex as number)
      : undefined;

    if (promptId === undefined && explicitTurnIndex === undefined) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing targetTurnIndex',
      );
    }

    assertSessionIdle(host, sessionId);

    return runExclusive(sessionId, async () => {
      if (!host.isLive(sessionId)) {
        throw RequestError.invalidParams(
          undefined,
          `Session not found for id: ${sessionId}`,
        );
      }
      assertSessionIdle(host, sessionId);

      const { userMessageId, targetTurnIndex } = resolveRewindTarget(
        host,
        sessionId,
        promptId,
        explicitTurnIndex,
      );

      let result: SessionRewindResult;
      try {
        result = await host.rewind(sessionId, {
          userMessageId,
          scope: rewindFiles ? 'both' : 'conversation',
        });
      } catch (error) {
        if (error instanceof RequestError) throw error;
        const message =
          error instanceof Error ? error.message : 'Rewind failed';
        if (SESSION_BUSY_ERROR_RE.test(message)) {
          throw new RequestError(-32602, message, {
            errorKind: 'session_busy',
          });
        }
        throw RequestError.internalError(undefined, message);
      }

      if (result.status === 'rejected') {
        const message =
          typeof result.error === 'string' && result.error.trim().length > 0
            ? result.error.trim()
            : 'Rewind target is not valid.';
        const errorKind = SESSION_BUSY_ERROR_RE.test(message)
          ? 'session_busy'
          : 'invalid_rewind_target';
        throw new RequestError(-32602, message, { errorKind });
      }

      const filesChanged = Array.isArray(result.filesChanged)
        ? result.filesChanged.filter((f): f is string => typeof f === 'string')
        : [];
      const filesFailed = formatFailedFiles(result);
      host.onRewound?.(sessionId, userMessageId);

      return {
        targetTurnIndex,
        filesChanged,
        filesFailed,
      };
    });
  };

  return {
    handlers: () =>
      [[SERVE_CONTROL_EXT_METHODS.sessionRewind, handleSessionRewind]] as const,
    rewind: handleSessionRewind,
    cleanupSession: (sessionId) => {
      inFlight.delete(normalizeSessionId(sessionId));
    },
  };
}

function assertSessionIdle(host: SessionRewindHost, sessionId: string): void {
  if (host.hasActivePrompt(sessionId) || host.isTurnRunning(sessionId)) {
    throw new RequestError(-32602, 'Cannot rewind while a prompt is running', {
      errorKind: 'session_busy',
    });
  }
}

function resolveRewindTarget(
  host: SessionRewindHost,
  sessionId: string,
  promptId: string | undefined,
  explicitTurnIndex: number | undefined,
): { userMessageId: string; targetTurnIndex: number } {
  const userMessageIds = extractUserPromptIds(host.getLiveMessages(sessionId));
  const snapshotIds = dedupeSnapshotIds(
    host.getRewindSnapshots?.(sessionId) ?? [],
  );

  if (promptId !== undefined) {
    const liveIdx = userMessageIds.indexOf(promptId);
    const snapIdx = snapshotIds.indexOf(promptId);
    const targetTurnIndex =
      explicitTurnIndex ??
      (liveIdx >= 0 ? liveIdx : snapIdx >= 0 ? snapIdx : 0);
    return { userMessageId: promptId, targetTurnIndex };
  }

  const turnIndex = explicitTurnIndex!;
  const resolvedId = userMessageIds[turnIndex] ?? snapshotIds[turnIndex];
  if (!resolvedId) {
    throw new RequestError(
      -32602,
      `No rewind target found for turn index ${turnIndex}`,
      { errorKind: 'invalid_rewind_target' },
    );
  }
  return { userMessageId: resolvedId, targetTurnIndex: turnIndex };
}

function formatFailedFiles(result: SessionRewindResult): string[] {
  const failed: string[] = [];
  if (Array.isArray(result.failedFiles)) {
    for (const entry of result.failedFiles) {
      if (!entry || typeof entry !== 'object') continue;
      const filePath = typeof entry.path === 'string' ? entry.path : '';
      const error = typeof entry.error === 'string' ? entry.error.trim() : '';
      if (filePath && error) {
        failed.push(`${filePath}: ${error}`);
      } else if (filePath) {
        failed.push(filePath);
      } else if (error) {
        failed.push(error);
      }
    }
  }
  if (
    failed.length === 0 &&
    result.status === 'partial' &&
    typeof result.error === 'string' &&
    result.error.trim().length > 0
  ) {
    failed.push(result.error.trim());
  }
  return failed;
}

function dedupeSnapshotIds(
  snapshots: readonly SessionRewindSnapshotEntry[],
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const snapshot of snapshots) {
    if (
      typeof snapshot?.messageId === 'string' &&
      snapshot.messageId.length > 0 &&
      !seen.has(snapshot.messageId)
    ) {
      seen.add(snapshot.messageId);
      ids.push(snapshot.messageId);
    }
  }
  return ids;
}

function extractUserPromptIds(messages: readonly unknown[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of messages) {
    if (!isHumanUserPrompt(raw)) continue;
    const uuid = raw['uuid'];
    if (typeof uuid === 'string' && uuid.length > 0 && !seen.has(uuid)) {
      seen.add(uuid);
      ids.push(uuid);
    }
  }
  return ids;
}

function isHumanUserPrompt(raw: unknown): raw is Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return false;
  }
  const record = raw as Record<string, unknown>;
  if (record['type'] !== 'user') return false;
  if (
    record['isMeta'] === true ||
    record['isCompactSummary'] === true ||
    record['isVirtual'] === true ||
    record['isSidechain'] === true ||
    record['toolUseResult'] !== undefined ||
    (typeof record['parent_tool_use_id'] === 'string' &&
      record['parent_tool_use_id'].length > 0) ||
    (typeof record['agentId'] === 'string' && record['agentId'].length > 0) ||
    (typeof record['teamName'] === 'string' && record['teamName'].length > 0)
  ) {
    return false;
  }
  const origin = record['origin'];
  if (
    typeof origin === 'object' &&
    origin !== null &&
    !Array.isArray(origin) &&
    typeof (origin as Record<string, unknown>)['kind'] === 'string' &&
    (origin as Record<string, unknown>)['kind'] !== 'human'
  ) {
    return false;
  }
  const inner = record['message'];
  if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) {
    return false;
  }
  const content = (inner as Record<string, unknown>)['content'];
  if (Array.isArray(content)) {
    const hasOnlyToolResults =
      content.length > 0 &&
      content.every(
        (block) =>
          typeof block === 'object' &&
          block !== null &&
          (block as Record<string, unknown>)['type'] === 'tool_result',
      );
    if (hasOnlyToolResults) return false;
  }
  return true;
}
