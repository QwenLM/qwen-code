/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** The mid-stream retry budget of `model.generationConfig` (#21400). */
export const STREAM_RETRY_GENERATION_CONFIG_SETTINGS = {
  streamReplayMaxRetries: {
    type: 'number' as const,
    label: 'Stream Replay Max Retries',
    category: 'Generation Configuration',
    requiresRestart: false,
    default: undefined as number | undefined,
    description:
      'Maximum number of replays of a stream that a transport error cut before any content was delivered. Default: 2.',
    minimum: 0,
    parentKey: 'generationConfig',
    showInDialog: false,
  },
  streamContinuationMaxRetries: {
    type: 'number' as const,
    label: 'Stream Continuation Max Retries',
    category: 'Generation Configuration',
    requiresRestart: false,
    default: undefined as number | undefined,
    description:
      'Maximum number of continuations of a stream that a transport error cut after content was delivered. Default: 3.',
    minimum: 0,
    parentKey: 'generationConfig',
    showInDialog: false,
  },
  streamRetryInitialDelayMs: {
    type: 'number' as const,
    label: 'Stream Retry Initial Delay',
    category: 'Generation Configuration',
    requiresRestart: false,
    default: undefined as number | undefined,
    description:
      'Initial delay in milliseconds before a mid-stream replay or continuation; it doubles with each attempt. Default: 1000.',
    minimum: 1,
    parentKey: 'generationConfig',
    showInDialog: false,
  },
  streamRetryMaxDelayMs: {
    type: 'number' as const,
    label: 'Stream Retry Max Delay',
    category: 'Generation Configuration',
    requiresRestart: false,
    default: undefined as number | undefined,
    description:
      'Maximum delay in milliseconds before a mid-stream replay or continuation. Default: 30000.',
    minimum: 1,
    parentKey: 'generationConfig',
    showInDialog: false,
  },
};
