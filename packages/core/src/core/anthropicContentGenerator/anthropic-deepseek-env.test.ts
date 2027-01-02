/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import {
  readBody,
  startHttpServer,
} from '../../test-utils/mcp-oauth-runtime-fixtures.js';
import { AuthType } from '../../utils/auth-type.js';
import { preloadRuntimeFetchModule } from '../../utils/runtimeFetchOptions.js';
import { AnthropicContentGenerator } from './anthropicContentGenerator.js';

it('uses the SDK endpoint for DeepSeek effort and budget when only ANTHROPIC_BASE_URL is set', async () => {
  await preloadRuntimeFetchModule();
  const model = 'DeepSeek/deepseek-v4.1-flash';
  const bodies: unknown[] = [];
  const server = await startHttpServer(async (req, res) => {
    bodies.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
  });
  try {
    vi.stubEnv('ANTHROPIC_BASE_URL', server.baseUrl);
    const generator = new AnthropicContentGenerator(
      {
        model,
        authType: AuthType.USE_ANTHROPIC,
        apiKey: 'test-key',
        reasoning: { effort: 'max' },
        samplingParams: { max_tokens: 8_192 },
        maxRetries: 0,
      },
      {
        getProxy: () => undefined,
        getCliVersion: () => 'test',
        getStaticSystemPrefix: () => undefined,
      } as unknown as Config,
    );
    const request = { model, contents: 'hi' };
    await generator.generateContent(request);
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://api.deepseek.com/anthropic');
    await generator.generateContent(request);
    const expected = {
      max_tokens: 8_192,
      output_config: { effort: 'max' },
      thinking: { type: 'enabled', budget_tokens: 8_191 },
    };
    expect(bodies).toMatchObject([expected, expected]);
  } finally {
    vi.unstubAllEnvs();
    await server.close();
  }
});
