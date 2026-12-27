/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionAttachmentReference } from '@qwen-code/acp-bridge/sessionAttachments';
import type { UserPromptSource } from '@qwen-code/qwen-code-core/hooks/types.js';

const MAX_DAEMON_ATTACHMENT_REFERENCES = 256;

export function readDaemonAttachmentReferences(
  value: unknown,
): SessionAttachmentReference[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_DAEMON_ATTACHMENT_REFERENCES
  ) {
    return undefined;
  }
  const references: SessionAttachmentReference[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return undefined;
    }
    const reference = item as Record<string, unknown>;
    if (
      (reference['type'] !== 'image' && reference['type'] !== 'resource') ||
      typeof reference['attachmentId'] !== 'string' ||
      reference['attachmentId'].length === 0 ||
      reference['attachmentId'].length > 255 ||
      typeof reference['mimeType'] !== 'string' ||
      reference['mimeType'].length === 0 ||
      reference['mimeType'].length > 128 ||
      typeof reference['size'] !== 'number' ||
      !Number.isSafeInteger(reference['size']) ||
      reference['size'] < 0 ||
      (reference['type'] === 'image' && reference['size'] === 0)
    ) {
      return undefined;
    }
    references.push({
      type: reference['type'],
      attachmentId: reference['attachmentId'],
      mimeType: reference['mimeType'],
      size: reference['size'],
    });
  }
  return references;
}

const MAX_DAEMON_INPUT_ANNOTATIONS = 256;

export function readDaemonInputAnnotations(
  value: unknown,
): Array<Record<string, unknown>> | undefined {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_DAEMON_INPUT_ANNOTATIONS
  ) {
    return undefined;
  }
  // Elements are persisted verbatim and replayed into every later load;
  // drop non-object entries so one malformed element cannot poison renders.
  // An all-invalid array must collapse to `undefined`, not `[]` — a truthy
  // empty array would still force a `systemPayload` in the prompt record.
  const annotations = (value as unknown[]).filter(
    (item): item is Record<string, unknown> =>
      !!item && typeof item === 'object' && !Array.isArray(item),
  );
  return annotations.length > 0 ? structuredClone(annotations) : undefined;
}

export function readPromptSource(value: unknown): UserPromptSource | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { sessionId, workspaceCwd } = value as Record<string, unknown>;
  return typeof sessionId === 'string' && typeof workspaceCwd === 'string'
    ? { session_id: sessionId, cwd: workspaceCwd }
    : undefined;
}
