/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeSessionExternalRecordRequest } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  MAX_AGENT_MESSAGE_DISPLAY_TEXT_CHARS,
  MAX_AGENT_MESSAGE_STEPS,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';

/** Longest `recordKey` accepted. */
export const MAX_EXTERNAL_RECORD_KEY_LENGTH = 256;
/**
 * Longest `modelText`, and `payload.displayText` of an `agent_mention`,
 * accepted, in characters.
 */
export const MAX_EXTERNAL_RECORD_TEXT_LENGTH = 65_536;
/**
 * Longest `payload.displayText` of an `agent_message` accepted: an agent's
 * whole reply, bounded by the daemon to the same shared value.
 */
export const MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH =
  MAX_AGENT_MESSAGE_DISPLAY_TEXT_CHARS;
/** Most `payload.steps` an `agent_message` may carry. */
export const MAX_EXTERNAL_RECORD_STEPS = MAX_AGENT_MESSAGE_STEPS;
/** Most ids in `payload.mentionedAgentIds` / `payload.mentionedSquadIds`. */
export const MAX_EXTERNAL_RECORD_MENTION_IDS = 32;
/** Longest id (agent, squad, step) accepted, in characters. */
export const MAX_EXTERNAL_RECORD_ID_LENGTH = 256;
/** Longest step title accepted, in characters. */
export const MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH = 1_024;
/** Longest error message accepted, in characters. */
export const MAX_EXTERNAL_RECORD_ERROR_LENGTH = 4_096;
/** Longest path / workspaceCwd accepted, in characters. */
export const MAX_EXTERNAL_RECORD_PATH_LENGTH = 1_024;
/** Longest ISO timestamp string accepted, in characters. */
export const MAX_EXTERNAL_RECORD_TIMESTAMP_LENGTH = 64;

const STEP_STATUSES = new Set(['running', 'completed', 'failed']);

const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'offline',
  'indeterminate',
]);

const AGENT_PROGRAMS = new Set(['qwen', 'claude', 'codex']);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength: number): boolean {
  return typeof value === 'string' && value.length <= maxLength;
}

function isNonEmptyBoundedString(value: unknown, maxLength: number): boolean {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= maxLength
  );
}

function isNonNegativeSafeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFiniteNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isTimestampValue(value: unknown): boolean {
  if (isNonNegativeFiniteNumber(value)) return true;
  if (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_EXTERNAL_RECORD_TIMESTAMP_LENGTH
  ) {
    return Number.isFinite(Date.parse(value));
  }
  return false;
}

/** An id list: at most `MAX_EXTERNAL_RECORD_MENTION_IDS` bounded ids. */
function isIdList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_EXTERNAL_RECORD_MENTION_IDS &&
    value.every((id) => isBoundedString(id, MAX_EXTERNAL_RECORD_ID_LENGTH))
  );
}

function isSteps(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_EXTERNAL_RECORD_STEPS &&
    value.every(
      (step) =>
        isObject(step) &&
        isBoundedString(step['id'], MAX_EXTERNAL_RECORD_ID_LENGTH) &&
        typeof step['title'] === 'string' &&
        step['title'].length <= MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH &&
        typeof step['status'] === 'string' &&
        STEP_STATUSES.has(step['status']),
    )
  );
}

function isAuthor(value: unknown): boolean {
  if (
    !isObject(value) ||
    !isNonEmptyBoundedString(value['agentId'], MAX_EXTERNAL_RECORD_ID_LENGTH) ||
    !isNonEmptyBoundedString(value['name'], MAX_EXTERNAL_RECORD_ID_LENGTH)
  ) {
    return false;
  }
  if (value['color'] !== undefined && !isBoundedString(value['color'], 64)) {
    return false;
  }
  if (
    value['program'] !== undefined &&
    (typeof value['program'] !== 'string' ||
      !AGENT_PROGRAMS.has(value['program']))
  ) {
    return false;
  }
  if (
    value['runtimeId'] !== undefined &&
    !isBoundedString(value['runtimeId'], MAX_EXTERNAL_RECORD_ID_LENGTH)
  ) {
    return false;
  }
  if (
    value['squadName'] !== undefined &&
    !isBoundedString(value['squadName'], MAX_EXTERNAL_RECORD_ID_LENGTH)
  ) {
    return false;
  }
  if (
    value['memberSquadName'] !== undefined &&
    !isBoundedString(value['memberSquadName'], MAX_EXTERNAL_RECORD_ID_LENGTH)
  ) {
    return false;
  }
  return true;
}

