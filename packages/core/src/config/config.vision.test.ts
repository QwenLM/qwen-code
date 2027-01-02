/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { shouldRunVisionBridge } from '../services/visionBridge/vision-bridge-service.js';
import { AuthType } from '../utils/auth-type.js';
import { Config } from './config.js';

vi.mock('../core/contentGenerator.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/contentGenerator.js')>()),
  createContentGenerator: vi.fn().mockResolvedValue({
    generateContent: vi.fn(),
    generateContentStream: vi.fn(),
    embedContent: vi.fn(),
  }),
}));

afterEach(() => vi.unstubAllEnvs());

it('stops bridging images after switching to a vision-capable provider model', async () => {
  vi.stubEnv('TEXT_KEY', 'text-key');
  vi.stubEnv('VISION_KEY', 'vision-key');
  const baseUrl = 'https://api.example.com/v1';
  const config = new Config({
    cwd: process.cwd(),
    targetDir: process.cwd(),
    debugMode: false,
    authType: AuthType.USE_OPENAI,
    model: 'custom-text',
    modelProvidersConfig: {
      openai: [
        { id: 'custom-text', baseUrl, envKey: 'TEXT_KEY' },
        {
          id: 'custom-vlm',
          baseUrl,
          envKey: 'VISION_KEY',
          capabilities: { vision: true },
        },
        {
          id: 'bridge-model',
          baseUrl,
          envKey: 'VISION_KEY',
          capabilities: { vision: true },
        },
      ],
    },
  });

  await config.refreshAuth(AuthType.USE_OPENAI);
  expect(shouldRunVisionBridge(config)).toBe(true);

  await config.switchModel(AuthType.USE_OPENAI, 'custom-vlm');
  expect(config.getDefaultVisionBridgeModel()).toBeDefined();
  expect(config.getEffectiveInputModalities()).toEqual({ image: true });
  expect(shouldRunVisionBridge(config)).toBe(false);
});
