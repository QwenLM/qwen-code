/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, type RefObject } from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { Message } from '../../adapters/types';
import type { MessageListHandle } from '../MessageList';
import type { UsageNavigationResolver } from './UsageHistory';

function indexUsageMessages(
  blocks: readonly DaemonTranscriptBlock[],
  messages: readonly Message[],
) {
  const counts = new Map<string, number>();
  const promptIdByBlock = new Map<string, string>();
  const blockTextByPrompt = new Map<string, string>();
  for (const block of blocks) {
    if (block.kind !== 'user' || !block.promptId) continue;
    counts.set(block.promptId, (counts.get(block.promptId) ?? 0) + 1);
    promptIdByBlock.set(block.id, block.promptId);
    const raw = typeof block.text === 'string' ? block.text : '';
    const compact = raw.replace(/\s+/g, ' ').trim();
    if (compact && !blockTextByPrompt.has(block.promptId)) {
      blockTextByPrompt.set(block.promptId, compact);
    }
  }
  const result = new Map<string, string>();
  const texts = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'user') continue;
    for (const blockId of message.sourceBlockIds ?? []) {
      const promptId = promptIdByBlock.get(blockId);
      if (promptId && counts.get(promptId) === 1 && !result.has(promptId)) {
        result.set(promptId, message.id);
        const compact = (
          typeof message.content === 'string' ? message.content : ''
        )
          .replace(/\s+/g, ' ')
          .trim();
        const preview = compact || blockTextByPrompt.get(promptId);
        if (preview) texts.set(promptId, preview);
      }
    }
  }
  for (const [promptId, text] of blockTextByPrompt) {
    if (counts.get(promptId) === 1 && !texts.has(promptId)) {
      texts.set(promptId, text);
    }
  }
  return { usageMessageByPrompt: result, promptTextByPrompt: texts };
}

/**
 * Resolves a usage-history turn to the chat message that started it. A prompt
 * repeated by several blocks has no single target, so it stays unlinked.
 *
 * The transcript is read through getters instead of being subscribed: indexing
 * it during the shell root's render would re-subscribe the root to every
 * streamed block, which is the cost the sparse transcript summary avoids.
 * Callers resolve once per history row, so the index is cached per transcript
 * version rather than rebuilt per row.
 */
export function useUsageNavigation(
  getBlocks: () => readonly DaemonTranscriptBlock[],
  getMessages: () => readonly Message[],
  connection: { sessionId?: string; workspaceCwd?: string },
  messageListRef: RefObject<MessageListHandle | null>,
  panelCoversChat: boolean,
  closeArtifactPanel: () => void,
): UsageNavigationResolver {
  // Blocks are copy-on-write, so their identity names a transcript version.
  // These indexes feed only on user messages: ids, source block ids and prompt
  // text do not change with language or background-agent overlays.
  const cacheRef = useRef<{
    blocks: readonly DaemonTranscriptBlock[];
    index: ReturnType<typeof indexUsageMessages>;
  } | null>(null);
  const indexForCurrentTranscript = useCallback(() => {
    const blocks = getBlocks();
    const cached = cacheRef.current;
    if (cached && cached.blocks === blocks) return cached.index;
    const index = indexUsageMessages(blocks, getMessages());
    cacheRef.current = { blocks, index };
    return index;
  }, [getBlocks, getMessages]);
  const matchesSession = useCallback(
    (status: Parameters<UsageNavigationResolver>[0]) =>
      status.sessionId === connection.sessionId &&
      (connection.workspaceCwd === undefined ||
        status.workspaceCwd === connection.workspaceCwd),
    [connection.sessionId, connection.workspaceCwd],
  );
  const resolve = useCallback<UsageNavigationResolver>(
    (status, promptId) => {
      if (!matchesSession(status)) return undefined;
      const id = indexForCurrentTranscript().usageMessageByPrompt.get(promptId);
      if (!id) return undefined;
      return () => {
        if (panelCoversChat) {
          closeArtifactPanel();
          requestAnimationFrame(() =>
            messageListRef.current?.scrollToMessage(id),
          );
          return;
        }
        messageListRef.current?.scrollToMessage(id);
      };
    },
    [
      matchesSession,
      indexForCurrentTranscript,
      panelCoversChat,
      closeArtifactPanel,
      messageListRef,
    ],
  );
  resolve.getPromptPreview = (status, promptId) => {
    if (!matchesSession(status)) return undefined;
    return indexForCurrentTranscript().promptTextByPrompt.get(promptId);
  };
  return resolve;
}