function isRemoteTarget(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (
    !isNonEmptyBoundedString(
      value['targetKey'],
      MAX_EXTERNAL_RECORD_ID_LENGTH,
    ) ||
    !isNonEmptyBoundedString(
      value['displayName'],
      MAX_EXTERNAL_RECORD_ID_LENGTH,
    )
  ) {
    return false;
  }
  if (
    value['remoteSessionId'] !== undefined &&
    !isNonEmptyBoundedString(
      value['remoteSessionId'],
      MAX_EXTERNAL_RECORD_ID_LENGTH,
    )
  ) {
    return false;
  }
  if (
    value['remotePromptId'] !== undefined &&
    !isNonEmptyBoundedString(
      value['remotePromptId'],
      MAX_EXTERNAL_RECORD_ID_LENGTH,
    )
  ) {
    return false;
  }
  if (
    value['workspaceCwd'] !== undefined &&
    !isNonEmptyBoundedString(
      value['workspaceCwd'],
      MAX_EXTERNAL_RECORD_PATH_LENGTH,
    )
  ) {
    return false;
  }
  if (
    value['instanceLabel'] !== undefined &&
    !isNonEmptyBoundedString(
      value['instanceLabel'],
      MAX_EXTERNAL_RECORD_ID_LENGTH,
    )
  ) {
    return false;
  }
  return true;
}

function isSentTo(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (
    !isNonEmptyBoundedString(
      value['sessionId'],
      MAX_EXTERNAL_RECORD_ID_LENGTH,
    ) ||
    !isNonEmptyBoundedString(
      value['workspaceCwd'],
      MAX_EXTERNAL_RECORD_PATH_LENGTH,
    )
  ) {
    return false;
  }
  if (
    value['title'] !== undefined &&
    !isBoundedString(value['title'], MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH)
  ) {
    return false;
  }
  return true;
}

function isTokenUsage(value: unknown): boolean {
  if (!isObject(value)) return false;
  const keys = [
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'thoughtTokens',
    'cachedReadTokens',
  ] as const;
  for (const key of keys) {
    if (value[key] !== undefined && !isNonNegativeSafeInteger(value[key])) {
      return false;
    }
  }
  return true;
}

/**
 * Validate the params of `qwen/control/session/external_record` (everything
 * but `sessionId`, which the caller checks). Returns the request, or the
 * reason it is invalid.
 */
