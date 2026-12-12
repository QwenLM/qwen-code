/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { getAutoMemoryRoot } from '@qwen-code/qwen-code-core/memory/paths.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { t } from '../../i18n/index.js';
import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';

export const dreamCommand: SlashCommand = {
  name: 'dream',
  get description() {
    return t('Consolidate managed auto-memory topic files.');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'acp'] as const,
  action: async (context) => {
    const config = context.services.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    try {
      const projectRoot = config.getProjectRoot();
      const owner = config.getProjectMemoryOwner?.();
      const sessionId = config.getSessionId();

      // Structured recall mode forbids the main model from touching
      // managed-memory paths with general file tools, which the prompt-
      // submission consolidation flow requires — run the runtime-managed
      // dream (forked agent + operations apply + index rebuild) instead.
      if (config.getMemoryRecallMode?.() === 'structured') {
        const result = await config
          .getMemoryManager()
          .runManualDream(
            projectRoot,
            config,
            sessionId,
            undefined,
            context.abortSignal,
          );
        return {
          type: 'message',
          messageType: 'info',
          content: result.systemMessage ?? t('Dream completed.'),
        };
      }

      const memoryRoot = getAutoMemoryRoot(projectRoot, owner);
      const transcriptDir = path.join(
        new Storage(projectRoot).getProjectDir(),
        'chats',
      );

      const prompt = config
        .getMemoryManager()
        .buildConsolidationPrompt(memoryRoot, transcriptDir);

      const recordDream = async () =>
        config
          .getMemoryManager()
          .writeDreamManualRun(projectRoot, sessionId, undefined, owner);

      if (context.executionMode === 'acp') {
        recordDream().catch(() => {});
        return { type: 'submit_prompt', content: prompt };
      }

      return {
        type: 'submit_prompt',
        content: prompt,
        onComplete: recordDream,
      };
    } catch (error) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Failed to process /dream: {{message}}', {
          message: error instanceof Error ? error.message : String(error),
        }),
      };
    }
  },
};
