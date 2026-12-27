/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createModelContent as createSdkModelContent,
  createUserContent as createSdkUserContent,
  FinishReason as SdkFinishReason,
  FunctionCallingConfigMode as SdkFunctionCallingConfigMode,
  GenerateContentResponse as SdkGenerateContentResponse,
} from '@google/genai';
import {
  createModelContent,
  createUserContent,
  FinishReason,
  FunctionCallingConfigMode,
  GenerateContentResponse,
} from './genai-compat.js';

describe('genai compatibility values', () => {
  it('matches the SDK values used by core orchestration', () => {
    expect(FinishReason).toEqual({
      FINISH_REASON_UNSPECIFIED: SdkFinishReason.FINISH_REASON_UNSPECIFIED,
      STOP: SdkFinishReason.STOP,
      MAX_TOKENS: SdkFinishReason.MAX_TOKENS,
      // Content-filter family the quiet-completion gate keeps fatal.
      SAFETY: SdkFinishReason.SAFETY,
      RECITATION: SdkFinishReason.RECITATION,
      BLOCKLIST: SdkFinishReason.BLOCKLIST,
      PROHIBITED_CONTENT: SdkFinishReason.PROHIBITED_CONTENT,
      SPII: SdkFinishReason.SPII,
      IMAGE_SAFETY: SdkFinishReason.IMAGE_SAFETY,
      IMAGE_RECITATION: SdkFinishReason.IMAGE_RECITATION,
      IMAGE_PROHIBITED_CONTENT: SdkFinishReason.IMAGE_PROHIBITED_CONTENT,
      IMAGE_OTHER: SdkFinishReason.IMAGE_OTHER,
      NO_IMAGE: SdkFinishReason.NO_IMAGE,
    });
    expect(FunctionCallingConfigMode).toEqual({
      ANY: SdkFunctionCallingConfigMode.ANY,
      NONE: SdkFunctionCallingConfigMode.NONE,
    });
  });

  it('matches SDK GenerateContentResponse getters', () => {
    const candidates = [
      {
        content: {
          role: 'model',
          parts: [
            { text: 'internal', thought: true },
            { text: 'hello ' },
            { text: 'world' },
            { functionCall: { name: 'read_file', args: { file_path: 'a' } } },
          ],
        },
      },
    ];
    const compat = Object.assign(new GenerateContentResponse(), { candidates });
    const sdk = Object.assign(new SdkGenerateContentResponse(), { candidates });
    expect(compat.text).toBe(sdk.text);
    expect(compat.functionCalls).toEqual(sdk.functionCalls);
    expect(compat.data).toBe(sdk.data);
    expect(compat.executableCode).toBe(sdk.executableCode);
    expect(compat.codeExecutionResult).toBe(sdk.codeExecutionResult);

    const empty = new GenerateContentResponse();
    const emptySdk = new SdkGenerateContentResponse();
    expect(empty.text).toBe(emptySdk.text);
    expect(empty.functionCalls).toBe(emptySdk.functionCalls);

    const mediaAndCode = [
      {
        content: {
          role: 'model',
          parts: [
            { inlineData: { mimeType: 'text/plain', data: 'aGVsbG8=' } },
            { executableCode: { code: 'print(1)' } },
            { codeExecutionResult: { output: '1\n' } },
          ],
        },
      },
    ];
    const compatExtra = Object.assign(new GenerateContentResponse(), {
      candidates: mediaAndCode,
    });
    const sdkExtra = Object.assign(new SdkGenerateContentResponse(), {
      candidates: mediaAndCode,
    });
    expect(compatExtra.data).toBe(sdkExtra.data);
    expect(compatExtra.text).toBe(sdkExtra.text);
    expect(compatExtra.executableCode).toBe(sdkExtra.executableCode);
    expect(compatExtra.codeExecutionResult).toBe(sdkExtra.codeExecutionResult);

    const emptyTextCandidates = [
      { content: { role: 'model', parts: [{ text: '' }] } },
    ];
    const compatEmptyText = Object.assign(new GenerateContentResponse(), {
      candidates: emptyTextCandidates,
    });
    const sdkEmptyText = Object.assign(new SdkGenerateContentResponse(), {
      candidates: emptyTextCandidates,
    });
    expect(compatEmptyText.text).toBe(sdkEmptyText.text);
    expect(compatEmptyText.text).not.toBeUndefined();

    // The SDK drops parts whose functionCall is null, not merely undefined.
    for (const parts of [
      [
        { functionCall: { name: 'read_file', args: { file_path: 'a' } } },
        { functionCall: null },
      ],
      [{ functionCall: null }],
    ]) {
      const candidates = [{ content: { role: 'model', parts } }];
      const compatNull = Object.assign(new GenerateContentResponse(), {
        candidates,
      });
      const sdkNull = Object.assign(new SdkGenerateContentResponse(), {
        candidates,
      });
      expect(compatNull.functionCalls).toEqual(sdkNull.functionCalls);
    }
  });

  it.each([
    'hello',
    { text: 'hello' },
    ['hello', { inlineData: { mimeType: 'text/plain', data: 'aGVsbG8=' } }],
  ])('matches SDK content conversion for %j', (value) => {
    expect(createUserContent(value)).toEqual(createSdkUserContent(value));
    expect(createModelContent(value)).toEqual(createSdkModelContent(value));
  });

  it.each([
    [[], 'partOrString cannot be an empty array'],
    [{ role: 'user', parts: [] }, 'partOrString must be a Part object'],
    [[{ invalid: true }], 'element in PartUnion must be a Part object'],
  ])('matches SDK validation for %j', (value, message) => {
    expect(() => createUserContent(value as never)).toThrow(message);
    expect(() => createSdkUserContent(value as never)).toThrow(message);
  });
});
