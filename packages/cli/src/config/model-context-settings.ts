/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatCompressionSettings } from '@qwen-code/qwen-code-core';

export const modelContextSettings = {
  chatCompression: {
    type: 'object',
    label: 'Chat Compression',
    category: 'Model',
    requiresRestart: false,
    default: undefined as ChatCompressionSettings | undefined,
    description: 'Chat compression settings.',
    showInDialog: false,
    properties: {
      strategy: {
        type: 'enum',
        label: 'Chat Compression Strategy',
        category: 'Model',
        requiresRestart: true,
        default: 'summary' as const,
        description:
          'Choose summary compression or local notes with history recovery. Restart Qwen Code to apply.',
        showInDialog: true,
        options: [
          { value: 'summary', label: 'Summary' },
          { value: 'notes', label: 'Notes and History' },
        ],
      },
      imageTokenEstimate: {
        type: 'number',
        label: 'Image Token Estimate',
        category: 'Model',
        requiresRestart: true,
        default: undefined as number | undefined,
        showInDialog: false,
      },
      maxRecentFilesToRetain: {
        type: 'number',
        label: 'Recent Files to Retain',
        category: 'Model',
        requiresRestart: true,
        default: undefined as number | undefined,
        showInDialog: false,
      },
      maxRecentImagesToRetain: {
        type: 'number',
        label: 'Recent Images to Retain',
        category: 'Model',
        requiresRestart: true,
        default: undefined as number | undefined,
        showInDialog: false,
      },
      enableScreenshotTrigger: {
        type: 'boolean',
        label: 'Screenshot Compression Trigger',
        category: 'Model',
        requiresRestart: true,
        default: undefined as boolean | undefined,
        showInDialog: false,
      },
      screenshotTriggerThreshold: {
        type: 'number',
        label: 'Screenshot Compression Threshold',
        category: 'Model',
        requiresRestart: true,
        default: undefined as number | undefined,
        showInDialog: false,
      },
      imagePayloadThreshold: {
        type: 'number',
        label: 'Image Payload Threshold',
        category: 'Model',
        requiresRestart: true,
        default: undefined as number | undefined,
        showInDialog: false,
      },
    },
  },
  sessionTokenLimit: {
    type: 'number',
    label: 'Session Token Limit',
    category: 'Model',
    requiresRestart: false,
    default: undefined as number | undefined,
    description: 'The maximum number of tokens allowed in a session.',
    showInDialog: false,
  },
} as const;
