/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  enqueue as enqueueCommand,
  clearCommandQueue,
  removeByFilter,
  subscribeToCommandQueue,
  getCommandQueueSnapshot,
  type PastedContent,
  type QueuedCommand,
} from '@qwen-code/core';

const IMAGE_PLACEHOLDER_REGEX = /\[Image #(\d+)\]/g;

export interface PopQueuedMessagesImageTarget {
  reserveImagePasteIds: (count: number) => number[];
  addImagePaste: (id: number, content: PastedContent) => void;
}

/**
 * Predicate matching user-submitted prompts from both local TUI input and
 * external bridge senders, excluding internal/meta/sub-agent commands.
 */
export function isQueuedUserPrompt(cmd: {
  commandMode: string;
  targetAgentId?: string;
  isMeta?: boolean;
  origin?: { kind: string };
}): boolean {
  return (
    cmd.commandMode === 'prompt' &&
    cmd.targetAgentId === undefined &&
    cmd.isMeta !== true &&
    (cmd.origin === undefined ||
      cmd.origin.kind === 'human' ||
      cmd.origin.kind === 'bridge')
  );
}

/**
 * Extract a displayable preview string from a queued command's prompt,
 * preserving image-only or multimodal ContentBlock[] entries.
 */
export function formatQueuedPromptPreview(
  prompt: QueuedCommand['prompt'],
): string {
  if (typeof prompt === 'string') {
    return prompt.trim();
  }
  if (!Array.isArray(prompt)) {
    return '';
  }
  const textParts: string[] = [];
  let imageCount = 0;
  for (const block of prompt) {
    if (!block || typeof block !== 'object') {
      continue;
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim();
      if (trimmed) {
        textParts.push(trimmed);
      }
    } else if (block.type === 'image') {
      imageCount += 1;
    }
  }
  const combinedText = textParts.join(' ').trim();
  if (imageCount === 0) {
    return combinedText;
  }
  const placeholderCount = Array.from(
    combinedText.matchAll(IMAGE_PLACEHOLDER_REGEX),
  ).length;
  const missingImages = Math.max(0, imageCount - placeholderCount);
  if (missingImages === 0) {
    return combinedText;
  }
  const imageTags = Array.from({ length: missingImages }, () => '[Image]');
  return combinedText
    ? `${combinedText} ${imageTags.join(' ')}`
    : imageTags.join(' ');
}

function materializePoppedCommand(
  cmd: QueuedCommand,
  imagePasteTarget?: PopQueuedMessagesImageTarget,
): string {
  if (typeof cmd.prompt === 'string') {
    const trimmed = cmd.prompt.trim();
    if (!trimmed) {
      return '';
    }
    if (!imagePasteTarget || !cmd.pastedContents) {
      return trimmed;
    }
    const referencedImageIds: number[] = [];
    const seen = new Set<number>();
    for (const match of trimmed.matchAll(IMAGE_PLACEHOLDER_REGEX)) {
      const id = Number(match[1]);
      if (seen.has(id)) continue;
      const entry = cmd.pastedContents[id];
      if (entry && entry.type === 'image') {
        seen.add(id);
        referencedImageIds.push(id);
      }
    }
    if (referencedImageIds.length === 0) {
      return trimmed;
    }
    const freshIds = imagePasteTarget.reserveImagePasteIds(
      referencedImageIds.length,
    );
    const idMap = new Map<number, number>();
    for (let i = 0; i < referencedImageIds.length; i++) {
      const oldId = referencedImageIds[i]!;
      const newId = freshIds[i]!;
      const entry = cmd.pastedContents[oldId]!;
      idMap.set(oldId, newId);
      imagePasteTarget.addImagePaste(newId, { ...entry, id: newId });
    }
    return trimmed.replace(IMAGE_PLACEHOLDER_REGEX, (match, rawId: string) => {
      const mapped = idMap.get(Number(rawId));
      return mapped !== undefined ? `[Image #${mapped}]` : match;
    });
  }

  if (!Array.isArray(cmd.prompt)) {
    return '';
  }
  if (!imagePasteTarget) {
    return formatQueuedPromptPreview(cmd.prompt);
  }

  let base64ImageCount = 0;
  for (const block of cmd.prompt) {
    if (block.type === 'image' && block.source.type === 'base64') {
      base64ImageCount += 1;
    }
  }
  const freshIds =
    base64ImageCount > 0
      ? imagePasteTarget.reserveImagePasteIds(base64ImageCount)
      : [];
  let imageIndex = 0;
  const imageTags: string[] = [];
  const textParts: string[] = [];
  for (const block of cmd.prompt) {
    if (block.type === 'text') {
      const trimmed = block.text.trim();
      if (trimmed) {
        textParts.push(trimmed);
      }
    } else if (block.type === 'image') {
      if (block.source.type === 'base64') {
        const newId = freshIds[imageIndex++]!;
        const source = block.source as {
          type: 'base64';
          data: string;
          mediaType?: string;
          media_type?: string;
        };
        imagePasteTarget.addImagePaste(newId, {
          id: newId,
          type: 'image',
          content: source.data,
          mediaType: source.mediaType ?? source.media_type,
          filename: 'Pasted image',
        });
        imageTags.push(`[Image #${newId}]`);
      } else {
        imageTags.push('[Image]');
      }
    }
  }
  let consumedTagIndex = 0;
  const combinedText = textParts
    .join(' ')
    .trim()
    .replace(IMAGE_PLACEHOLDER_REGEX, (match) =>
      consumedTagIndex < imageTags.length
        ? imageTags[consumedTagIndex++]!
        : match,
    );
  const remainingTags = imageTags.slice(consumedTagIndex);
  if (remainingTags.length === 0) {
    return combinedText;
  }
  return combinedText
    ? `${combinedText} ${remainingTags.join(' ')}`
    : remainingTags.join(' ');
}

export interface UseUserMessageQueueReturn {
  messageQueue: string[];
  addMessage: (
    message: string,
    options?: {
      pastedContents?: Record<number, PastedContent>;
      preExpansionText?: string;
      uuid?: string;
      suppressWorkflowKeyword?: boolean;
    },
  ) => void;
  clearQueue: () => void;
  getQueuedMessagesText: () => string;
  popAllMessages: (
    imagePasteTarget?: PopQueuedMessagesImageTarget,
  ) => string | undefined;
}

/**
 * Subscribes to the unified command queue and projects user prompts (both
 * local and bridge-origin) as a display-only string[] for QueuedMessageDisplay.
 * Also exposes the queue mutators (enqueue/clear/pop) the UI needs.
 *
 * Task notifications and agent-targeted commands are filtered out — only
 * raw user prompts surface here.
 */
export function useUserMessageQueue(
  shouldSkipSlashCommands?: (message: string) => boolean,
  sessionId?: string,
): UseUserMessageQueueReturn {
  const commandQueueSnapshot = useSyncExternalStore(
    subscribeToCommandQueue,
    getCommandQueueSnapshot,
  );

  const isMatchingUserPrompt = useCallback(
    (cmd: QueuedCommand) =>
      isQueuedUserPrompt(cmd) &&
      (!sessionId || cmd.sessionId === undefined || cmd.sessionId === sessionId),
    [sessionId],
  );

  const messageQueue = useMemo<string[]>(
    () =>
      commandQueueSnapshot
        .filter(isMatchingUserPrompt)
        .map((cmd) => formatQueuedPromptPreview(cmd.prompt))
        .filter(Boolean),
    [commandQueueSnapshot, isMatchingUserPrompt],
  );

  const addMessage = useCallback(
    (
      message: string,
      options?: {
        pastedContents?: Record<number, PastedContent>;
        preExpansionText?: string;
        uuid?: string;
        suppressWorkflowKeyword?: boolean;
      },
    ) => {
      const trimmed = message.trim();
      if (trimmed) {
        enqueueCommand({
          prompt: trimmed,
          commandMode: 'prompt',
          priority: 'next',
          queueId: randomUUID(),
          ...(sessionId ? { sessionId } : {}),
          origin: { kind: 'human' },
          ...(shouldSkipSlashCommands?.(trimmed)
            ? { skipSlashCommands: true }
            : {}),
          ...(options?.pastedContents
            ? { pastedContents: options.pastedContents }
            : {}),
          ...(options?.preExpansionText
            ? { preExpansionPrompt: options.preExpansionText }
            : {}),
          ...(options?.uuid ? { uuid: options.uuid } : {}),
          ...(options?.suppressWorkflowKeyword
            ? { suppressWorkflowKeyword: true }
            : {}),
        });
      }
    },
    [shouldSkipSlashCommands, sessionId],
  );

  const getQueuedMessagesText = useCallback(() => {
    if (messageQueue.length === 0) return '';
    return messageQueue.join('\n\n');
  }, [messageQueue]);

  const popAllMessages = useCallback(
    (imagePasteTarget?: PopQueuedMessagesImageTarget) => {
      const matched = removeByFilter(isMatchingUserPrompt);
      if (matched.length === 0) return undefined;
      const joined = matched
        .map((cmd) => materializePoppedCommand(cmd, imagePasteTarget))
        .filter(Boolean)
        .join('\n\n');
      return joined || undefined;
    },
    [isMatchingUserPrompt],
  );

  return {
    messageQueue,
    addMessage,
    clearQueue: clearCommandQueue,
    getQueuedMessagesText,
    popAllMessages,
  };
}
