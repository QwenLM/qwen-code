/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@google/genai', () => {
  throw new Error('@google/genai must not be loaded at runtime');
});

describe('OpenAI generator compat runtime isolation', () => {
  it('loads converter, pipeline, and logging modules without the Gemini SDK', async () => {
    // Load sequentially rather than with Promise.all: vite-node's circular
    // dependency guard only checks the active callstack and direct 2-node
    // pairs, so concurrent dynamic imports that enter a 3+ node runtime cycle
    // from distinct entry points deadlock permanently in moduleCache across
    // Vitest retries in the same worker.
    const { GenerateContentResponse } = await import('./genai-compat.js');
    const converter = await import('./openaiContentGenerator/converter.js');
    const pipeline = await import('./openaiContentGenerator/pipeline.js');
    const responsesConverter = await import(
      './openaiResponsesContentGenerator/responses-converter.js'
    );
    const responsesPipeline = await import(
      './openaiResponsesContentGenerator/responses-pipeline.js'
    );
    const loggingContentGenerator = await import(
      './loggingContentGenerator/loggingContentGenerator.js'
    );

    expect(converter).toBeTruthy();
    expect(pipeline).toBeTruthy();
    expect(responsesConverter).toBeTruthy();
    expect(responsesPipeline).toBeTruthy();
    expect(loggingContentGenerator).toBeTruthy();

    const response = new GenerateContentResponse();
    response.candidates = [
      { content: { role: 'model', parts: [{ text: 'hi' }] } },
    ];
    expect(response.text).toBe('hi');
  });
});
