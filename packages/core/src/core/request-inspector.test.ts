/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import { AuthType } from './contentGenerator.js';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  DATE_REMINDER_METADATA,
  RETAINED_COMPACTION_TAIL_REMINDER,
} from './environmentContext.js';
import {
  REQUEST_INSPECTOR_LIMITS,
  SessionRequestInspector,
  redactSafePreviewText,
  requestInspector,
  runWithRequestInspectorSuppressed,
} from './request-inspector.js';
import { runWithChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { subagentIdentityContext } from '../utils/subagentNameContext.js';
import { LoggingContentGenerator } from './loggingContentGenerator/loggingContentGenerator.js';
import type { Config } from '../config/config.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from './contentGenerator.js';

function makeConfig(sessionId = 'sess-1') {
  return { getSessionId: () => sessionId };
}

describe('SessionRequestInspector', () => {
  it('defaults to disabled and records nothing until explicitly enabled', () => {
    const config = makeConfig('sess-default-off');
    const inspector = new SessionRequestInspector(config, 'sess-default-off');

    expect(inspector.isEnabled()).toBe(false);
    expect(requestInspector(config)).toBe(inspector);

    const handle = inspector.beginRequest({
      request: {
        model: 'qwen-coder',
        contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
      },
      promptId: 'p-1',
      authType: AuthType.USE_OPENAI,
    });
    expect(handle).toBeUndefined();

    inspector.recordCompression({
      triggerReason: 'manual',
      originalTokenCount: 1000,
      newTokenCount: 200,
    });

    const snap = inspector.snapshot();
    expect(snap.enabled).toBe(false);
    expect(snap.requests).toEqual([]);
    expect(snap.compressions).toEqual([]);
    expect(snap.estimatedMemoryBytes).toBe(0);
  });

  it('strictly isolates sessions by Config reference and sessionId', () => {
    let activeId = 'sess-a';
    const configA = { getSessionId: () => activeId };
    const configB = { getSessionId: () => 'sess-b' };

    const inspectorA = new SessionRequestInspector(configA, 'sess-a');
    const inspectorB = new SessionRequestInspector(configB, 'sess-b');
    inspectorA.setEnabled(true);

    expect(requestInspector(configA)).toBe(inspectorA);
    expect(requestInspector(configA, 'sess-b')).toBeUndefined();
    expect(requestInspector(configB)).toBe(inspectorB);
    expect(inspectorB.isEnabled()).toBe(false);

    // Session ID rotation (/clear on the same Config) invalidates lookup.
    activeId = 'sess-a-next';
    expect(requestInspector(configA)).toBeUndefined();
  });

  it('whitelists safe ordered entries and never leaks instructions, thoughts, secrets, headers, or raw tool payloads', () => {
    const config = makeConfig('sess-sec');
    const inspector = new SessionRequestInspector(config, 'sess-sec');
    inspector.setEnabled(true);

    const runtimeApiKey = 'sk-runtimeApiSecretValue9876543210';
    const req: GenerateContentParameters = {
      model: 'qwen-max',
      config: {
        systemInstruction:
          'TOP_SECRET_SYSTEM_INSTRUCTION_DO_NOT_EXPOSE internal developer policy',
        tools: [
          {
            functionDeclarations: [
              {
                name: 'read_file',
                description: 'SECRET_TOOL_SCHEMA_DESCRIPTION_DO_NOT_EXPOSE',
                parametersJsonSchema: {
                  type: 'object',
                  properties: {
                    secretParamDesc: { type: 'string' },
                  },
                },
              },
              {
                name: 'run_shell_command',
                description: 'Shell tool',
              },
            ],
          },
        ],
      },
      contents: [
        // Startup context reminder
        {
          role: 'user',
          parts: [
            {
              text: '<system-reminder>\nSTARTUP_INTERNAL_SECRET_CONTEXT\n</system-reminder>',
            },
          ],
        },
        // Mixed user turn: date reminder + memory snapshot + embedded reminder + real user text with secrets
        {
          role: 'user',
          parts: [
            {
              text: '<system-reminder>\nThe current date is today\n</system-reminder>',
              partMetadata: { [DATE_REMINDER_METADATA]: '2026-12-15' },
            },
            {
              text: 'MEMORY_CATALOG_INTERNAL_TEXT',
              partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true },
            },
            {
              text:
                '<system-reminder>\nEMBEDDED_INTERNAL_REMINDER\n</system-reminder>\n' +
                `Please inspect https://alice:my secret pass@example.com/repo ` +
                `with Bearer superSecretBearerToken99999 and ${runtimeApiKey} ` +
                `and key sk-userPastedSecretKey1234567890`,
            },
            {
              inlineData: {
                mimeType: 'image/png',
                data: 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVpfU0VDUkVUX0JBU0U2NA==',
              },
            },
          ],
        },
        // Model turn with hidden thought + tool call containing sensitive args
        {
          role: 'model',
          parts: [
            {
              thought: true,
              text: 'HIDDEN_CHAIN_OF_THOUGHT_REASONING_NEVER_SHOW',
            },
            {
              functionCall: {
                id: 'call-1',
                name: 'read_file',
                args: {
                  file_path: '/Users/alice/.env',
                  secretArgPayload: 'RAW_TOOL_CALL_ARG_VALUE_SECRET',
                },
              },
            },
          ],
        },
        // Tool response containing sensitive raw output
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: {
                  output: 'DATABASE_PASSWORD=RAW_TOOL_RESPONSE_SECRET_VALUE',
                },
              },
            },
          ],
        },
        // Model visible reply + unclosed internal tag resilience on user follow-up
        {
          role: 'model',
          parts: [
            {
              text: 'I inspected the file and found the configuration issue.',
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              text: 'Visible prefix <system-reminder>UNCLOSED_INTERNAL_PROMPT_LEAK',
            },
          ],
        },
        // Unknown future part shape must fail closed
        {
          role: 'user',
          parts: [
            {
              executableCode: {
                code: 'UNKNOWN_PART_SECRET_CODE',
              },
            } as unknown as Record<string, unknown>,
          ],
        },
      ],
    };

    const handle = inspector.beginRequest({
      request: req,
      promptId: 'prompt-sec-1',
      authType: AuthType.USE_ANTHROPIC,
      runtimeSecrets: [runtimeApiKey],
    });
    expect(handle).toBeDefined();
    handle!.finish('success', {
      promptTokenCount: 1500,
      cachedContentTokenCount: 400,
      candidatesTokenCount: 120,
      thoughtsTokenCount: 300,
    });

    const snap = inspector.snapshot();
    const serialized = JSON.stringify(snap);

    // Zero leakage assertions across the entire serialized payload.
    const forbiddenSubstrings = [
      'TOP_SECRET_SYSTEM_INSTRUCTION_DO_NOT_EXPOSE',
      'SECRET_TOOL_SCHEMA_DESCRIPTION_DO_NOT_EXPOSE',
      'secretParamDesc',
      'STARTUP_INTERNAL_SECRET_CONTEXT',
      'MEMORY_CATALOG_INTERNAL_TEXT',
      'EMBEDDED_INTERNAL_REMINDER',
      'my secret pass',
      'superSecretBearerToken99999',
      runtimeApiKey,
      'sk-userPastedSecretKey1234567890',
      'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVpfU0VDUkVUX0JBU0U2NA==',
      'HIDDEN_CHAIN_OF_THOUGHT_REASONING_NEVER_SHOW',
      'RAW_TOOL_CALL_ARG_VALUE_SECRET',
      '/Users/alice/.env',
      'RAW_TOOL_RESPONSE_SECRET_VALUE',
      'DATABASE_PASSWORD',
      'UNCLOSED_INTERNAL_PROMPT_LEAK',
      'UNKNOWN_PART_SECRET_CODE',
    ];
    for (const secret of forbiddenSubstrings) {
      expect(serialized).not.toContain(secret);
    }

    expect(snap.requests).toHaveLength(1);
    const first = snap.requests[0]!;
    expect(first.protocol).toBe('anthropic');
    expect(first.outcome).toBe('success');
    expect(first.reportedUsage).toEqual({
      promptTokens: 1500,
      cachedTokens: 400,
      outputTokens: 120,
      thoughtsTokens: 300,
    });

    // Verify exact ordered kinds.
    expect(first.entries.map((e) => e.kind)).toEqual([
      'system_instruction',
      'tool_declarations',
      'system_context',
      'system_context',
      'system_context',
      'system_context',
      'user_message',
      'media_attachment',
      'hidden_reasoning',
      'tool_call',
      'tool_result',
      'assistant_message',
      'system_context',
      'user_message',
      'other_omitted',
    ]);

    const toolDecl = first.entries.find((e) => e.kind === 'tool_declarations')!;
    expect(toolDecl.toolCount).toBe(2);
    expect(toolDecl.toolNames).toEqual(['read_file', 'run_shell_command']);

    const userMsg = first.entries.find((e) => e.kind === 'user_message')!;
    expect(userMsg.visibility).toBe('safe_excerpt');
    expect(userMsg.redacted).toBe(true);
    expect(userMsg.excerpt).toContain('<redacted>');
    expect(userMsg.excerpt).toContain('Please inspect');

    const toolCall = first.entries.find((e) => e.kind === 'tool_call')!;
    expect(toolCall.toolName).toBe('read_file');
    expect(toolCall.argKeys).toEqual(['file_path', 'secretArgPayload']);
    expect(toolCall.omittedReason).toBe('raw_tool_payload');

    const toolResult = first.entries.find((e) => e.kind === 'tool_result')!;
    expect(toolResult.toolName).toBe('read_file');
    expect(toolResult.toolOutcome).toBe('ok');
    expect(toolResult.omittedReason).toBe('raw_tool_payload');

    const media = first.entries.find((e) => e.kind === 'media_attachment')!;
    expect(media.mimeType).toBe('image/png');
    expect(media.omittedReason).toBe('binary_media');
  });

  it('excludes internal prompts, subagent contexts, and suppressed recordings', () => {
    const config = makeConfig('sess-scope');
    const inspector = new SessionRequestInspector(config, 'sess-scope');
    inspector.setEnabled(true);

    const baseReq: GenerateContentParameters = {
      model: 'qwen-coder',
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    };

    expect(
      inspector.beginRequest({
        request: baseReq,
        promptId: 'side-query:chat-compression',
      }),
    ).toBeUndefined();

    expect(
      runWithRequestInspectorSuppressed(() =>
        inspector.beginRequest({
          request: baseReq,
          promptId: 'turn-prompt-reused-by-side-query',
        }),
      ),
    ).toBeUndefined();

    expect(
      subagentIdentityContext.run({ id: 'sub-1', type: 'explore' }, () =>
        inspector.beginRequest({
          request: baseReq,
          promptId: 'prompt-sub-1',
        }),
      ),
    ).toBeUndefined();

    expect(
      runWithChatRecordingSuppressed(() =>
        inspector.beginRequest({
          request: baseReq,
          promptId: 'prompt-fork-1',
        }),
      ),
    ).toBeUndefined();

    expect(inspector.snapshot().requests).toEqual([]);
  });

  it('clears buffers on disable, clear, and dispose, and ignores stale in-flight finish calls', () => {
    const config = makeConfig('sess-clear');
    const inspector = new SessionRequestInspector(config, 'sess-clear');
    inspector.setEnabled(true);

    const handle = inspector.beginRequest({
      request: {
        model: 'qwen-coder',
        contents: [{ role: 'user', parts: [{ text: 'turn 1' }] }],
      },
      promptId: 'p-1',
    });
    expect(inspector.snapshot().requests).toHaveLength(1);
    const oldFingerprint =
      inspector.snapshot().requests[0]!.entries[0]!.fingerprint;

    // Disable immediately wipes memory and rotates HMAC salt.
    const disabledSnap = inspector.setEnabled(false);
    expect(disabledSnap.enabled).toBe(false);
    expect(disabledSnap.requests).toEqual([]);
    expect(disabledSnap.estimatedMemoryBytes).toBe(0);

    // Late finish from pre-disable request must be a no-op.
    handle!.finish('success', { promptTokenCount: 999 });
    expect(inspector.snapshot().requests).toEqual([]);

    // Re-enabling produces a fresh salt so fingerprints cannot correlate across sessions/enables.
    inspector.setEnabled(true);
    inspector.beginRequest({
      request: {
        model: 'qwen-coder',
        contents: [{ role: 'user', parts: [{ text: 'turn 1' }] }],
      },
      promptId: 'p-2',
    });
    const newFingerprint =
      inspector.snapshot().requests[0]!.entries[0]!.fingerprint;
    expect(newFingerprint).not.toBe(oldFingerprint);

    inspector.dispose();
    expect(inspector.isEnabled()).toBe(false);
    expect(inspector.snapshot().requests).toEqual([]);
    expect(requestInspector(config)).toBeUndefined();
    // Cannot re-enable after dispose.
    inspector.setEnabled(true);
    expect(inspector.isEnabled()).toBe(false);
  });

  it('enforces maxRequests and maxEntriesPerRequest caps and marks truncated', () => {
    const config = makeConfig('sess-limits');
    const inspector = new SessionRequestInspector(config, 'sess-limits');
    inspector.setEnabled(true);

    const manyParts = Array.from({ length: 95 }, (_, i) => ({
      role: 'user' as const,
      parts: [{ text: `message ${i}` }],
    }));

    for (let i = 0; i < REQUEST_INSPECTOR_LIMITS.maxRequests + 3; i++) {
      inspector.beginRequest({
        request: {
          model: 'qwen-coder',
          contents:
            i === 0
              ? manyParts
              : [{ role: 'user', parts: [{ text: `turn ${i}` }] }],
        },
        promptId: `p-${i}`,
      });
    }

    const snap = inspector.snapshot();
    expect(snap.requests).toHaveLength(REQUEST_INSPECTOR_LIMITS.maxRequests);
    expect(snap.truncated).toBe(true);
    expect(snap.requests[0]!.seq).toBe(4);
    expect(snap.estimatedMemoryBytes).toBeLessThanOrEqual(
      REQUEST_INSPECTOR_LIMITS.maxSessionBytes,
    );

    // Check entry cap directly on a fresh inspector.
    const capped = new SessionRequestInspector(
      makeConfig('sess-cap'),
      'sess-cap',
    );
    capped.setEnabled(true);
    capped.beginRequest({
      request: { model: 'qwen-coder', contents: manyParts },
      promptId: 'p-many',
    });
    const cappedReq = capped.snapshot().requests[0]!;
    expect(cappedReq.entries).toHaveLength(
      REQUEST_INSPECTOR_LIMITS.maxEntriesPerRequest,
    );
    expect(cappedReq.totalEntryCount).toBe(95);
    expect(cappedReq.entriesTruncated).toBe(true);
  });

  it('tracks evidence-backed compression lifecycle across missing_before, awaiting_after, ready, and before_evicted', () => {
    const config = makeConfig('sess-compress');
    const inspector = new SessionRequestInspector(config, 'sess-compress');
    inspector.setEnabled(true);

    // Compression before any request -> missing_before_request
    inspector.recordCompression({
      triggerReason: 'manual',
      originalTokenCount: 50_000,
      newTokenCount: 10_000,
    });
    expect(inspector.snapshot().compressions[0]!.evidenceStatus).toBe(
      'missing_before_request',
    );

    // Request #1 arrives (also binds as afterRequestSeq for #1, though still missing before)
    inspector.beginRequest({
      request: {
        model: 'qwen-coder',
        contents: [
          { role: 'user', parts: [{ text: 'First question' }] },
          { role: 'model', parts: [{ text: 'First answer' }] },
        ],
      },
      promptId: 'p-1',
    });

    // Compression after request #1 -> awaiting_after_request
    inspector.recordCompression({
      triggerReason: 'token_limit',
      originalTokenCount: 120_000,
      newTokenCount: 24_000,
      newTokenCountIsEstimated: true,
    });
    expect(inspector.snapshot().compressions[1]!.evidenceStatus).toBe(
      'awaiting_after_request',
    );
    expect(inspector.snapshot().compressions[1]!.beforeRequestSeq).toBe(1);
    expect(inspector.snapshot().compressions[1]!.afterRequestSeq).toBeNull();

    // Post-compression request #2 arrives with compressed summary prefix
    inspector.beginRequest({
      request: {
        model: 'qwen-coder',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: 'Resume the prior task from <state_snapshot>SECRET</state_snapshot>',
              },
            ],
          },
          {
            role: 'model',
            parts: [{ text: 'Got it. Thanks for the additional context!' }],
          },
          {
            role: 'user',
            parts: [{ text: RETAINED_COMPACTION_TAIL_REMINDER }],
          },
          { role: 'user', parts: [{ text: 'Continue after compression' }] },
        ],
      },
      promptId: 'p-2',
    });

    const readySnap = inspector.snapshot();
    expect(readySnap.compressions[1]!.evidenceStatus).toBe('ready');
    expect(readySnap.compressions[1]!.beforeRequestSeq).toBe(1);
    expect(readySnap.compressions[1]!.afterRequestSeq).toBe(2);
    // Verify compressed summary prefix is classified safely without exposing template text.
    const postReq = readySnap.requests[1]!;
    expect(postReq.entries.map((e) => e.kind)).toEqual([
      'compaction_summary',
      'compaction_bridge',
      'compaction_bridge',
      'user_message',
    ]);
    expect(JSON.stringify(postReq)).not.toContain('Resume the prior task');
    expect(JSON.stringify(postReq)).not.toContain('SECRET');

    // Push enough new requests to evict seq #1 -> before_evicted
    for (let i = 0; i < REQUEST_INSPECTOR_LIMITS.maxRequests; i++) {
      inspector.beginRequest({
        request: {
          model: 'qwen-coder',
          contents: [{ role: 'user', parts: [{ text: `followup ${i}` }] }],
        },
        promptId: `p-f-${i}`,
      });
    }
    expect(inspector.snapshot().compressions[1]!.evidenceStatus).toBe(
      'before_evicted',
    );
  });

  it('redacts PEM keys, JWTs, API keys, and whitespace URL credentials without breaking normal sentences', () => {
    const pem = redactSafePreviewText(
      'key: -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----',
    );
    expect(pem.redacted).toBe(true);
    expect(pem.text).not.toContain('MIIEowIBAAKCAQEA');

    const jwt = redactSafePreviewText(
      'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456',
    );
    expect(jwt.redacted).toBe(true);
    expect(jwt.text).not.toContain('eyJhbGciOiJIUzI1NiJ9');

    const normalSentence = redactSafePreviewText(
      'See https://example.com for docs, contact support@example.com for help.',
    );
    expect(normalSentence.redacted).toBe(false);
    expect(normalSentence.text).toContain('https://example.com');
    expect(normalSentence.text).toContain('support@example.com');

    const newlineUrl = redactSafePreviewText(
      'fetch https://alice:pass\nword@example.com/private',
    );
    expect(newlineUrl.redacted).toBe(true);
    expect(newlineUrl.text).not.toContain('pass');
    expect(newlineUrl.text).not.toContain('word');

    const quotedSecret = redactSafePreviewText(
      'password="my multi word secret" and API_SECRET=\'another spaced secret\'',
    );
    expect(quotedSecret.redacted).toBe(true);
    expect(quotedSecret.text).not.toContain('multi word secret');
    expect(quotedSecret.text).not.toContain('another spaced secret');
  });

  it('strips inline <think>/<thought> blocks from assistant replies and classifies orphan compaction summaries', () => {
    const config = makeConfig('sess-think');
    const inspector = new SessionRequestInspector(config, 'sess-think');
    inspector.setEnabled(true);

    inspector.beginRequest({
      request: {
        model: 'qwen-coder',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: 'Resume the prior task\n<state_snapshot>INTERNAL_SUMMARY_DATA</state_snapshot>',
              },
            ],
          },
          {
            role: 'model',
            parts: [
              {
                text: '<think>SECRET_INLINE_CHAIN_OF_THOUGHT</think>Visible final answer.',
              },
            ],
          },
          {
            role: 'model',
            parts: [
              {
                text: 'Prefix <thought>UNCLOSED_SECRET_THOUGHT_LEAK',
              },
            ],
          },
        ],
      },
      promptId: 'p-think-1',
    });

    const snap = inspector.snapshot();
    const json = JSON.stringify(snap);
    expect(json).not.toContain('INTERNAL_SUMMARY_DATA');
    expect(json).not.toContain('SECRET_INLINE_CHAIN_OF_THOUGHT');
    expect(json).not.toContain('UNCLOSED_SECRET_THOUGHT_LEAK');
    expect(snap.requests[0]!.entries.map((e) => e.kind)).toEqual([
      'compaction_summary',
      'hidden_reasoning',
      'assistant_message',
      'hidden_reasoning',
      'assistant_message',
    ]);
    expect(snap.requests[0]!.entries[2]!.excerpt).toBe('Visible final answer.');
    expect(snap.requests[0]!.entries[4]!.excerpt).toBe('Prefix');
  });

  it('omits relevant memory recall blocks, compaction transcript hints, acks, and post-compact embedded file attachments', () => {
    const config = makeConfig('sess-real-injections');
    const inspector = new SessionRequestInspector(
      config,
      'sess-real-injections',
    );
    inspector.setEnabled(true);

    inspector.beginRequest({
      request: {
        model: 'qwen-coder',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: '## Relevant memory\n\nUse the following memories only when relevant.\n### Secret Memory Note\nPRIVATE_MEMORY_BODY_DO_NOT_LEAK',
              },
              {
                text: '<compaction-transcript-hint>search /Users/alice/.qwen/projects/x.jsonl</compaction-transcript-hint>\nSummary text',
              },
            ],
          },
          {
            role: 'model',
            parts: [{ text: 'Got it. Thanks for the additional context!' }],
          },
          {
            role: 'user',
            parts: [
              {
                text: 'Recently accessed file (full current content embedded):\n## /tmp/fixture-secret.txt\n```\nAPP_MODE=test\nDB_PASSWORD=LEAK\n```',
              },
              {
                text: 'The following files were recently accessed before context was compacted.\n- /tmp/private.ts',
              },
              {
                text: 'Recent visual snapshots preserved from before context was compacted (use view_image):\n1. args={"secret":"x"}',
              },
              {
                text: 'Actual user follow-up after compression.',
              },
            ],
          },
        ],
      },
      promptId: 'p-real-1',
    });

    const snap = inspector.snapshot();
    const json = JSON.stringify(snap);
    expect(json).not.toContain('PRIVATE_MEMORY_BODY_DO_NOT_LEAK');
    expect(json).not.toContain('compaction-transcript-hint');
    expect(json).not.toContain('/Users/alice/.qwen');
    expect(json).not.toContain('fixture-secret.txt');
    expect(json).not.toContain('APP_MODE=test');
    expect(json).not.toContain('/tmp/private.ts');
    expect(json).not.toContain('args={"secret":"x"}');
    expect(json).not.toContain('Got it. Thanks for the additional context!');

    expect(snap.requests[0]!.entries.map((e) => e.kind)).toEqual([
      'system_context',
      'compaction_summary',
      'compaction_bridge',
      'compaction_bridge',
      'compaction_bridge',
      'compaction_bridge',
      'user_message',
    ]);
    expect(snap.requests[0]!.entries[6]!.excerpt).toBe(
      'Actual user follow-up after compression.',
    );
  });

  it('integrates cleanly with LoggingContentGenerator for both non-streaming and streaming calls', async () => {
    const mockConfig = {
      getSessionId: () => 'sess-lcg',
      getTelemetryUserId: () => undefined,
      getTelemetryLogPromptsEnabled: () => false,
      getUsageStatisticsEnabled: () => false,
      getEnableOpenAILogging: () => false,
      getOpenAILoggingDir: () => undefined,
      getContentGeneratorConfig: () => ({
        model: 'qwen-coder',
        authType: AuthType.USE_OPENAI,
        apiKey: 'sk-providerApiKeySecret999999999',
      }),
      getChatRecordingService: () => undefined,
      notifyRequestLifecycle: vi.fn(),
      getTelemetrySensitiveSpanAttributeMaxLength: () => 0,
      getDebugMode: () => false,
    } as unknown as Config;

    const inspector = new SessionRequestInspector(mockConfig, 'sess-lcg');

    const wrapped: ContentGenerator = {
      generateContent: vi.fn(async () => ({
        candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }],
        usageMetadata: { promptTokenCount: 321, cachedContentTokenCount: 100 },
      })) as unknown as ContentGenerator['generateContent'],
      generateContentStream: vi.fn(async () =>
        (async function* () {
          yield {
            candidates: [
              { content: { role: 'model', parts: [{ text: 'streamed' }] } },
            ],
            usageMetadata: {
              promptTokenCount: 456,
              cachedContentTokenCount: 200,
            },
          };
        })(),
      ) as unknown as ContentGenerator['generateContentStream'],
      countTokens: vi.fn(),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    const generatorConfig: ContentGeneratorConfig = {
      model: 'qwen-coder',
      authType: AuthType.USE_OPENAI,
      apiKey: 'sk-providerApiKeySecret999999999',
    };
    const loggingGen = new LoggingContentGenerator(
      wrapped,
      mockConfig,
      generatorConfig,
    );

    // Disabled by default -> nothing captured.
    await loggingGen.generateContent(
      {
        model: 'qwen-coder',
        contents: [{ role: 'user', parts: [{ text: 'before enable' }] }],
      },
      'p-0',
    );
    expect(inspector.snapshot().requests).toEqual([]);

    // Enable -> captures both non-streaming and streaming requests with usage metadata.
    inspector.setEnabled(true);
    await loggingGen.generateContent(
      {
        model: 'qwen-coder',
        contents: [
          {
            role: 'user',
            parts: [{ text: 'hello sk-providerApiKeySecret999999999' }],
          },
        ],
      },
      'p-1',
    );

    const stream = await loggingGen.generateContentStream(
      {
        model: 'qwen-coder',
        contents: [
          { role: 'user', parts: [{ text: 'hello' }] },
          { role: 'model', parts: [{ text: 'ok' }] },
          { role: 'user', parts: [{ text: 'follow up' }] },
        ],
      },
      'p-2',
    );
    for await (const _chunk of stream) {
      // drain
    }

    const snap = inspector.snapshot();
    expect(snap.requests).toHaveLength(2);
    expect(snap.requests[0]!.outcome).toBe('success');
    expect(snap.requests[0]!.reportedUsage?.promptTokens).toBe(321);
    expect(JSON.stringify(snap)).not.toContain(
      'sk-providerApiKeySecret999999999',
    );
    expect(snap.requests[1]!.outcome).toBe('success');
    expect(snap.requests[1]!.reportedUsage?.promptTokens).toBe(456);
    expect(snap.requests[1]!.reportedUsage?.cachedTokens).toBe(200);
  });
});
