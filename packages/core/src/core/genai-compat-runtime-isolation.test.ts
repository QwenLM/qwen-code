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
    const [
      { GenerateContentResponse },
      converter,
      pipeline,
      responsesConverter,
      responsesPipeline,
      loggingContentGenerator,
    ] = await Promise.all([
      import('./genai-compat.js'),
      import('./openaiContentGenerator/converter.js'),
      import('./openaiContentGenerator/pipeline.js'),
      import('./openaiResponsesContentGenerator/responses-converter.js'),
      import('./openaiResponsesContentGenerator/responses-pipeline.js'),
      import('./loggingContentGenerator/loggingContentGenerator.js'),
    ]);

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
