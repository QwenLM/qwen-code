/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import type { HistoryItemCompression } from '../types.js';
import { MessageType } from '../types.js';
import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

// Estimated counts (#9309) get a '~' prefix so structured/headless consumers
// don't treat locally estimated numbers as API-reported token counts.
const formatTokenCount = (count: number, isEstimated?: boolean) =>
  isEstimated ? `~${count}` : String(count);

export const compressFastCommand: SlashCommand = {
  name: 'compress-fast',
  get description() {
    return t(
      'Fast context compression without AI. Strips old tool outputs and thinking parts.',
    );
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context) => {
    const { ui } = context;
    const executionMode = context.executionMode ?? 'interactive';

    if (executionMode === 'interactive' && ui.pendingItem) {
      ui.addItem(
        {
          type: MessageType.ERROR,
          text: t('Already compressing, wait for previous request to complete'),
        },
        Date.now(),
      );
      return;
    }

    if (context.invocation?.args?.trim()) {
      return {
        type: 'message',
        messageType: 'info',
        content: t('The /compress-fast command does not accept arguments.'),
      };
    }

    const pendingMessage: HistoryItemCompression = {
      type: MessageType.COMPRESSION,
      compression: {
        isPending: true,
        originalTokenCount: null,
        newTokenCount: null,
        compressionStatus: null,
      },
    };

    const config = context.services.config;
    const llmClient = config?.getLlmClient();
    if (!config || !llmClient) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    const doCompress = async () => await llmClient.tryCompressChatFast();

    if (executionMode === 'acp') {
      const messages = async function* () {
        try {
          yield {
            messageType: 'info' as const,
            content: 'Compressing context (fast)...',
            contextCompression: { phase: 'progress' as const },
          };
          const compressed = await doCompress();
          if (
            !compressed ||
            compressed.compressionStatus === CompressionStatus.NOOP
          ) {
            yield {
              messageType: 'info' as const,
              content: t('No compression needed.'),
              // Terminal phase, so the client replaces its "compressing" row
              // instead of leaving it to be merged into this frame's text.
              contextCompression: { phase: 'noop' as const },
            };
            return;
          }
          yield {
            messageType: 'info' as const,
            content: `Context compressed (${formatTokenCount(compressed.originalTokenCount, compressed.originalTokenCountIsEstimated)} -> ${formatTokenCount(compressed.newTokenCount, compressed.newTokenCountIsEstimated)}).`,
            contextCompression: {
              phase: 'done' as const,
              originalTokenCount: compressed.originalTokenCount,
              newTokenCount: compressed.newTokenCount,
              // An omitted flag travels as `false`, which is how the daemon's
              // own banner reads it (`isEstimated ? '~' : ''`). Core is more
              // conservative about an omitted flag (`?? true`, #9309).
              originalTokenCountIsEstimated:
                compressed.originalTokenCountIsEstimated ?? false,
              newTokenCountIsEstimated:
                compressed.newTokenCountIsEstimated ?? false,
            },
          };
        } catch (e) {
          yield {
            messageType: 'error' as const,
            content: t('Failed to compress chat history: {{error}}', {
              error: e instanceof Error ? e.message : String(e),
            }),
          };
        }
      };

      return { type: 'stream_messages', messages: messages() };
    }

    try {
      if (executionMode === 'interactive') {
        ui.setPendingItem(pendingMessage);
      }

      const compressed = await doCompress();

      if (
        !compressed ||
        compressed.compressionStatus === CompressionStatus.NOOP
      ) {
        if (executionMode === 'interactive') {
          ui.addItem(
            {
              type: MessageType.INFO,
              text: t('No compression needed.'),
            },
            Date.now(),
          );
          return;
        }

        return {
          type: 'message',
          messageType: 'info',
          content: t('No compression needed.'),
        };
      }

      if (executionMode === 'interactive') {
        ui.addItem(
          {
            type: MessageType.COMPRESSION,
            compression: {
              isPending: false,
              originalTokenCount: compressed.originalTokenCount,
              newTokenCount: compressed.newTokenCount,
              compressionStatus: compressed.compressionStatus,
              compressionKind: 'fast',
              originalTokenCountIsEstimated:
                compressed.originalTokenCountIsEstimated,
              newTokenCountIsEstimated: compressed.newTokenCountIsEstimated,
            },
          } as HistoryItemCompression,
          Date.now(),
        );
        return;
      }

      return {
        type: 'message',
        messageType: 'info',
        content: `Context compressed (${formatTokenCount(compressed.originalTokenCount, compressed.originalTokenCountIsEstimated)} -> ${formatTokenCount(compressed.newTokenCount, compressed.newTokenCountIsEstimated)}).`,
      };
    } catch (e) {
      if (executionMode === 'interactive') {
        ui.addItem(
          {
            type: MessageType.ERROR,
            text: t('Failed to compress chat history: {{error}}', {
              error: e instanceof Error ? e.message : String(e),
            }),
          },
          Date.now(),
        );
        return;
      }

      return {
        type: 'message',
        messageType: 'error',
        content: t('Failed to compress chat history: {{error}}', {
          error: e instanceof Error ? e.message : String(e),
        }),
      };
    } finally {
      if (executionMode === 'interactive') {
        ui.setPendingItem(null);
      }
    }
  },
};
