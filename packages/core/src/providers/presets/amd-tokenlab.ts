/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

export const AMD_TOKENLAB_ENV_KEY = 'AMD_TOKENLAB_API_KEY';
export const AMD_TOKENLAB_BASE_URL = 'https://api.tokenlab.amd.com/v1';

export const amdTokenLabProvider: ProviderConfig = {
  id: 'amd-tokenlab',
  label: 'AMD Token Lab (Global) API Key',
  description:
    'Free beta for AMD AI Developer Program members, served on AMD Instinct GPUs (DeepSeek-V4.1-Flash, Qwen3.8-27B)',
  protocol: AuthType.USE_OPENAI,
  baseUrl: AMD_TOKENLAB_BASE_URL,
  envKey: AMD_TOKENLAB_ENV_KEY,
  // Token Lab serves the OpenAI Chat Completions API (no Responses API).
  // The DeepSeek and Qwen routes take a top-level `reasoning_effort`
  // (including `none` to turn thinking off). The remaining models reason
  // with server-side defaults, so the preset carries only their context
  // window and input modalities. MiniCPM-V-4.7-1B is served too but is left
  // out: its tool calling is not reliable enough for the agent loop.
  models: [
    {
      id: 'DeepSeek-V4.1-Flash',
      contextWindowSize: 1048576,
      capabilities: {
        reasoning: {
          thinking: true,
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          disableField: 'reasoning_effort',
        },
      },
      modalities: { image: true },
    },
    {
      id: 'DeepSeek-V4-Flash',
      contextWindowSize: 1048576,
      capabilities: {
        reasoning: {
          thinking: true,
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          disableField: 'reasoning_effort',
        },
      },
    },
    {
      id: 'Qwen3.8-27B',
      contextWindowSize: 262144,
      capabilities: {
        reasoning: {
          thinking: true,
          efforts: ['low', 'medium', 'xhigh'],
          defaultEffort: 'xhigh',
          disableField: 'reasoning_effort',
        },
      },
      modalities: { image: true },
    },
    {
      id: 'Gemma-4-31B-IT',
      contextWindowSize: 262144,
      modalities: { image: true },
    },
    {
      id: 'MiniCPM-V-4.7-35B-A3B',
      contextWindowSize: 262144,
      modalities: { image: true },
    },
    { id: 'MiniCPM5-2B', contextWindowSize: 131072 },
  ],
  modelsEditable: true,
  modelNamePrefix: 'AMD Token Lab',
  ownsModel: (model) => {
    if (model.envKey !== AMD_TOKENLAB_ENV_KEY) return false;
    try {
      return new URL(model.baseUrl ?? '').hostname === 'api.tokenlab.amd.com';
    } catch {
      return false;
    }
  },
  // Token Lab's gateway records `X-Source` as the request's client.
  customHeaders: {
    'X-Source': 'qwen-code',
  },
  documentationUrl: 'https://notebooks.amd.com/tokenlab',
  uiGroup: 'third-party',
};
