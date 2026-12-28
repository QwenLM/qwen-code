/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '../core/reasoning-effort.js';
import { stripRuntimeSnapshotPrefix } from '../utils/runtimeModelPrefix.js';

/** Last-wins binding of the model a daemon session should restore. */
export interface SessionModelRecordPayload {
  modelId: string;
  authType: string;
  baseUrl?: string;
  isRuntime?: boolean;
  reasoningEffort?: ReasoningEffort | 'none';
  /** Model id before an explicit in-session model switch (timeline divider provenance). */
  previousModelId?: string;
  /** Effective reasoning effort before an explicit in-session effort change. */
  previousReasoningEffort?: ReasoningEffort | 'none' | 'default';
  /** Effective reasoning effort after an explicit in-session effort change. */
  nextReasoningEffort?: ReasoningEffort | 'none' | 'default';
}

function isValidReasoningEffortTransitionValue(
  value: unknown,
): value is ReasoningEffort | 'none' | 'default' {
  return (
    value === 'none' ||
    value === 'default' ||
    (typeof value === 'string' &&
      REASONING_EFFORT_TIERS.includes(value as ReasoningEffort))
  );
}

export function stripSessionModelTransition(
  payload: SessionModelRecordPayload,
): SessionModelRecordPayload {
  const {
    previousModelId: _previousModelId,
    previousReasoningEffort: _previousReasoningEffort,
    nextReasoningEffort: _nextReasoningEffort,
    ...binding
  } = payload;
  return binding;
}

export function isValidSessionModelPayload(
  payload: unknown,
): payload is SessionModelRecordPayload {
  const candidate = payload as SessionModelRecordPayload | null | undefined;
  return (
    typeof candidate?.modelId === 'string' &&
    Boolean(candidate.modelId.trim()) &&
    typeof candidate.authType === 'string' &&
    Boolean(candidate.authType.trim())
  );
}

export function normalizeSessionModelPayload(
  payload: SessionModelRecordPayload,
): SessionModelRecordPayload {
  const normalized: SessionModelRecordPayload = {
    modelId: stripRuntimeSnapshotPrefix(payload.modelId.trim()),
    authType: payload.authType.trim(),
  };
  if (payload.baseUrl !== undefined) {
    normalized.baseUrl = payload.baseUrl;
  }
  if (payload.isRuntime) {
    normalized.isRuntime = true;
  }
  const effort = payload.reasoningEffort;
  if (
    effort === 'none' ||
    (effort && REASONING_EFFORT_TIERS.includes(effort))
  ) {
    normalized.reasoningEffort = effort;
  }
  if (
    typeof payload.previousModelId === 'string' &&
    payload.previousModelId.trim()
  ) {
    normalized.previousModelId = stripRuntimeSnapshotPrefix(
      payload.previousModelId.trim(),
    );
  }
  if (isValidReasoningEffortTransitionValue(payload.previousReasoningEffort)) {
    normalized.previousReasoningEffort = payload.previousReasoningEffort;
  }
  if (isValidReasoningEffortTransitionValue(payload.nextReasoningEffort)) {
    normalized.nextReasoningEffort = payload.nextReasoningEffort;
  }
  return normalized;
}

export function sessionModelPayloadsEqual(
  a: SessionModelRecordPayload,
  b: SessionModelRecordPayload,
): boolean {
  return (
    a.modelId === b.modelId &&
    a.authType === b.authType &&
    (a.baseUrl ?? '') === (b.baseUrl ?? '') &&
    a.reasoningEffort === b.reasoningEffort &&
    Boolean(a.isRuntime) === Boolean(b.isRuntime)
  );
}
