/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sha256 } from '@noble/hashes/sha256';
import type {
  ManagedAgentPendingAction,
  ManagedAgentProvider,
} from './managed-agent-provider';
import type { ManagedFleetPendingItem } from './managed-fleet-adapter';
import {
  currentResponseSequence,
  filterPendingResponses,
} from './managed-response-guard';

function completeWrite(action: ManagedAgentPendingAction) {
  if (
    action.kind === 'question' ||
    action.toolName !== 'write_file' ||
    action.policyRevision !== 'hosted-tool-approval/1' ||
    action.options.length !== 2 ||
    action.options[0]?.id !== 'allow' ||
    action.options[1]?.id !== 'deny' ||
    !action.options.every((o) => o.label.trim())
  )
    return false;
  const preview = action.inputPreview;
  if (
    preview?.truncated !== false ||
    new TextEncoder().encode(preview.text).length !== preview.byteLength
  )
    return false;
  try {
    const payload: unknown = JSON.parse(preview.text);
    if (
      !payload ||
      typeof payload !== 'object' ||
      Object.keys(payload).length !== 2 ||
      !('toolName' in payload) ||
      payload.toolName !== action.toolName ||
      !('input' in payload)
    )
      return false;
    const { input } = payload;
    return (
      !!input &&
      typeof input === 'object' &&
      Object.keys(input).length === 2 &&
      'file_path' in input &&
      typeof input.file_path === 'string' &&
      !!input.file_path.trim() &&
      'content' in input &&
      typeof input.content === 'string'
    );
  } catch {
    return false;
  }
}

export function inboxTarget(action: ManagedAgentPendingAction, owner: string) {
  if (
    action.inboxResponseEligible !== true ||
    action.responseFailureCode !== undefined ||
    action.sessionId !== owner ||
    !owner.trim() ||
    !action.actionId.trim() ||
    !action.functionCallId.trim() ||
    !Number.isSafeInteger(action.inputRevision) ||
    action.inputRevision < 1 ||
    !Number.isSafeInteger(action.expiresAt)
  )
    return;
  if (action.kind === 'question') {
    if (
      action.toolName !== 'ask_user_question' ||
      action.policyRevision !== 'hosted-user-question/1' ||
      action.questions.length > 4 ||
      !action.questions.length ||
      !action.questions.every(
        (q, index) =>
          q.id === `q${index + 1}` &&
          q.prompt.trim() &&
          q.required === true &&
          typeof q.multiple === 'boolean' &&
          q.allowText === true &&
          q.options.length >= 2 &&
          q.options.length <= 4 &&
          q.options.every(
            (o, i) =>
              o.id === `${q.id}o${i + 1}` &&
              o.label.trim() &&
              o.description?.trim() &&
              (o.recommended === undefined || o.recommended === true),
          ),
      )
    )
      return;
  } else if (
    (action.kind !== undefined && action.kind !== 'permission') ||
    !completeWrite(action)
  )
    return;
  return sha256(
    new TextEncoder().encode(
      JSON.stringify([
        action.sessionId,
        action.actionId,
        action.functionCallId,
        action.turnId,
        action.kind ?? 'permission',
        action.toolName,
        action.inputRevision,
        action.policyRevision,
        action.expiresAt,
        action.kind === 'question'
          ? action.questions
          : [action.options, action.inputPreview?.text],
      ]),
    ),
  ).join('.');
}

export async function readInboxTarget(
  provider: ManagedAgentProvider,
  clientId: string,
  item: ManagedFleetPendingItem,
  signal: AbortSignal,
) {
  const sequence = currentResponseSequence();
  const rows = await provider.actions!.listPending(item.ownerSessionId, {
    clientId,
    includeChildren: false,
    signal,
  });
  signal.throwIfAborted();
  const visible = filterPendingResponses(provider, rows, sequence);
  const matches = rows.filter(
    (a) => a.sessionId === item.actionSessionId && a.actionId === item.actionId,
  );
  const action = matches[0];
  if (
    item.inboxTarget &&
    matches.length === 1 &&
    action &&
    visible.includes(action) &&
    action.expiresAt > Date.now() &&
    inboxTarget(action, item.ownerSessionId) === item.inboxTarget
  )
    return action;
  return undefined;
}
