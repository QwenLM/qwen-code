/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  FinishReason,
  type Content,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type Part,
} from '@google/genai';
import { LlmChat, redactStructuredOutputArgsForRecording } from './llm-chat.js';
import { LlmContentGenerator } from './llm-content-generator/llm-content-generator.js';
import { AnthropicContentConverter } from './anthropicContentGenerator/converter.js';
import { AuthType, type ContentGenerator } from './contentGenerator.js';
import type { Config } from '../config/config.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import {
  isThoughtSignatureSentOnWire,
  slimCompactionInput,
} from '../services/compactionInputSlimming.js';
import { computeRecoveryPromptEstimate } from './llm-chat-window-budget.js';
import { preparePortableSession } from '../services/portable-session.js';
import {
  THOUGHT_SIGNATURE_ORIGIN_METADATA,
  withThoughtSignatureOrigin,
} from '../utils/thoughtUtils.js';
import { PROVIDER_TOOL_CALL_ID_METADATA } from './toolCallIdUtils.js';
import { modelChunk, streamOf } from '../test-utils/model-fixtures.js';

vi.mock('../telemetry/loggers.js');
vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

describe('LlmChat thoughtSignature origin consolidation, round-trip, and wire budget', () => {
  it('preserves thoughtSignature origin across streaming consolidation and round-trips Anthropic -> Gemini -> Anthropic', async () => {
    const bigSig = 'EqQBC' + 'x'.repeat(31_964);
    const sigPartA = bigSig.slice(0, 10_000);
    const sigPartB = bigSig.slice(10_000);
    const recordAssistantTurn = vi.fn();

    const mockGenerator: ContentGenerator = {
      generateContent: vi.fn(),
      generateContentStream: vi
        .fn()
        .mockImplementation(async () =>
          streamOf(
            modelChunk([
              withThoughtSignatureOrigin(
                { thought: true, thoughtSignature: sigPartA },
                'anthropic',
              ),
            ]),
            modelChunk([
              withThoughtSignatureOrigin(
                { thought: true, thoughtSignature: sigPartB },
                'anthropic',
              ),
            ]),
            modelChunk([{ text: 'Anthropic response' }], FinishReason.STOP),
          ),
        ),
      embedContent: vi.fn(),
    };

    const mockConfig = {
      getModel: () => 'gpt-6.3-astra',
      getCurrentAuthType: () => AuthType.USE_ANTHROPIC,
      getContentGeneratorConfig: () => ({
        model: 'gpt-6.3-astra',
        authType: AuthType.USE_ANTHROPIC,
        baseUrl: 'https://anthropic.example.test',
      }),
      getModelRouteIdentity: () =>
        'anthropic:gpt-6.3-astra:https://anthropic.example.test',
      getModelFallbacks: () => [],
      isModelAvailabilityTrackingEnabled: () => false,
      getChatCompression: () => undefined,
      getAutoCompactThreshold: () => undefined,
      getAllConfiguredModels: () => [],
      getApprovalMode: () => 'default',
      getContentGenerator: () => mockGenerator,
      getChatRecordingService: () => ({ recordAssistantTurn }),
      getDebugMode: () => false,
      getDebugLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }),
      getQuotaErrorOccurred: () => false,
      getSessionId: () => 'session-origin-test',
      getTelemetryLogPromptsEnabled: () => false,
      getUsageStatisticsEnabled: () => false,
      getToolRegistry: () => ({
        getTool: () => undefined,
        getAllToolNames: () => [],
      }),
      getHookSystem: () => undefined,
      getTargetDir: () => process.cwd(),
      getProjectRoot: () => process.cwd(),
      getWorkingDir: () => process.cwd(),
      getCliVersion: () => '0.0.0-test',
      storage: { getProjectTempDir: () => '/tmp' },
      getEffectiveInputModalities: () => ({ image: true }),
      getClearContextOnIdle: () => ({
        toolResultsThresholdMinutes: 30,
      }),
      getMemoryManager: () => undefined,
    } as unknown as Config;

    const chat = new LlmChat(mockConfig, {}, [], {
      recordAssistantTurn,
    } as unknown as ChatRecordingService);
    const stream = await chat.sendMessageStream(
      'gpt-6.3-astra',
      {
        message: [{ text: 'hello' }],
      },
      'prompt-origin-1',
    );
    for await (const _event of stream) {
      // consume stream
    }

    const history = chat.getHistory();
    const modelTurn = history.find((entry) => entry.role === 'model');
    expect(modelTurn?.parts).toEqual([
      {
        text: '',
        thought: true,
        thoughtSignature: bigSig,
        partMetadata: { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'anthropic' },
      },
      { text: 'Anthropic response' },
    ]);
    expect(recordAssistantTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        message: modelTurn?.parts,
      }),
    );

    // 1. Switch to Gemini: Anthropic 31KB empty-text thought block is dropped.
    const gemini = new LlmContentGenerator(
      { apiKey: 'test-key' },
      { model: 'gemini-4-neon-xhigh', authType: AuthType.USE_GEMINI },
    );
    const geminiModels = (
      gemini as unknown as {
        models: {
          generateContent: (
            req: GenerateContentParameters,
          ) => Promise<GenerateContentResponse>;
        };
      }
    ).models;
    const geminiGenerate = vi
      .spyOn(geminiModels, 'generateContent')
      .mockResolvedValue({
        candidates: [],
      } as unknown as GenerateContentResponse);
    await gemini.generateContent(
      {
        model: 'gemini-4-neon-xhigh',
        contents: [...history, { role: 'user', parts: [{ text: 'next' }] }],
      },
      'prompt-gemini',
    );
    const geminiSent = geminiGenerate.mock.calls[0]?.[0].contents as Content[];
    expect(geminiSent[1]?.parts).toEqual([{ text: 'Anthropic response' }]);
    expect(JSON.stringify(geminiSent)).not.toContain('EqQBC');

    // 2. Switch back to Anthropic: original history still replays the signature!
    const anthropicConverter = new AnthropicContentConverter('gpt-6.3-astra');
    const anthropicReq = anthropicConverter.convertLlmRequestToAnthropic(
      {
        model: 'gpt-6.3-astra',
        contents: [...history, { role: 'user', parts: [{ text: 'back' }] }],
      },
      { dropUnsignedAssistantThinking: true },
    );
    expect(anthropicReq.messages[1]?.content).toEqual([
      { type: 'thinking', thinking: '', signature: bigSig },
      { type: 'text', text: 'Anthropic response' },
    ]);
  });

  it('preserves thoughtSignature origin alongside provider tool call id in redactStructuredOutputArgsForRecording', () => {
    const part: Part = {
      functionCall: {
        id: 'call_1',
        name: 'read_file',
        args: { path: 'a.ts' },
      },
      thoughtSignature: 'gem-fn-sig',
      partMetadata: {
        [PROVIDER_TOOL_CALL_ID_METADATA]: 'raw_1',
        [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'gemini',
      },
    };
    const recorded = redactStructuredOutputArgsForRecording(part);
    expect(recorded).toEqual({
      functionCall: {
        id: 'call_1',
        name: 'read_file',
        args: { path: 'a.ts' },
      },
      thoughtSignature: 'gem-fn-sig',
      partMetadata: {
        [PROVIDER_TOOL_CALL_ID_METADATA]: 'raw_1',
        [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'gemini',
      },
    });
  });

  it('aligns isThoughtSignatureSentOnWire, slimCompactionInput, and recovery budgeting with origin isolation', () => {
    const bigSig = 'EqQBC' + 's'.repeat(40_000);
    const anthropicEmptyThought = withThoughtSignatureOrigin(
      { text: '', thought: true, thoughtSignature: bigSig },
      'anthropic',
    );
    const geminiFnPart = withThoughtSignatureOrigin(
      {
        functionCall: { id: 'c1', name: 'read_file', args: {} },
        thoughtSignature: 'g'.repeat(40_000),
      },
      'gemini',
    );
    const geminiThoughtPart = withThoughtSignatureOrigin(
      { text: 'plan', thought: true, thoughtSignature: 'g'.repeat(40_000) },
      'gemini',
    );
    const openaiFnPart = withThoughtSignatureOrigin(
      {
        functionCall: { id: 'c2', name: 'read_file', args: {} },
        thoughtSignature: 'o'.repeat(40_000),
      },
      'openai',
    );

    // Cross-provider signatures are NOT billed on the wire.
    expect(
      isThoughtSignatureSentOnWire(anthropicEmptyThought, AuthType.USE_GEMINI),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(
        anthropicEmptyThought,
        AuthType.USE_VERTEX_AI,
      ),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(
        anthropicEmptyThought,
        AuthType.USE_ANTHROPIC,
      ),
    ).toBe(true);
    expect(
      isThoughtSignatureSentOnWire(geminiThoughtPart, AuthType.USE_ANTHROPIC),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(geminiThoughtPart, AuthType.USE_GEMINI),
    ).toBe(true);
    expect(
      isThoughtSignatureSentOnWire(geminiFnPart, AuthType.USE_OPENAI),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(openaiFnPart, AuthType.USE_GEMINI),
    ).toBe(false);
    expect(
      isThoughtSignatureSentOnWire(openaiFnPart, AuthType.USE_OPENAI),
    ).toBe(true);

    // Recovery budget does not inflate Gemini prompt estimate with Anthropic signature.
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'hi' }] },
      {
        role: 'model',
        parts: [anthropicEmptyThought, { text: 'short reply' }],
      },
    ];
    const recoveryUserContent: Content = {
      role: 'user',
      parts: [{ text: 'continue' }],
    };
    const geminiEstimate = computeRecoveryPromptEstimate({
      lastResponseReportedUsage: true,
      lastPromptTokenCount: 1_000,
      lastOutputTokenCount: 200,
      lastResponseOutputParts: [anthropicEmptyThought, { text: 'short reply' }],
      recoveryUserContent,
      getRecoveryContents: () => [...history, recoveryUserContent],
      imageTokenEstimate: 0,
      authType: AuthType.USE_GEMINI,
    });
    const anthropicEstimate = computeRecoveryPromptEstimate({
      lastResponseReportedUsage: true,
      lastPromptTokenCount: 1_000,
      lastOutputTokenCount: 200,
      lastResponseOutputParts: [anthropicEmptyThought, { text: 'short reply' }],
      recoveryUserContent,
      getRecoveryContents: () => [...history, recoveryUserContent],
      imageTokenEstimate: 0,
      authType: AuthType.USE_ANTHROPIC,
    });
    expect(anthropicEstimate - geminiEstimate).toBeGreaterThan(5_000);

    // Cold-compaction slimming drops foreign Anthropic signature on Gemini cleanly
    // without counting the wire-silent empty thought as a stripped thought.
    const slimmed = slimCompactionInput(history, undefined, {
      targetAuthType: AuthType.USE_GEMINI,
      stripUnsignedThoughts: true,
    });
    expect(slimmed.stats.unsentThoughtSignaturesDropped).toBe(1);
    expect(slimmed.stats.thoughtsStripped).toBe(0);
    expect(slimmed.slimmedHistory[1]?.parts).toEqual([{ text: 'short reply' }]);
  });

  it('preserves thoughtSignature origin in portable session snapshots', () => {
    const sourceSessionId = '11111111-1111-4111-8111-111111111111';
    const targetSessionId = '22222222-2222-4222-8222-222222222222';
    const jsonl = [
      {
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        sessionId: sourceSessionId,
        timestamp: '2027-01-02T00:00:00Z',
        cwd: '/origin',
        version: '0.36.1',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'u-1',
        sessionId: sourceSessionId,
        timestamp: '2027-01-02T00:00:01Z',
        cwd: '/origin',
        version: '0.36.1',
        message: {
          role: 'model',
          parts: [
            withThoughtSignatureOrigin(
              { text: '', thought: true, thoughtSignature: 'ant-sig' },
              'anthropic',
            ),
            withThoughtSignatureOrigin(
              {
                functionCall: { id: 'c1', name: 'read_file', args: {} },
                thoughtSignature: 'gem-sig',
              },
              'gemini',
            ),
          ],
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n');

    const portable = preparePortableSession(jsonl, sourceSessionId, {
      sessionId: targetSessionId,
      cwd: '/target',
    });
    const portableRecords = portable.jsonl
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { message?: Content });
    const assistantParts = portableRecords[1]?.message?.parts ?? [];
    expect(assistantParts[0]?.partMetadata).toEqual({
      [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'anthropic',
    });
    expect(assistantParts[1]?.partMetadata).toEqual({
      [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'gemini',
    });
  });
});
