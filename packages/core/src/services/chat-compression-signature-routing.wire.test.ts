/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Content } from '@google/genai';
import { AuthType, type ContentGenerator } from '../core/contentGenerator.js';
import { CompressionStatus } from '../core/turn.js';
import { LlmChat } from '../core/llm-chat.js';
import { ModelsConfig } from '../models/modelsConfig.js';
import {
  DEFAULT_IMAGE_TOKEN_ESTIMATE,
  estimatePartChars,
  isThoughtSignatureSentOnWire,
  slimCompactionInput,
} from './compactionInputSlimming.js';
import { estimateContentTokens } from './tokenEstimation.js';
import { withThoughtSignatureOrigin } from '../utils/thoughtUtils.js';
import { markApiHistoryPrompt } from '../utils/api-history-metadata.js';
import { convertGeminiContentsToResponsesInput } from '../core/openaiResponsesContentGenerator/responses-converter.js';
import { resolveResponsesWireDialect } from '../core/openaiResponsesContentGenerator/responses-dialect.js';
import {
  content,
  fnCall,
  modelChunk,
  modelText,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';
import {
  WINDOW,
  compress,
  fakeConfig,
  hasThoughtSignature,
  historyWithThoughtSignature,
  historyWithToolCallSignature,
  mockSideQuery,
  signatureChars,
} from './chat-compression-signature-routing-test-utils.js';

vi.mock('../telemetry/loggers.js');

describe('cold compression signature routing (wire-aware)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('excludes unsent thought signatures when compacting on OpenAI Chat Completions and Responses routes', async () => {
    const largeSignature = 'gAAAAAB' + 's'.repeat(WINDOW * 4);
    for (const authType of [
      AuthType.USE_OPENAI,
      AuthType.QWEN_OAUTH,
      AuthType.QWEN_SUBSCRIPTION,
      AuthType.USE_OPENAI_RESPONSES,
    ]) {
      const config = fakeConfig({
        model: 'gpt-6.3-astra',
        authType,
        baseUrl: 'https://proxy.example.org/v1',
      });
      const sent = mockSideQuery(config);
      const history = historyWithThoughtSignature(largeSignature);
      const before = structuredClone(history);

      const result = await compress(config, history, 12_000);

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(sent).toHaveLength(1);
      expect(signatureChars(sent[0]!.contents)).toBe(0);
      expect(JSON.stringify(sent[0]!.contents)).not.toContain('old reasoning');
      expect(history).toEqual(before);
    }
  });

  it('keeps functionCall signatures for OpenAI Chat Completions but drops them for Anthropic and Responses', () => {
    const fnPart = {
      ...fnCall('read_file', { path: 'x.ts' }, 'call-1'),
      thoughtSignature: 'g'.repeat(40_000),
    };
    const opaqueThoughtPart = {
      text: '',
      thought: true as const,
      thoughtSignature: 'gAAAAAB' + 'a'.repeat(40_000),
    };
    const textlessThoughtPart = {
      thought: true as const,
      thoughtSignature: 'gAAAAAB' + 'b'.repeat(40_000),
    };
    const responsesEncryptedPart = {
      text: '',
      thought: true as const,
      thoughtSignature: JSON.stringify({
        id: 'rs_1',
        encrypted_content: 'e'.repeat(40_000),
      }),
    };
    const responsesPlaintextPart = {
      text: 'plain reasoning',
      thought: true as const,
      thoughtSignature: JSON.stringify({
        id: 'rs_2',
        plaintext: true,
      }),
    };
    const signedThoughtTextPart = {
      text: 'short thought',
      thought: true as const,
      thoughtSignature: 'gAAAAAB' + 'd'.repeat(40_000),
    };

    // Unknown route stays conservative (#9455).
    expect(isThoughtSignatureSentOnWire(opaqueThoughtPart)).toBe(true);
    expect(
      estimatePartChars(opaqueThoughtPart, DEFAULT_IMAGE_TOKEN_ESTIMATE),
    ).toBeGreaterThan(40_000);

    // OpenAI Chat Completions: thought signatures are never sent; functionCall signatures are forwarded (#16270).
    for (const authType of [
      AuthType.USE_OPENAI,
      AuthType.QWEN_OAUTH,
      AuthType.QWEN_SUBSCRIPTION,
    ]) {
      expect(isThoughtSignatureSentOnWire(opaqueThoughtPart, authType)).toBe(
        false,
      );
      expect(isThoughtSignatureSentOnWire(textlessThoughtPart, authType)).toBe(
        false,
      );
      expect(isThoughtSignatureSentOnWire(fnPart, authType)).toBe(true);
      expect(
        estimatePartChars(
          opaqueThoughtPart,
          DEFAULT_IMAGE_TOKEN_ESTIMATE,
          undefined,
          authType,
        ),
      ).toBe(0);
      expect(
        estimatePartChars(
          textlessThoughtPart,
          DEFAULT_IMAGE_TOKEN_ESTIMATE,
          undefined,
          authType,
        ),
      ).toBe(0);
      expect(
        estimatePartChars(
          fnPart,
          DEFAULT_IMAGE_TOKEN_ESTIMATE,
          undefined,
          authType,
        ),
      ).toBeGreaterThan(40_000);
      // Thought text is sent as reasoning_content; only the signature is dropped.
      expect(
        estimatePartChars(
          signedThoughtTextPart,
          DEFAULT_IMAGE_TOKEN_ESTIMATE,
          undefined,
          authType,
        ),
      ).toBe(signedThoughtTextPart.text.length);
    }

    // OpenAI Responses API: only encrypted Responses reasoning payloads are sent.
    expect(
      isThoughtSignatureSentOnWire(
        opaqueThoughtPart,
        AuthType.USE_OPENAI_RESPONSES,
      ),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(fnPart, AuthType.USE_OPENAI_RESPONSES),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(
        responsesEncryptedPart,
        AuthType.USE_OPENAI_RESPONSES,
      ),
    ).toBe(true);
    expect(
      isThoughtSignatureSentOnWire(
        responsesPlaintextPart,
        AuthType.USE_OPENAI_RESPONSES,
        'https://api.openai.com/v1',
      ),
    ).toBe(false);
    expect(
      estimatePartChars(
        responsesEncryptedPart,
        DEFAULT_IMAGE_TOKEN_ESTIMATE,
        undefined,
        AuthType.USE_OPENAI_RESPONSES,
      ),
    ).toBeGreaterThan(40_000);
    expect(
      estimatePartChars(
        fnPart,
        DEFAULT_IMAGE_TOKEN_ESTIMATE,
        undefined,
        AuthType.USE_OPENAI_RESPONSES,
      ),
    ).toBeLessThan(200);

    // Anthropic Messages: native thought signatures are sent; functionCall,
    // textless parts, and Responses payloads are dropped.
    expect(
      isThoughtSignatureSentOnWire(opaqueThoughtPart, AuthType.USE_ANTHROPIC),
    ).toBe(true);
    expect(
      isThoughtSignatureSentOnWire(textlessThoughtPart, AuthType.USE_ANTHROPIC),
    ).toBe(false);
    expect(isThoughtSignatureSentOnWire(fnPart, AuthType.USE_ANTHROPIC)).toBe(
      false,
    );
    expect(
      isThoughtSignatureSentOnWire(
        responsesEncryptedPart,
        AuthType.USE_ANTHROPIC,
      ),
    ).toBe(false);
    expect(
      estimatePartChars(
        textlessThoughtPart,
        DEFAULT_IMAGE_TOKEN_ESTIMATE,
        undefined,
        AuthType.USE_ANTHROPIC,
      ),
    ).toBe(0);
    expect(
      estimatePartChars(
        fnPart,
        DEFAULT_IMAGE_TOKEN_ESTIMATE,
        undefined,
        AuthType.USE_ANTHROPIC,
      ),
    ).toBeLessThan(200);
    // Native thought text keeps billing alongside its on-wire signature; a
    // foreign Responses signature is dropped while its text is still counted.
    expect(
      estimatePartChars(
        signedThoughtTextPart,
        DEFAULT_IMAGE_TOKEN_ESTIMATE,
        undefined,
        AuthType.USE_ANTHROPIC,
      ),
    ).toBe(
      signedThoughtTextPart.text.length +
        signedThoughtTextPart.thoughtSignature.length,
    );
    const responsesForeignTextPart = {
      text: 'foreign reasoning text',
      thought: true as const,
      thoughtSignature: JSON.stringify({
        id: 'rs_3',
        encrypted_content: 'e'.repeat(40_000),
      }),
    };
    expect(
      estimatePartChars(
        responsesForeignTextPart,
        DEFAULT_IMAGE_TOKEN_ESTIMATE,
        undefined,
        AuthType.USE_ANTHROPIC,
      ),
    ).toBe(responsesForeignTextPart.text.length);

    // Gemini / Vertex: native thought & functionCall signatures are sent; Responses payloads are stripped.
    for (const authType of [AuthType.USE_GEMINI, AuthType.USE_VERTEX_AI]) {
      expect(isThoughtSignatureSentOnWire(opaqueThoughtPart, authType)).toBe(
        true,
      );
      expect(isThoughtSignatureSentOnWire(fnPart, authType)).toBe(true);
      expect(
        isThoughtSignatureSentOnWire(responsesEncryptedPart, authType),
      ).toBe(false);
    }

    // slimCompactionInput preserves OpenAI functionCall signatures while stripping unsent thought signatures.
    const slimmedOpenAI = slimCompactionInput(
      [content('model', opaqueThoughtPart, fnPart)],
      undefined,
      {
        stripUnsignedThoughts: true,
        targetAuthType: AuthType.USE_OPENAI,
      },
    );
    expect(slimmedOpenAI.stats.thoughtSignaturesStripped).toBe(0);
    expect(slimmedOpenAI.stats.unsentThoughtSignaturesDropped).toBe(1);
    expect(slimmedOpenAI.stats.thoughtsStripped).toBe(0);
    expect(slimmedOpenAI.slimmedHistory[0]!.parts).toHaveLength(1);
    expect(slimmedOpenAI.slimmedHistory[0]!.parts![0]!.thoughtSignature).toBe(
      fnPart.thoughtSignature,
    );

    // Encrypted Responses reasoning is replayed on the wire, so the keep
    // direction must survive both estimation and slimming.
    const slimmedResponses = slimCompactionInput(
      [content('model', responsesEncryptedPart)],
      undefined,
      {
        stripUnsignedThoughts: true,
        targetAuthType: AuthType.USE_OPENAI_RESPONSES,
      },
    );
    expect(slimmedResponses.stats.thoughtSignaturesStripped).toBe(0);
    expect(slimmedResponses.stats.unsentThoughtSignaturesDropped).toBe(0);
    expect(slimmedResponses.stats.thoughtsStripped).toBe(0);
    expect(slimmedResponses.slimmedHistory[0]!.parts).toHaveLength(1);
    expect(
      slimmedResponses.slimmedHistory[0]!.parts![0]!.thoughtSignature,
    ).toBe(responsesEncryptedPart.thoughtSignature);
  });

  it('matches the Responses converter plaintext-reasoning replay per dialect', () => {
    const plaintextPart = {
      text: 'plain reasoning',
      thought: true as const,
      thoughtSignature: JSON.stringify({ id: 'rs_2', plaintext: true }),
    };
    const contents = [content('model', plaintextPart)];
    const dashBaseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const openaiBaseUrl = 'https://api.openai.com/v1';
    const dashConverter = convertGeminiContentsToResponsesInput(
      { model: 'qwen3.8-omni-flash', contents },
      false,
      { dialect: resolveResponsesWireDialect(dashBaseUrl) },
    );
    const openaiConverter = convertGeminiContentsToResponsesInput(
      { model: 'gpt-5', contents },
      false,
      { dialect: resolveResponsesWireDialect(openaiBaseUrl) },
    );

    expect(dashConverter.input).toEqual([
      {
        type: 'reasoning',
        id: 'rs_2',
        status: 'completed',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'plain reasoning' }],
      },
    ]);
    expect(
      (openaiConverter.input as Array<{ type?: string }>).some(
        (item) => item.type === 'reasoning',
      ),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(
        plaintextPart,
        AuthType.USE_OPENAI_RESPONSES,
        dashBaseUrl,
      ),
    ).toBe(true);
    expect(
      isThoughtSignatureSentOnWire(
        plaintextPart,
        AuthType.USE_OPENAI_RESPONSES,
        openaiBaseUrl,
      ),
    ).toBe(false);

    const slimmedDash = slimCompactionInput(contents, undefined, {
      stripUnsignedThoughts: true,
      targetAuthType: AuthType.USE_OPENAI_RESPONSES,
      targetBaseUrl: dashBaseUrl,
    });
    expect(slimmedDash.stats.thoughtSignaturesStripped).toBe(0);
    expect(slimmedDash.stats.unsentThoughtSignaturesDropped).toBe(0);
    expect(slimmedDash.stats.thoughtsStripped).toBe(0);
    expect(slimmedDash.slimmedHistory[0]!.parts![0]!.thoughtSignature).toBe(
      plaintextPart.thoughtSignature,
    );
    const slimmedOpenAI = slimCompactionInput(contents, undefined, {
      stripUnsignedThoughts: true,
      targetAuthType: AuthType.USE_OPENAI_RESPONSES,
      targetBaseUrl: openaiBaseUrl,
    });
    expect(slimmedOpenAI.stats.unsentThoughtSignaturesDropped).toBe(1);
    expect(slimmedOpenAI.stats.thoughtsStripped).toBe(1);
  });

  it.each([
    AuthType.USE_GEMINI,
    AuthType.USE_VERTEX_AI,
    AuthType.USE_ANTHROPIC,
  ])(
    'does not count an empty foreign thought as a reduction on %s',
    (targetAuthType) => {
      const foreign = withThoughtSignatureOrigin(
        { text: '', thought: true, thoughtSignature: 'sig' },
        targetAuthType === AuthType.USE_ANTHROPIC ? 'gemini' : 'anthropic',
      );
      const slim = slimCompactionInput(
        [content('model', foreign, { text: 'answer' })],
        undefined,
        { targetAuthType, stripUnsignedThoughts: true },
      );
      expect(slim.stats.unsentThoughtSignaturesDropped).toBe(1);
      expect(slim.stats.thoughtsStripped).toBe(0);
      expect(slim.slimmedHistory[0]?.parts).toEqual([{ text: 'answer' }]);
    },
  );

  it('omits origin metadata from native and foreign tool call estimates', () => {
    const call = fnCall('read_file', { path: 'a.ts' }, 'c1');
    const signed = { ...call, thoughtSignature: 's'.repeat(256) };
    const tagged = withThoughtSignatureOrigin(signed, 'gemini');
    const chars = (part: typeof call, auth: AuthType) =>
      estimatePartChars(part, DEFAULT_IMAGE_TOKEN_ESTIMATE, undefined, auth);
    expect(chars(tagged, AuthType.USE_GEMINI)).toBe(
      chars(signed, AuthType.USE_GEMINI),
    );
    expect(chars(tagged, AuthType.USE_OPENAI)).toBe(
      chars(call, AuthType.USE_OPENAI),
    );
  });

  it('does not mark cold input reduced when only target-unsent signatures were dropped', () => {
    const geminiFnPart = {
      ...fnCall('read_file', { path: 'x.ts' }, 'call-1'),
      thoughtSignature: 'g'.repeat(40_000),
    };
    const slimmed = slimCompactionInput(
      [content('model', geminiFnPart)],
      undefined,
      {
        stripUnsignedThoughts: true,
        targetAuthType: AuthType.USE_ANTHROPIC,
      },
    );
    expect(slimmed.stats.thoughtSignaturesStripped).toBe(0);
    expect(slimmed.stats.unsentThoughtSignaturesDropped).toBe(1);
    expect(slimmed.stats.thoughtsStripped).toBe(0);
  });

  it('does not count a wire-silent empty-text thought as reduced after its unsent signature is stripped', () => {
    const emptyThought = {
      text: '',
      thought: true as const,
      thoughtSignature: 'gAAAAAB' + 's'.repeat(40_000),
    };
    const slimmed = slimCompactionInput(
      [content('model', emptyThought, { text: 'visible answer' })],
      undefined,
      {
        stripUnsignedThoughts: true,
        targetAuthType: AuthType.USE_OPENAI,
      },
    );
    expect(slimmed.stats.unsentThoughtSignaturesDropped).toBe(1);
    expect(slimmed.stats.thoughtsStripped).toBe(0);
    expect(slimmed.slimmedHistory[0]!.parts).toHaveLength(1);
    expect(slimmed.slimmedHistory[0]!.parts![0]!.text).toBe('visible answer');

    const nonEmptyThought = {
      text: 'thinking text',
      thought: true as const,
      thoughtSignature: 'gAAAAAB' + 's'.repeat(40_000),
    };
    const reduced = slimCompactionInput(
      [content('model', nonEmptyThought, { text: 'visible answer' })],
      undefined,
      {
        stripUnsignedThoughts: true,
        targetAuthType: AuthType.USE_OPENAI,
      },
    );
    expect(reduced.stats.unsentThoughtSignaturesDropped).toBe(1);
    expect(reduced.stats.thoughtsStripped).toBe(1);

    const textlessThought = {
      thought: true as const,
      thoughtSignature: 'gAAAAAB' + 's'.repeat(40_000),
    };
    const textlessSlim = slimCompactionInput(
      [content('model', textlessThought, { text: 'visible answer' })],
      undefined,
      {
        stripUnsignedThoughts: true,
        targetAuthType: AuthType.USE_OPENAI,
      },
    );
    expect(textlessSlim.stats.unsentThoughtSignaturesDropped).toBe(1);
    expect(textlessSlim.stats.thoughtsStripped).toBe(0);
    const textlessOnlySlim = slimCompactionInput(
      [content('model', textlessThought)],
      undefined,
      {
        stripUnsignedThoughts: true,
        targetAuthType: AuthType.USE_OPENAI,
      },
    );
    expect(textlessOnlySlim.stats.unsentThoughtSignaturesDropped).toBe(1);
    expect(textlessOnlySlim.stats.thoughtsStripped).toBe(1);
  });

  it('counts an all-dropped wire-silent signed thought as reduced because of the placeholder', () => {
    const slimmed = slimCompactionInput(
      [
        content('model', {
          text: '',
          thought: true,
          thoughtSignature: 'gAAAAAB' + 's'.repeat(40_000),
        }),
      ],
      undefined,
      {
        stripUnsignedThoughts: true,
        targetAuthType: AuthType.USE_OPENAI,
      },
    );
    expect(slimmed.stats.unsentThoughtSignaturesDropped).toBe(1);
    expect(slimmed.stats.thoughtsStripped).toBe(1);
    expect(slimmed.slimmedHistory[0]!.parts).toEqual([
      { text: '[thought omitted]' },
    ]);
  });

  it('keeps usage-derived post-compression accounting when only unsent signatures were dropped', async () => {
    const config = fakeConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://proxy.example.org',
    });
    const sent = mockSideQuery(config);
    const history = historyWithToolCallSignature('s'.repeat(WINDOW * 4));

    const result = await compress(config, history, 4_000);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(signatureChars(sent[0]!.contents)).toBe(0);
    // A wire-aware original count (no unsent signature tokens):
    // compressionInputTokenCount 3_445 - 1_000 fixed prompt, output 500 ->
    // 4_000 - (3_445 - 1_000) + 500 + small restoration overhead.
    expect(result.info.newTokenCount).toBeGreaterThan(1_800);
    expect(result.info.newTokenCount).toBeLessThan(2_300);
  });

  it('keeps the provider system/tool remainder when the side query omits usage', async () => {
    const config = fakeConfig({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://proxy.example.org/v1',
    });
    const sent = mockSideQuery(config, { withUsage: false });
    const history: Content[] = [
      userText('original request'),
      content(
        'model',
        {
          text: '',
          thought: true,
          thoughtSignature: 'gAAAAAB' + 's'.repeat(80_000),
        },
        { text: 'visible answer '.repeat(200) },
      ),
      userText('follow up'),
      modelText('visible final '.repeat(200)),
    ];
    const wireVisible = estimateContentTokens(
      history,
      undefined,
      undefined,
      AuthType.USE_OPENAI,
      'https://proxy.example.org/v1',
    );
    const systemRemainder = 20_000;

    const result = await compress(
      config,
      history,
      wireVisible + systemRemainder,
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(signatureChars(sent[0]!.contents)).toBe(0);
    expect(result.info.newTokenCount).toBeGreaterThan(systemRemainder);
    expect(result.info.newTokenCount).toBeLessThan(
      wireVisible + systemRemainder,
    );
  });

  it('re-slims cold input under the DashScope dialect after a distinct Responses compaction model resolves', async () => {
    const dashBaseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const config = fakeConfig(
      {
        model: 'claude-sonnet-4-6',
        authType: AuthType.USE_ANTHROPIC,
        baseUrl: 'https://anthropic.example.org',
      },
      {
        authType: AuthType.USE_OPENAI_RESPONSES,
        baseUrl: dashBaseUrl,
        contextWindowSize: WINDOW,
      },
    );
    (config as unknown as Record<string, unknown>)['getCompactionModel'] = () =>
      'openai-responses:qwen-resp';
    vi.mocked(config.getAllConfiguredModels).mockReturnValue([
      {
        id: 'qwen-resp',
        label: 'qwen-resp',
        authType: AuthType.USE_OPENAI_RESPONSES,
        contextWindowSize: WINDOW,
      } as never,
    ]);
    const sent = mockSideQuery(config);
    const plaintextPart = {
      text: 'plain reasoning',
      thought: true as const,
      thoughtSignature: JSON.stringify({ id: 'rs_2', plaintext: true }),
    };
    const history: Content[] = [
      userText('original request'),
      content('model', plaintextPart, { text: 'visible answer' }),
      userText('follow up'),
      modelText('visible final answer'),
    ];

    const result = await compress(config, history, 12_000);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.model).toBe('openai-responses:qwen-resp');
    expect(
      hasThoughtSignature(sent[0]!.contents, plaintextPart.thoughtSignature),
    ).toBe(true);
  });

  it.each([
    { implicitFirst: false, pinned: false },
    { implicitFirst: true, pinned: false },
    { implicitFirst: true, pinned: true },
  ])(
    'uses the registry-selected Responses endpoint for the window guard (implicitFirst=$implicitFirst, pinned=$pinned)',
    async ({ implicitFirst, pinned }) => {
      vi.stubEnv(
        'DASHSCOPE_PROXY_BASE_URL',
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
      );
      const implicit = {
        id: 'compact',
        generationConfig: { contextWindowSize: WINDOW },
      };
      const explicit = { ...implicit, baseUrl: 'https://api.openai.com/v1' };
      const models = new ModelsConfig({
        modelProvidersConfig: {
          [AuthType.USE_OPENAI_RESPONSES]: implicitFirst
            ? [implicit, explicit]
            : [explicit, implicit],
        },
      });
      const config = fakeConfig({
        model: 'claude-sonnet-4-6',
        authType: AuthType.USE_ANTHROPIC,
        contextWindowSize: 200_000,
      });
      const selector = pinned
        ? `openai-responses:compact\0${explicit.baseUrl}`
        : 'openai-responses:compact';
      config.getCompactionModel = () => selector;
      config.getAllConfiguredModels =
        models.getAllConfiguredModels.bind(models);
      config.getResolvedModelConfig = models.getResolvedModel.bind(models);
      const sent = mockSideQuery(config);
      const history = [
        userText('original request'),
        content(
          'model',
          {
            text: 'think'.repeat(60_000),
            thought: true,
            thoughtSignature: JSON.stringify({ id: 'rs_1', plaintext: true }),
          },
          { text: 'visible answer '.repeat(300) },
        ),
        userText('follow up'),
        modelText('visible final answer'),
      ];

      const result = await compress(config, history);

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(sent.map((request) => request.model)).toEqual([
        pinned ? selector : config.getModel(),
      ]);
    },
  );

  it('keeps a plaintext Responses reasoning signature on a DashScope main route', async () => {
    const dashBaseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const config = fakeConfig({
      model: 'qwen3.8-omni-flash',
      authType: AuthType.USE_OPENAI_RESPONSES,
      baseUrl: dashBaseUrl,
    });
    const sent = mockSideQuery(config);
    const plaintextPart = {
      text: 'plain reasoning',
      thought: true as const,
      thoughtSignature: JSON.stringify({ id: 'rs_2', plaintext: true }),
    };
    const history: Content[] = [
      userText('original request'),
      content('model', plaintextPart, { text: 'visible answer' }),
      userText('follow up'),
      modelText('visible final answer'),
    ];

    const result = await compress(config, history, 12_000);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(
      hasThoughtSignature(sent[0]!.contents, plaintextPart.thoughtSignature),
    ).toBe(true);
  });

  it('sizes a distinct OpenAI compactionModel window guard without billing Anthropic thought signatures', async () => {
    const config = fakeConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://anthropic.example.org',
    });
    const warn = vi.fn();
    (config as unknown as Record<string, unknown>)['getDebugLogger'] = () => ({
      warn,
      debug: vi.fn(),
    });
    (config as unknown as Record<string, unknown>)['getCompactionModel'] = () =>
      'openai:gpt-compact';
    vi.mocked(config.getAllConfiguredModels).mockReturnValue([
      {
        id: 'gpt-compact',
        label: 'gpt-compact',
        authType: AuthType.USE_OPENAI,
        contextWindowSize: WINDOW,
      } as never,
    ]);
    const sent = mockSideQuery(config);
    const history = historyWithThoughtSignature(
      'gAAAAAB' + 's'.repeat(WINDOW * 4),
    );

    const result = await compress(config, history, 12_000);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.model).toBe('openai:gpt-compact');
    expect(signatureChars(sent[0]!.contents)).toBe(0);
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('is too small for the current payload'),
    );
  });

  it('resolves a bare compaction selector with the current route protocol before the window guard', async () => {
    const config = fakeConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://anthropic.example.org',
      contextWindowSize: 200_000,
    });
    (config as unknown as Record<string, unknown>)['getCompactionModel'] = () =>
      'compact';
    const models = [
      {
        id: 'compact',
        label: 'compact',
        authType: AuthType.USE_OPENAI,
        contextWindowSize: WINDOW,
      },
      {
        id: 'compact',
        label: 'compact',
        authType: AuthType.USE_ANTHROPIC,
        contextWindowSize: WINDOW,
      },
    ];
    vi.mocked(config.getAllConfiguredModels).mockImplementation(
      (authTypes?: AuthType[]) =>
        (authTypes
          ? models.filter((model) => authTypes.includes(model.authType))
          : models) as never,
    );
    const sent = mockSideQuery(config);
    const history = historyWithThoughtSignature(
      'gAAAAAB' + 's'.repeat(300_000),
    );

    const result = await compress(config, history, 12_000);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.model).toBe('claude-sonnet-4-6');
    expect(signatureChars(sent[0]!.contents)).toBeGreaterThan(0);
  });

  it('does not bill unsent signatures when admitting manual compression without a usage anchor', async () => {
    const config = fakeConfig({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://proxy.example.org/v1',
    });
    const generateContentStream = vi
      .fn()
      .mockResolvedValue(streamOf(modelChunk([{ text: 'answer' }], 'STOP')));
    vi.mocked(config.getContentGenerator).mockReturnValue({
      generateContentStream,
    } as unknown as ContentGenerator);
    const sent = mockSideQuery(config);
    const chat = new LlmChat(config, {}, []);
    chat.setHistory([
      userText('original request: port the parser'),
      content(
        'model',
        {
          text: '',
          thought: true,
          thoughtSignature: 'gAAAAAB' + 's'.repeat(WINDOW * 4),
        },
        { text: 'visible old answer '.repeat(400) },
      ),
      userText('follow up'),
      modelText('visible final answer '.repeat(400)),
    ]);
    expect(chat.getLastPromptTokenCount()).toBe(0);

    const info = await chat.tryCompress('manual', true);

    expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    // Wire-aware OpenAI history estimate (~4K visible tokens), not the ~65K
    // tokens of unsent Anthropic signatures.
    expect(info.originalTokenCount).toBeLessThan(10_000);
    expect(sent).toHaveLength(1);
    expect(signatureChars(sent[0]!.contents)).toBe(0);
  });

  it('preserves the retained tail across an OpenAI route without billing unsent signatures', async () => {
    const config = fakeConfig({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://proxy.example.org/v1',
    });
    const sent = mockSideQuery(config);
    const firstPrompt = userText('Inspect project');
    const latestPrompt = userText('Now fix the failing test');
    markApiHistoryPrompt(firstPrompt, 'first-prompt');
    markApiHistoryPrompt(latestPrompt, 'latest-prompt');
    const tail = content(
      'model',
      {
        text: '',
        thought: true,
        thoughtSignature: 'gAAAAAB' + 's'.repeat(WINDOW * 4),
      },
      { text: 'recent visible answer' },
    );
    const history: Content[] = [
      firstPrompt,
      modelText('Older answer. '.repeat(500)),
      latestPrompt,
      tail,
    ];

    const result = await compress(config, history, 20_000);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.summaryPrefixLength).toBe(3);
    expect(result.newHistory?.at(-1)).toEqual(tail);
    expect(sent).toHaveLength(1);
    expect(signatureChars(sent[0]!.contents)).toBe(0);
  });

  it('aligns isThoughtSignatureSentOnWire with tagged wire origins across all provider routes', () => {
    const anthropicThought = withThoughtSignatureOrigin(
      { text: '', thought: true, thoughtSignature: 'ant-sig' },
      'anthropic',
    );
    const geminiThought = withThoughtSignatureOrigin(
      { text: '', thought: true, thoughtSignature: 'gem-sig' },
      'gemini',
    );
    const geminiToolCall = withThoughtSignatureOrigin(
      { ...fnCall('read_file', {}, 'c1'), thoughtSignature: 'gem-fn-sig' },
      'gemini',
    );
    const openaiToolCall = withThoughtSignatureOrigin(
      { ...fnCall('read_file', {}, 'c2'), thoughtSignature: 'openai-fn-sig' },
      'openai',
    );
    const legacyToolCall = {
      ...fnCall('read_file', {}, 'c3'),
      thoughtSignature: 'legacy-fn-sig',
    };

    expect(
      isThoughtSignatureSentOnWire(anthropicThought, AuthType.USE_GEMINI),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(anthropicThought, AuthType.USE_VERTEX_AI),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(anthropicThought, AuthType.USE_ANTHROPIC),
    ).toBe(true);
    expect(
      isThoughtSignatureSentOnWire(geminiThought, AuthType.USE_ANTHROPIC),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(geminiThought, AuthType.USE_GEMINI),
    ).toBe(true);
    expect(
      isThoughtSignatureSentOnWire(geminiThought, AuthType.USE_VERTEX_AI),
    ).toBe(true);
    expect(
      isThoughtSignatureSentOnWire(geminiToolCall, AuthType.USE_OPENAI),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(openaiToolCall, AuthType.USE_OPENAI),
    ).toBe(true);
    expect(
      isThoughtSignatureSentOnWire(openaiToolCall, AuthType.USE_GEMINI),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(legacyToolCall, AuthType.USE_OPENAI),
    ).toBe(true);
  });
});
