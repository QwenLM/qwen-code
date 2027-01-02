/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AuthType, type ContentGenerator } from '../core/contentGenerator.js';
import { CompressionStatus } from '../core/turn.js';
import { LlmChat } from '../core/llm-chat.js';
import { drain, modelChunk, streamOf } from '../test-utils/model-fixtures.js';
import { estimateContentTokens } from './tokenEstimation.js';
import {
  WINDOW,
  compress,
  fakeConfig,
  historyWithThoughtSignature,
  historyWithToolCallSignature,
  mockSideQuery,
  signatureChars,
} from './chat-compression-signature-routing-test-utils.js';

vi.mock('../telemetry/loggers.js');

describe('cold compression signature routing', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not retain a tool-call signature in the post-compression token count', async () => {
    const model = 'DeepSeek/deepseek-v4.1-flash';
    const config = fakeConfig({
      model,
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://proxy.example.org',
    });
    const sent = mockSideQuery(config);
    const history = historyWithToolCallSignature('s'.repeat(WINDOW * 4));
    const before = structuredClone(history);

    const result = await compress(config, history, 4_000);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.newTokenCount).toBeLessThan(10_000);
    expect(result.info.newTokenCountIsEstimated).toBe(true);
    expect(sent).toHaveLength(1);
    expect(signatureChars(sent[0]!.contents)).toBe(0);
    expect(JSON.stringify(sent[0]!.contents)).toContain('visible tool output');
    expect(history).toEqual(before);
  });

  it('sends the main request on the turn after stripping a tool-call signature', async () => {
    const model = 'DeepSeek/deepseek-v4.1-flash';
    const config = fakeConfig({
      model,
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://proxy.example.org',
    });
    const generateContentStream = vi
      .fn()
      .mockResolvedValue(streamOf(modelChunk([{ text: 'answer' }], 'STOP')));
    vi.mocked(config.getContentGenerator).mockReturnValue({
      generateContentStream,
    } as unknown as ContentGenerator);
    const sent = mockSideQuery(config);
    const chat = new LlmChat(config, {}, []);
    chat.setHistory(historyWithToolCallSignature('s'.repeat(WINDOW * 4)));
    chat.setLastPromptTokenCount(4_000);

    const info = await chat.tryCompress('manual', true);
    expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);

    await drain(
      await chat.sendMessageStream(
        model,
        { message: 'continue' },
        'after-cold-signature',
      ),
    );
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(chat.getLastPromptTokenCount()).toBeLessThan(10_000);
  });

  it('strips signatures when an explicit reasoning capability lacks a profile', async () => {
    const model = 'DeepSeek/deepseek-v4.1-flash';
    const config = fakeConfig(
      {
        model,
        authType: AuthType.USE_ANTHROPIC,
        baseUrl: 'https://proxy.example.org',
      },
      {
        capabilities: {
          reasoning: {
            thinking: true,
            toggleOnly: true,
            disableField: 'thinking',
          },
        },
      },
    );
    const sent = mockSideQuery(config);
    const history = historyWithThoughtSignature('s'.repeat(WINDOW * 4));

    const result = await compress(config, history, 80_000);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(signatureChars(sent[0]!.contents)).toBe(0);
    expect(JSON.stringify(sent[0]!.contents)).not.toContain('old reasoning');
    expect(JSON.stringify(sent[0]!.contents)).toContain('visible old answer');
  });

  it('strips thought signatures and pure signed thoughts on non-DeepSeek Anthropic cold compression without mutating history', async () => {
    const config = fakeConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://proxy.example.org',
    });
    const signature = 's'.repeat(WINDOW * 4);
    const history = historyWithThoughtSignature(signature);
    const before = structuredClone(history);
    const visibleEstimate = estimateContentTokens(history);
    const signatureTokens = Math.ceil(signature.length / 4);
    // Mock a provider that reported the signature bytes on the original
    // prompt and still reports them on the side query's usage.
    const sent = mockSideQuery(config, {
      promptTokenCount: 3_445 + signatureTokens,
    });
    const result = await compress(
      config,
      history,
      visibleEstimate + signatureTokens + 1_000,
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(signatureChars(sent[0]!.contents)).toBe(0);
    expect(JSON.stringify(sent[0]!.contents)).not.toContain('old reasoning');
    expect(JSON.stringify(sent[0]!.contents)).toContain('visible old answer');
    expect(JSON.stringify(sent[0]!.contents)).toContain('visible final answer');
    const newVisibleEstimate = estimateContentTokens(result.newHistory!);
    expect(result.info.newTokenCount).toBeGreaterThanOrEqual(
      newVisibleEstimate,
    );
    expect(result.info.newTokenCount).toBeLessThanOrEqual(
      newVisibleEstimate + 2_000,
    );
    expect(history).toEqual(before);
  });

  it('preserves the signature-blind system/tool remainder when the provider count cannot include stripped signatures', async () => {
    const config = fakeConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://proxy.example.org',
    });
    const sent = mockSideQuery(config);
    const signature = 's'.repeat(WINDOW * 4);
    const history = historyWithThoughtSignature(signature);
    const visibleEstimate = estimateContentTokens(history);
    const systemRemainder = 50_000;

    const result = await compress(
      config,
      history,
      visibleEstimate + systemRemainder,
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(signatureChars(sent[0]!.contents)).toBe(0);
    const newVisibleEstimate = estimateContentTokens(result.newHistory!);
    expect(result.info.newTokenCount).toBeGreaterThanOrEqual(
      systemRemainder + newVisibleEstimate,
    );
    expect(result.info.newTokenCount).toBeLessThanOrEqual(
      systemRemainder + newVisibleEstimate + 100,
    );
  });

  it('still rejects genuinely oversized visible Anthropic history locally without sending a request', async () => {
    const config = fakeConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://proxy.example.org',
    });
    const sent = mockSideQuery(config);
    const history = Array.from({ length: 80 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('model' as const),
      parts: [{ text: `turn-${index}-` + 'v'.repeat(4_000) }],
    }));

    const result = await compress(config, history, 80_000);

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
    expect(sent).toHaveLength(0);
  });
});
