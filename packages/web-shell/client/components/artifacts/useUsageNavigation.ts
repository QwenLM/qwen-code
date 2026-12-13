/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, type RefObject } from 'react';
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
  const usageMessageByPrompt = useMemo(() => {
    const counts = new Map<string, number>();
    const promptIdByBlock = new Map<string, string>();
    for (const block of blocks) {
      if (block.kind !== 'user' || !block.promptId) continue;
      counts.set(block.promptId, (counts.get(block.promptId) ?? 0) + 1);
      promptIdByBlock.set(block.id, block.promptId);
    }
    const result = new Map<string, string>();
    for (const message of messages) {
      if (message.role !== 'user') continue;
      for (const blockId of message.sourceBlockIds ?? []) {
        const promptId = promptIdByBlock.get(blockId);
        if (promptId && counts.get(promptId) === 1 && !result.has(promptId)) {
          result.set(promptId, message.id);
        }
      }
    }
    return result;
  }, [blocks, messages]);
  return useCallback<UsageNavigationResolver>(
    (status, promptId) => {
      if (
        status.sessionId !== connection.sessionId ||
        (connection.workspaceCwd !== undefined &&
          status.workspaceCwd !== connection.workspaceCwd)
      )
        return undefined;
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
    },
    [
      connection.sessionId,
      connection.workspaceCwd,
      usageMessageByPrompt,
      panelCoversChat,
      closeArtifactPanel,
      messageListRef,
    ],
  );
}
