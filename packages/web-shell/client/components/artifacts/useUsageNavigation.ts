/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, type RefObject } from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { Message } from '../../adapters/types';
import type { MessageListHandle } from '../MessageList';
import type { UsageNavigationResolver } from './UsageHistory';

/**
 * Resolves a usage-history turn to the chat message that started it. A prompt
 * repeated by several blocks has no single target, so it stays unlinked.
 */
export function useUsageNavigation(
  blocks: readonly DaemonTranscriptBlock[],
  messages: readonly Message[],
  connection: { sessionId?: string; workspaceCwd?: string },
  messageListRef: RefObject<MessageListHandle | null>,
  panelCoversChat: boolean,
  closeArtifactPanel: () => void,
): UsageNavigationResolver {
  const { usageMessageByPrompt, promptTextByPrompt } = useMemo(() => {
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
  }, [blocks, messages]);
  return useMemo<UsageNavigationResolver>(() => {
    const matchesSession = (status: Parameters<UsageNavigationResolver>[0]) =>
      status.sessionId === connection.sessionId &&
      (connection.workspaceCwd === undefined ||
        status.workspaceCwd === connection.workspaceCwd);
    const resolve: UsageNavigationResolver = (status, promptId) => {
      if (!matchesSession(status)) return undefined;
      const id = usageMessageByPrompt.get(promptId);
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
    };
    resolve.getPromptPreview = (status, promptId) => {
      if (!matchesSession(status)) return undefined;
      return promptTextByPrompt.get(promptId);
    };
    return resolve;
  }, [
    connection.sessionId,
    connection.workspaceCwd,
    usageMessageByPrompt,
    promptTextByPrompt,
    panelCoversChat,
    closeArtifactPanel,
    messageListRef,
  ]);
}
