/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { OpenAIContentConverter } from './converter.js';
import type { RequestContext } from './types.js';
import type { Part } from '@google/genai';

describe('Image placeholders for inferred modalities', () => {
  function userContentPartsWithSource(
    model: string,
    modalities: RequestContext['modalities'],
    modalitiesSourceKind: NonNullable<RequestContext['modalitiesSourceKind']>,
    part: Part,
    modalitiesSourceViaKind?: NonNullable<
      RequestContext['modalitiesSourceViaKind']
    >,
  ): Array<{ text?: string }> {
    const userMsg = OpenAIContentConverter.convertLlmRequestToOpenAI(
      { model: 'test-model', contents: [{ role: 'user', parts: [part] }] },
      {
        model,
        modalities,
        modalitiesSourceKind,
        ...(modalitiesSourceViaKind ? { modalitiesSourceViaKind } : {}),
        startTime: 0,
      },
    ).find((message) => message.role === 'user');
    return Array.isArray(userMsg?.content)
      ? (userMsg.content as Array<{ text?: string }>)
      : [];
  }

  it('names the model and the modalities source in the image placeholder', () => {
    const parts = userContentPartsWithSource('deepseek-chat', {}, 'computed', {
      inlineData: { mimeType: 'image/png', data: 'abc123' },
      displayName: 'screenshot.png',
    } as unknown as Part);

    expect(parts[0].text).toContain("Model 'deepseek-chat'");
    expect(parts[0].text).toContain('inferred from the model name');
  });

  it('names only the provider entry when the source came through a provider route', () => {
    // A `modelProviders` route never reads `model.generationConfig.modalities`,
    // so offering that key sends the operator to a setting that did not
    // produce this value (QwenLM/qwen-code#16178).
    const parts = userContentPartsWithSource(
      'deepseek-chat',
      {},
      'computed',
      {
        inlineData: { mimeType: 'image/png', data: 'abc123' },
        displayName: 'screenshot.png',
      } as unknown as Part,
      'modelProviders',
    );

    expect(parts[0].text).toContain('modelProviders entry');
    expect(parts[0].text).not.toContain('model.generationConfig.modalities');
  });
});
