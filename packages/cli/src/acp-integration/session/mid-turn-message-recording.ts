/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import type { Part } from '@google/genai';
import { DAEMON_ATTACHMENT_PATH_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import type { SessionAttachmentReference } from '@qwen-code/acp-bridge/sessionAttachments';
import type { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { createTextAttachmentReference } from '@qwen-code/qwen-code-core/services/text-attachment-context.js';

export type DrainedMidTurnMessage =
  | { kind: 'text'; message: string }
  | {
      kind: 'structured';
      content: ContentBlock[];
      displayText: string;
      queueOnly?: true;
      attachmentReferences?: SessionAttachmentReference[];
    };

export function storedTextAttachmentReferences(
  content: ContentBlock[],
): Part[] {
  return content.flatMap((block) => {
    const absolutePath = block._meta?.[DAEMON_ATTACHMENT_PATH_META_KEY];
    if (
      block.type !== 'resource' ||
      !('text' in block.resource) ||
      typeof absolutePath !== 'string' ||
      !path.isAbsolute(absolutePath)
    ) {
      return [];
    }
    return [createTextAttachmentReference(block.resource.uri, absolutePath)];
  });
}

function stripReferencedAttachmentDataParts(
  parts: Part[],
  content: ContentBlock[],
): Part[] {
  const inlineDataCounts = new Map<string, number>();
  const textCounts = new Map<string, number>();
  for (const block of content) {
    if (block.type === 'image') {
      const key = `${block.mimeType}\u0000${block.data}`;
      inlineDataCounts.set(key, (inlineDataCounts.get(key) ?? 0) + 1);
      continue;
    }
    if (block.type !== 'resource') continue;
    const resource = block.resource;
    if ('blob' in resource) {
      const key = `${resource.mimeType ?? 'application/octet-stream'}\u0000${resource.blob}`;
      inlineDataCounts.set(key, (inlineDataCounts.get(key) ?? 0) + 1);
    } else if (resource.text) {
      const text = `File: ${resource.uri}\n${resource.text}`;
      textCounts.set(text, (textCounts.get(text) ?? 0) + 1);
    }
  }
  return parts.filter((part) => {
    if (part.inlineData && typeof part.inlineData.data === 'string') {
      const key = `${part.inlineData.mimeType ?? ''}\u0000${part.inlineData.data}`;
      const remaining = inlineDataCounts.get(key) ?? 0;
      if (remaining > 0) {
        inlineDataCounts.set(key, remaining - 1);
        return false;
      }
    }
    if (typeof part.text === 'string') {
      const remaining = textCounts.get(part.text) ?? 0;
      if (remaining > 0) {
        textCounts.set(part.text, remaining - 1);
        return false;
      }
    }
    return true;
  });
}

export function recordMidTurnMessage(
  recorder: ChatRecordingService | undefined,
  message: DrainedMidTurnMessage,
  built: Part[],
  displayText: string,
  hasReferencedFileExpansion: boolean,
): void {
  const attachmentReferences =
    message.kind === 'structured' &&
    message.attachmentReferences?.length ===
      message.content.filter(
        (block) => block.type === 'image' || block.type === 'resource',
      ).length
      ? message.attachmentReferences
      : undefined;
  const recordedParts =
    recorder && attachmentReferences && message.kind === 'structured'
      ? [
          ...storedTextAttachmentReferences(message.content),
          ...stripReferencedAttachmentDataParts(built, message.content),
        ]
      : built;
  const hasInlineTextAttachment =
    message.kind === 'structured' &&
    message.content.some(
      (block) =>
        block.type === 'resource' &&
        'text' in block.resource &&
        block.resource.text,
    );
  if (
    message.kind === 'structured' &&
    (message.content.filter((block) => block.type === 'text').length > 1 ||
      (hasInlineTextAttachment && !attachmentReferences))
  ) {
    // A later text block can look like an expanded attachment.
    recorder?.recordMidTurnUserMessage(
      recordedParts,
      displayText,
      undefined,
      attachmentReferences,
      { hasInlineTextAttachment, hasReferencedFileExpansion },
    );
  } else if (attachmentReferences) {
    recorder?.recordMidTurnUserMessage(
      recordedParts,
      displayText,
      undefined,
      attachmentReferences,
    );
  } else {
    recorder?.recordMidTurnUserMessage(recordedParts, displayText);
  }
}
