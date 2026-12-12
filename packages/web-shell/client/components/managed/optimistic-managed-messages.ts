/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptFile, PromptImage } from '../../adapters/promptTypes';
import type { Message, UserMessage } from '../../adapters/types';
import type {
  ManagedAgentSessionEvent,
  ManagedInputBlock,
} from './managed-agent-provider';
import { managedInputText } from './managed-input';

export interface OptimisticManagedMessage {
  readonly id: string;
  readonly sessionId: string | undefined;
  readonly turnId?: string;
  readonly afterEventId: number;
  readonly message: UserMessage;
}

export function createOptimisticManagedMessage(params: {
  id: string;
  sessionId: string | undefined;
  afterEventId: number;
  text: string;
  input?: readonly ManagedInputBlock[];
  images?: readonly PromptImage[];
  files?: readonly PromptFile[];
  at?: number;
}): OptimisticManagedMessage {
  const timestamp = params.at ?? Date.now();
  let content = params.text;
  let images: UserMessage['images'];
  let files: UserMessage['files'];

  if (params.input && params.input.length > 0) {
    content = managedInputText(params.input);
    const extractedImages = params.input.flatMap((block) =>
      block.type === 'input_image'
        ? [
            {
              data: block.data,
              mimeType:
                block.mime_type === 'image/jpg'
                  ? 'image/jpeg'
                  : block.mime_type,
            },
          ]
        : [],
    );
    const extractedFiles = params.input.flatMap((block) =>
      block.type === 'input_file'
        ? [
            {
              name: block.name,
              text: block.text,
              mimeType: block.mime_type,
            },
          ]
        : [],
    );
    if (extractedImages.length > 0) images = extractedImages;
    if (extractedFiles.length > 0) files = extractedFiles;
  } else {
    if (params.images && params.images.length > 0) {
      images = params.images.map(({ data, media_type }) => ({
        data,
        mimeType:
          media_type === 'image/jpg' ? 'image/jpeg' : media_type || 'image/png',
      }));
    }
    if (params.files && params.files.length > 0) {
      files = params.files.map((file) => ({
        name: file.name,
        mimeType: file.media_type || 'text/plain',
        ...(file.text !== undefined ? { text: file.text } : {}),
        ...(file.data !== undefined ? { data: file.data } : {}),
      }));
    }
  }

  return {
    id: params.id,
    sessionId: params.sessionId,
    afterEventId: params.afterEventId,
    message: {
      id: params.id,
      role: 'user',
      content,
      timestamp,
      ...(images ? { images } : {}),
      ...(files ? { files } : {}),
    },
  };
}

export function hasReconciledManagedOptimisticMessage(
  optimistic: OptimisticManagedMessage,
  events: readonly ManagedAgentSessionEvent[],
): boolean {
  if (optimistic.turnId) {
    return events.some(
      (event) =>
        event.type === 'accepted' && event.turnId === optimistic.turnId,
    );
  }
  return events.some(
    (event) => event.type === 'accepted' && event.id > optimistic.afterEventId,
  );
}

export function appendOptimisticManagedMessage(
  messages: readonly Message[],
  optimistic: OptimisticManagedMessage | undefined,
  currentSessionId: string | undefined,
  events: readonly ManagedAgentSessionEvent[],
): readonly Message[] {
  if (!optimistic || optimistic.sessionId !== currentSessionId) {
    return messages;
  }
  if (
    optimistic.sessionId !== undefined &&
    hasReconciledManagedOptimisticMessage(optimistic, events)
  ) {
    return messages;
  }
  return [...messages, optimistic.message];
}
