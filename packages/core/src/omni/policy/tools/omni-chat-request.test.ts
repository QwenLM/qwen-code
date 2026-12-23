/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestOmniChatCompletion } from './omni-chat-request.js';
import { TRUNCATED_OUTPUT_ERROR } from './transcribe-audio.js';

const sse = (frames: object[]): string =>
  frames.map((frame) => `data: ${JSON.stringify(frame)}`).join('\n\n') +
  '\n\ndata: [DONE]\n';

/** A fetch Response stand-in; `ok` follows the status. */
const httpResponse = (body: string) => ({
  ok: true,
  status: 200,
  text: async () => body,
});

const options = {
  model: 'omni-test',
  baseUrl: 'https://example.invalid/v1',
  apiKey: 'test-key',
  prompt: 'caption this',
  media: [],
  timeoutMs: 1_000,
  signal: new AbortController().signal,
};

describe('requestOmniChatCompletion', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fails instead of returning text cut off at the output limit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        httpResponse(
          sse([
            {
              choices: [
                { delta: { content: 'partial' }, finish_reason: 'length' },
              ],
            },
          ]),
        ),
      ),
    );

    await expect(requestOmniChatCompletion(options)).resolves.toEqual({
      ok: false,
      error: TRUNCATED_OUTPUT_ERROR,
    });
  });

  it('returns the assembled text when the stream ends normally', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        httpResponse(
          sse([
            {
              choices: [{ delta: { content: '完整' }, finish_reason: 'stop' }],
            },
          ]),
        ),
      ),
    );

    await expect(requestOmniChatCompletion(options)).resolves.toEqual({
      ok: true,
      text: '完整',
    });
  });
});
