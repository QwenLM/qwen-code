/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { refreshMemoryInstruction } from '@qwen-code/qwen-code-core/memory/refresh.js';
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
      const sessionId = config.getSessionId();

      // Always run manual /dream through the runtime-managed forked worker
      // so consolidation shares the lock, deterministic pinned/archive/shell
      // permission boundaries, operation validation, and index rebuild across
      // both legacy and structured recall modes.
      const result = await config
        .getMemoryManager()
        .runManualDream(
          projectRoot,
          config,
          sessionId,
          undefined,
          context.abortSignal,
        );
      const hasChanges =
        result.createdEntries + result.updatedEntries + result.deletedEntries >
          0 ||
        result.touchedTopics.length > 0 ||
        result.hasFilesystemChanges === true;
      if (hasChanges && !context.abortSignal?.aborted) {
        await refreshMemoryInstruction(config, {
          logContext: 'manual dream',
        });
      }
      return {
        type: 'message',
        messageType: 'info',
        content: result.systemMessage ?? t('Dream completed.'),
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
