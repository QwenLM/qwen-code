/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

export const minimaxTokenPlanProvider: ProviderConfig = {
  id: 'minimax-token-plan',
  label: 'MiniMax Token Plan',
  description: 'Quick setup for MiniMax Token Plan models',
  protocol: AuthType.USE_OPENAI,
  baseUrl: [
    {
      id: 'international',
      label: 'International',
      url: 'https://api.minimax.io/v1',
      documentationUrl: 'https://www.minimax.io/platform',
    },
    {
      id: 'china',
      label: 'China',
      url: 'https://api.minimaxi.com/v1',
      documentationUrl: 'https://platform.minimaxi.com',
    },
  ],
  envKey: 'MINIMAX_API_KEY',
  models: [
    {
      id: 'MiniMax-M4',
      contextWindowSize: 1000000,
      modalities: { image: true, video: true },
    },
    {
      id: 'DeepSeek-Flash',
      contextWindowSize: 1000000,
      modalities: { image: true },
    },
    {
      id: 'MiniMax-M3',
      contextWindowSize: 1000000,
      modalities: { image: true, video: true },
    },
    { id: 'MiniMax-M2.7', contextWindowSize: 204800 },
    { id: 'MiniMax-M2.7-highspeed', contextWindowSize: 204800 },
    { id: 'MiniMax-M2.5', contextWindowSize: 196608 },
    { id: 'MiniMax-M2.5-highspeed', contextWindowSize: 196608 },
    { id: 'image-01', imageOnly: true },
    { id: 'image-01-live', imageOnly: true },
  ],
  modelsEditable: true,
  modelNamePrefix: 'MiniMax',
  uiGroup: 'third-party',
};