export function parseSessionExternalRecordParams(
  params: Record<string, unknown>,
): BridgeSessionExternalRecordRequest | string {
  const { kind, recordKey, modelText, payload } = params;
  if (kind !== 'agent_mention' && kind !== 'agent_message') {
    return 'Invalid external record kind';
  }
  if (
    typeof recordKey !== 'string' ||
    recordKey.length === 0 ||
    recordKey.length > MAX_EXTERNAL_RECORD_KEY_LENGTH
  ) {
    return 'Invalid or missing external record recordKey';
  }
  if (
    typeof modelText !== 'string' ||
    modelText.length === 0 ||
    modelText.length > MAX_EXTERNAL_RECORD_TEXT_LENGTH
  ) {
    return 'Invalid or missing external record modelText';
  }
  if (
    !isObject(payload) ||
    typeof payload['displayText'] !== 'string' ||
    payload['displayText'].length >
      (kind === 'agent_message'
        ? MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH
        : MAX_EXTERNAL_RECORD_TEXT_LENGTH)
  ) {
    return 'Invalid or missing external record payload.displayText';
  }
  if (
    payload['includeInModelContext'] !== undefined &&
    typeof payload['includeInModelContext'] !== 'boolean'
  ) {
    return 'Invalid external record payload.includeInModelContext';
  }
  if (
    payload['error'] !== undefined &&
    !isBoundedString(payload['error'], MAX_EXTERNAL_RECORD_ERROR_LENGTH)
  ) {
    return 'Invalid or oversized external record payload.error';
  }
  if (kind === 'agent_message') {
    if (!isAuthor(payload['author'])) {
      return 'Invalid agent_message payload.author';
    }
    if (
      !isNonEmptyBoundedString(payload['runId'], MAX_EXTERNAL_RECORD_ID_LENGTH)
    ) {
      return 'Invalid agent_message payload.runId';
    }
    if (
      typeof payload['status'] !== 'string' ||
      !TERMINAL_STATUSES.has(payload['status'])
    ) {
      return 'Invalid agent_message payload.status';
    }
    if (payload['steps'] !== undefined && !isSteps(payload['steps'])) {
      return 'Invalid or oversized agent_message payload.steps';
    }
    if (
      payload['nativeSessionId'] !== undefined &&
      !isNonEmptyBoundedString(
        payload['nativeSessionId'],
        MAX_EXTERNAL_RECORD_ID_LENGTH,
      )
    ) {
      return 'Invalid agent_message payload.nativeSessionId';
    }
    if (
      payload['triggerRecordId'] !== undefined &&
      !isNonEmptyBoundedString(
        payload['triggerRecordId'],
        MAX_EXTERNAL_RECORD_ID_LENGTH,
      )
    ) {
      return 'Invalid agent_message payload.triggerRecordId';
    }
    if (
      payload['totalTokens'] !== undefined &&
      !isNonNegativeSafeInteger(payload['totalTokens'])
    ) {
      return 'Invalid agent_message payload.totalTokens';
    }
    if (
      payload['startedAt'] !== undefined &&
      !isTimestampValue(payload['startedAt'])
    ) {
      return 'Invalid agent_message payload.startedAt';
    }
    if (
      payload['endedAt'] !== undefined &&
      !isTimestampValue(payload['endedAt'])
    ) {
      return 'Invalid agent_message payload.endedAt';
    }
    if (
      payload['durationMs'] !== undefined &&
      !isNonNegativeFiniteNumber(payload['durationMs'])
    ) {
      return 'Invalid agent_message payload.durationMs';
    }
    if (payload['usage'] !== undefined && !isTokenUsage(payload['usage'])) {
      return 'Invalid agent_message payload.usage';
    }
    if (
      payload['squadOutcome'] !== undefined &&
      payload['squadOutcome'] !== 'no_action'
    ) {
      return 'Invalid agent_message payload.squadOutcome';
    }
    return {
      kind,
      recordKey,
      modelText,
      payload: payload as unknown as Extract<
        BridgeSessionExternalRecordRequest,
        { kind: 'agent_message' }
      >['payload'],
    };
  }
  if (!isIdList(payload['mentionedAgentIds'])) {
    return 'Invalid or oversized agent_mention payload.mentionedAgentIds';
  }
  if (
    payload['mentionedSquadIds'] !== undefined &&
    !isIdList(payload['mentionedSquadIds'])
  ) {
    return 'Invalid or oversized agent_mention payload.mentionedSquadIds';
  }
  if (payload['author'] !== undefined && !isAuthor(payload['author'])) {
    return 'Invalid agent_mention payload.author';
  }
  if (payload['sentTo'] !== undefined && !isSentTo(payload['sentTo'])) {
    return 'Invalid agent_mention payload.sentTo';
  }
  if (
    payload['remoteTarget'] !== undefined &&
    !isRemoteTarget(payload['remoteTarget'])
  ) {
    return 'Invalid agent_mention payload.remoteTarget';
  }
  return {
    kind,
    recordKey,
    modelText,
    payload: payload as unknown as Extract<
      BridgeSessionExternalRecordRequest,
      { kind: 'agent_mention' }
    >['payload'],
  };
}
