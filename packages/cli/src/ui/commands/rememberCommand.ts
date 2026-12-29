/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildBareRememberPrompt,
  buildManagedRememberPrompt,
} from '@qwen-code/qwen-code-core/memory/remember.js';
import { t } from '../../i18n/index.js';
import { MessageType } from '../types.js';
import { getMemoryAdvisoryNotice } from '../utils/memory-advisory.js';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';

export const rememberCommand: SlashCommand = {
  name: 'remember',
  get description() {
    return t('Save a durable memory to the memory system.');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'acp'] as const,
  argumentHint: '<text to remember>',
  action: (context: CommandContext, args): SlashCommandActionReturn | void => {
    const fact = args.trim();
    if (!fact) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Usage: /remember <text to remember>'),
      };
    }

    const config = context.services.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    context.ui?.addItem(
      {
        type: MessageType.INFO,
        text: getMemoryAdvisoryNotice(),
      },
      Date.now(),
    );

    const useManagedMemory = config?.isManagedMemoryAvailable() ?? false;

    if (useManagedMemory) {
      return {
        type: 'submit_prompt',
        content: buildManagedRememberPrompt(fact, config.getProjectRoot(), {
          projectMemoryOwner: config.getProjectMemoryOwner?.(),
        }),
      };
    }

    // --bare mode: ask the agent to save to QWEN.md using its native
    // file tools.
    return {
      type: 'submit_prompt',
      content: buildBareRememberPrompt(fact),
      refreshContextFilesOnWrite: true,
    };
  },
};
