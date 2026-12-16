/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import { AuthType } from '../contentGenerator.js';
import { observeRequestDispatch } from '../loggingContentGenerator/request-dispatch.js';

const { capturedFetch, runtimeFetch } = vi.hoisted(() => ({
  capturedFetch: {
    fn: undefined as ((...args: unknown[]) => Promise<Response>) | undefined,
  },
  runtimeFetch: vi.fn(async () => new Response('{}', { status: 200 })),
}));

vi.mock('../../utils/runtimeFetchOptions.js', () => ({
  buildRuntimeFetchOptions: () => ({ fetch: runtimeFetch, fetchOptions: {} }),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    constructor(opts: { fetch?: (...args: unknown[]) => Promise<Response> }) {
      capturedFetch.fn = opts.fetch;
    }
  },
}));

const { AnthropicContentGenerator } = await import(
  './anthropicContentGenerator.js'
);

describe('AnthropicContentGenerator fetch dispatch hook', () => {
  it('marks request dispatch on every outbound HTTP attempt', async () => {
    runtimeFetch.mockClear();
    const cliConfig = {
      getProxy: () => undefined,
      getSessionId: () => 's-1',
      getCliVersion: () => '0.30.0',
      getUserAgent: () => 'test-ua',
      getChannel: () => 'CLI',
      getOutboundAllowDynamicHeaderValues: () => false,
    } as unknown as Config;

    new AnthropicContentGenerator(
      {
        apiKey: 'k',
        model: 'claude-sonnet-4-6',
        authType: AuthType.USE_ANTHROPIC,
        baseUrl: 'https://api.anthropic.com',
      },
      cliConfig,
    );

    expect(capturedFetch.fn).toBeDefined();
    const onDispatch = vi.fn();
    await observeRequestDispatch(onDispatch, async () => {
      await capturedFetch.fn!('https://api.anthropic.com/v1/messages', {});
      await capturedFetch.fn!('https://api.anthropic.com/v1/messages', {});
    });

    expect(onDispatch).toHaveBeenCalledTimes(2);
    expect(runtimeFetch).toHaveBeenCalledTimes(2);
  });
});
