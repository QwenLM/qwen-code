/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  DASHSCOPE_RESPONSES_DIALECT,
  OPENAI_RESPONSES_DIALECT,
  resolveResponsesReasoningReplay,
  resolveResponsesWireDialect,
} from './responses-dialect.js';

describe('responses-dialect', () => {
  const originalProxyEnv = process.env['DASHSCOPE_PROXY_BASE_URL'];
  beforeEach(() => delete process.env['DASHSCOPE_PROXY_BASE_URL']);
  afterEach(() => {
    if (originalProxyEnv === undefined) {
      delete process.env['DASHSCOPE_PROXY_BASE_URL'];
    } else {
      process.env['DASHSCOPE_PROXY_BASE_URL'] = originalProxyEnv;
    }
  });

  it.each([
    [OPENAI_RESPONSES_DIALECT, 'openai', 'raw_base64', false],
    [DASHSCOPE_RESPONSES_DIALECT, 'dashscope', 'data_uri', true],
  ] as const)(
    'exports frozen %s capability descriptor',
    (dialect, name, encoding, extended) => {
      expect(Object.isFrozen(dialect)).toBe(true);
      expect(dialect).toMatchObject({
        name,
        inlineAudioEncoding: encoding,
        supportsFileAudio: extended,
        supportsInputVideo: extended,
        supportsPlaintextReasoningReplay: extended,
        downgradeRequiredToolChoiceOnReasoning: extended,
        supportsOssResourceResolveHeader: extended,
      });
      expect(dialect.inlineAudioFormats.has('wav')).toBe(true);
      expect(dialect.inlineAudioFormats.has('aac')).toBe(extended);
      expect(dialect.inlineAudioFormats.has('webm')).toBe(false);
    },
  );

  it.each([
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
    'https://cn-beijing.maas.aliyuncs.com/v1',
    'https://maas.qwencloudapi.com/v1',
  ])('resolves DashScope host %s', (url) => {
    expect(resolveResponsesWireDialect(url)).toBe(DASHSCOPE_RESPONSES_DIALECT);
  });

  it.each([
    undefined,
    '',
    'https://api.openai.com/v1',
    'http://127.0.0.1:8000/v1',
    'https://openrouter.ai/api/v1',
  ])('resolves %s to strict OpenAI dialect', (url) => {
    expect(resolveResponsesWireDialect(url)).toBe(OPENAI_RESPONSES_DIALECT);
  });

  it('falls back to DASHSCOPE_PROXY_BASE_URL when baseUrl is unset', () => {
    const proxy = 'https://env-proxy.example/v1';
    process.env['DASHSCOPE_PROXY_BASE_URL'] = proxy;
    // An unset baseUrl is dialled onto the proxy (resolveResponsesBaseUrl),
    // so the dialect must match that endpoint.
    expect(resolveResponsesWireDialect(undefined)).toBe(
      DASHSCOPE_RESPONSES_DIALECT,
    );
    expect(resolveResponsesWireDialect('')).toBe(DASHSCOPE_RESPONSES_DIALECT);
    expect(resolveResponsesWireDialect(proxy)).toBe(
      DASHSCOPE_RESPONSES_DIALECT,
    );
    // A trailing slash is normalized before the proxy comparison.
    expect(resolveResponsesWireDialect(`${proxy}/`)).toBe(
      DASHSCOPE_RESPONSES_DIALECT,
    );
    // An explicit non-DashScope baseUrl still dials its own endpoint.
    expect(resolveResponsesWireDialect('https://api.openai.com/v1')).toBe(
      OPENAI_RESPONSES_DIALECT,
    );
  });

  it('keeps an unset baseUrl on the strict OpenAI dialect without a proxy env', () => {
    delete process.env['DASHSCOPE_PROXY_BASE_URL'];
    expect(resolveResponsesWireDialect(undefined)).toBe(
      OPENAI_RESPONSES_DIALECT,
    );
    expect(resolveResponsesWireDialect('')).toBe(OPENAI_RESPONSES_DIALECT);
  });

  describe('resolveResponsesReasoningReplay', () => {
    const plaintextPayload = { id: 'rs_1', plaintext: true };
    const plaintextSig = JSON.stringify(plaintextPayload);
    const encryptedPayload = { id: 'rs_2', encrypted_content: 'enc' };
    const encryptedSig = JSON.stringify(encryptedPayload);

    it('returns none for textless plaintext even on DashScope', () => {
      expect(
        resolveResponsesReasoningReplay(
          { thought: true, thoughtSignature: plaintextSig },
          DASHSCOPE_RESPONSES_DIALECT,
        ),
      ).toEqual({ mode: 'none' });
    });

    it('replays text-bearing plaintext only on DashScope', () => {
      const part = {
        thought: true,
        text: 'plain reasoning',
        thoughtSignature: plaintextSig,
      };
      expect(
        resolveResponsesReasoningReplay(part, DASHSCOPE_RESPONSES_DIALECT),
      ).toEqual({ mode: 'plaintext', payload: plaintextPayload });
      expect(
        resolveResponsesReasoningReplay(part, OPENAI_RESPONSES_DIALECT),
      ).toEqual({ mode: 'none' });
    });

    it('replays encrypted payloads under both dialects', () => {
      const part = {
        thought: true,
        text: '',
        thoughtSignature: encryptedSig,
      };
      expect(
        resolveResponsesReasoningReplay(part, DASHSCOPE_RESPONSES_DIALECT),
      ).toEqual({ mode: 'encrypted', payload: encryptedPayload });
      expect(
        resolveResponsesReasoningReplay(part, OPENAI_RESPONSES_DIALECT),
      ).toEqual({ mode: 'encrypted', payload: encryptedPayload });
    });

    it('returns none when the part is not a thought', () => {
      expect(
        resolveResponsesReasoningReplay(
          {
            thought: false,
            text: 'plain reasoning',
            thoughtSignature: encryptedSig,
          },
          OPENAI_RESPONSES_DIALECT,
        ),
      ).toEqual({ mode: 'none' });
    });
  });
});
