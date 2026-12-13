/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { OpenAIContentConverter } from './converter.js';
import type { RequestContext } from './types.js';

type WirePart = {
  type?: string;
  text?: string;
  image_url?: { url?: string };
  video_url?: { url?: string };
  input_audio?: { data?: string; format?: string };
  file?: { filename?: string; file_data?: string };
};

function convertUserTurn(
  parts: Part[],
  overrides: Partial<RequestContext>,
): WirePart[] {
  const context: RequestContext = {
    userPromptId: 'test-prompt',
    model: 'test-model',
    authType: 'openai',
    startTime: Date.now(),
    duration: 0,
    isStreaming: false,
    modalities: { image: true, pdf: true, video: true, audio: true },
    ...overrides,
  };
  const contents: Content[] = [{ role: 'user', parts }];
  const messages = OpenAIContentConverter.convertLlmRequestToOpenAI(
    { model: 'models/test', contents },
    context,
  );
  const userMessage = messages.find((m) => m.role === 'user');
  expect(userMessage).toBeDefined();
  return userMessage?.content as WirePart[];
}

describe('OpenAIContentConverter 400-media rejection', () => {
  it('preserves the PDF recovery hint without claiming unsupported modality when a PDF is 400-degraded', () => {
    const rejectedPdf: Part = {
      inlineData: {
        mimeType: 'application/pdf',
        data: 'JVBERi0xLjQ=',
        displayName: 'doc.pdf',
      },
    };
    const parts = convertUserTurn([rejectedPdf], {
      mediaRejection: {
        reason: 'pdf page count exceeds limit',
        degradedParts: new Set([rejectedPdf]),
      },
    });

    expect(parts).toHaveLength(1);
    expect(parts[0]?.type).toBe('text');
    expect(parts[0]?.text).toContain('Omitted pdf file: "doc.pdf"');
    expect(parts[0]?.text).toContain('pdf page count exceeds limit');
    expect(parts[0]?.text).toContain(
      '/extensions install https://github.com/anthropics/skills:document-skills',
    );
    expect(parts[0]?.text).not.toContain('does not support');
  });

  it.each([
    {
      modality: 'image',
      mimeType: 'image/jpeg',
      rejectedUri: 'oss://bucket/rejected.jpg',
      keptUri: 'oss://bucket/kept.jpg',
      wireType: 'image_url',
    },
    {
      modality: 'pdf',
      mimeType: 'application/pdf',
      rejectedUri: 'oss://bucket/rejected.pdf',
      keptUri: 'oss://bucket/kept.pdf',
      wireType: 'file',
    },
    {
      modality: 'video',
      mimeType: 'video/mp4',
      rejectedUri: 'oss://bucket/rejected.mp4',
      keptUri: 'oss://bucket/kept.mp4',
      wireType: 'video_url',
    },
    {
      modality: 'audio',
      mimeType: 'audio/wav',
      rejectedUri: 'oss://bucket/rejected.wav',
      keptUri: 'oss://bucket/kept.wav',
      wireType: 'input_audio',
    },
  ] as const)(
    '400-degrades only the targeted $modality fileData part while keeping non-listed fileData intact',
    ({ modality, mimeType, rejectedUri, keptUri, wireType }) => {
      const rejectedPart: Part = {
        fileData: {
          mimeType,
          fileUri: rejectedUri,
          displayName: `bad.${modality}`,
        },
      };
      const keptPart: Part = {
        fileData: {
          mimeType,
          fileUri: keptUri,
          displayName: `good.${modality}`,
        },
      };
      const parts = convertUserTurn([rejectedPart, keptPart], {
        mediaRejection: {
          reason: 'provider rejected file',
          degradedParts: new Set([rejectedPart]),
        },
      });

      expect(parts).toHaveLength(2);
      expect(parts[0]?.type).toBe('text');
      expect(parts[0]?.text).toContain(
        `Omitted ${modality} file: "bad.${modality}"`,
      );
      expect(parts[0]?.text).toContain('provider rejected file');
      if (modality === 'pdf') {
        expect(parts[0]?.text).toContain(
          '/extensions install https://github.com/anthropics/skills:document-skills',
        );
      }
      expect(parts[1]?.type).toBe(wireType);
    },
  );
});
