/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Generation-configuration settings under `model.generationConfig`.
 * Extracted from settingsSchema.ts so that file stays under its
 * TS file-size ratchet ceiling (scripts/ts-file-size-ratchet.json).
 */
export const GENERATION_CONFIG_SETTINGS = {
  cumulativeStreamingDeltas: {
    type: 'boolean',
    label: 'Cumulative Streaming Deltas',
    category: 'Generation Configuration',
    requiresRestart: false,
    default: undefined as boolean | undefined,
    description:
      'Controls cumulative-snapshot delta normalization for OpenAI Chat Completions streaming responses (does not apply to the OpenAI Responses wire). Unset enables normalization only for DashScope-compatible routes known to re-send accumulated text and leaves standard OpenAI-compatible endpoints off (incremental deltas passed verbatim). Set true only for other snapshot-style routes that re-send full accumulated text in each delta, or false to force incremental passthrough (QwenLM/qwen-code#19435).',
    parentKey: 'generationConfig',
    showInDialog: false,
  },
} as const;
