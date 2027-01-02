/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GenerateContentResponse } from '@google/genai';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';
import { describe, expect, it } from 'vitest';
import {
  RESTRICTED_READONLY_LIMITS,
  RESTRICTED_READONLY_TOOL_NAMES,
  runReadOnlyWorkspacePrompt,
} from './restricted-readonly-tools.js';
import type { RestrictedTurnCapture } from './tool-ceiling.js';
import {
  createMockConfig,
  createWorkspaceFixture,
  modelResponse,
} from './restricted-readonly-tools.test-helper.js';

describe('restricted read-only prompt loop', () => {
  it('runs a multi-step read-only investigation loop and commits only clean plain-text history', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const emitted: string[] = [];
    const capture: RestrictedTurnCapture = {
      promptId: 'daemon-prompt-1',
      ceiling: 'read-only-workspace',
      turnId: 'native-turn-1',
    };

    generateContent
      .mockResolvedValueOnce(
        modelResponse(
          [
            {
              functionCall: {
                id: 'c1',
                name: 'glob',
                args: { pattern: 'src/**/*.ts' },
              },
            },
            {
              functionCall: {
                id: 'c2',
                name: 'grep_search',
                args: { pattern: 'FIND_ME_42' },
              },
            },
          ],
          {
            promptTokenCount: 100,
            candidatesTokenCount: 20,
            totalTokenCount: 120,
          },
        ),
      )
      .mockResolvedValueOnce(
        modelResponse(
          [
            {
              functionCall: {
                id: 'c3',
                name: 'read_file',
                args: { path: 'src/nested/util.ts' },
              },
            },
          ],
          {
            promptTokenCount: 150,
            candidatesTokenCount: 15,
            totalTokenCount: 165,
          },
        ),
      )
      .mockResolvedValueOnce(
        modelResponse(
          [{ text: 'Found NEEDLE = FIND_ME_42 in src/nested/util.ts.' }],
          {
            promptTokenCount: 200,
            candidatesTokenCount: 30,
            totalTokenCount: 230,
          },
        ),
      );

    const response = await runReadOnlyWorkspacePrompt(
      config,
      'Locate NEEDLE in the repo.',
      'native-turn-1',
      new AbortController().signal,
      async (text) => {
        emitted.push(text);
      },
      capture,
    );

    expect(response).toEqual({ stopReason: 'end_turn' });
    expect(capture.generated).toBe(true);
    expect(emitted).toEqual([
      'Found NEEDLE = FIND_ME_42 in src/nested/util.ts.',
    ]);
    expect(generateContent).toHaveBeenCalledTimes(3);

    // Every model call declares ONLY the 4 read-only workspace tools.
    for (const call of generateContent.mock.calls) {
      const tools = call[1].tools;
      expect(tools).toHaveLength(1);
      expect(
        tools[0].functionDeclarations.map((d: { name: string }) => d.name),
      ).toEqual([...RESTRICTED_READONLY_TOOL_NAMES]);
      expect(call[4]).toBe('native-turn-1');
    }

    // Committed chat history and transcript contain ONLY plain-text user + assistant pair.
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      role: 'user',
      parts: [{ text: 'Locate NEEDLE in the repo.' }],
    });
    expect(history[1]).toEqual({
      role: 'model',
      parts: [{ text: 'Found NEEDLE = FIND_ME_42 in src/nested/util.ts.' }],
    });
    expect(recording.recordUserMessage).toHaveBeenCalledWith(
      [{ text: 'Locate NEEDLE in the repo.' }],
      undefined,
      undefined,
      'native-turn-1',
    );
    expect(recording.recordAssistantTurn).toHaveBeenCalledWith({
      model: 'test-model',
      message: [{ text: 'Found NEEDLE = FIND_ME_42 in src/nested/util.ts.' }],
      tokens: expect.objectContaining({
        promptTokenCount: 450,
        candidatesTokenCount: 65,
        totalTokenCount: 515,
      }),
    });
  });

  it('preserves intermediate thought parts in memory without persisting reasoning content', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const emitted: string[] = [];
    const capture: RestrictedTurnCapture = {
      promptId: 'p-reasoning',
      ceiling: 'read-only-workspace',
    };
    const reasoningMarker = 'SECRET_REASONING_MARKER';
    const signedCall = {
      functionCall: { id: 'c1', name: 'list_directory', args: {} },
      thoughtSignature: 'sig',
      partMetadata: { 'qwen-code:thought-signature-origin': 'gemini' },
    };
    generateContent
      .mockResolvedValueOnce(
        modelResponse([{ text: reasoningMarker, thought: true }, signedCall]),
      )
      .mockResolvedValueOnce(modelResponse([{ text: 'Done.' }]));

    const response = await runReadOnlyWorkspacePrompt(
      config,
      'Check workspace.',
      'turn-reasoning',
      new AbortController().signal,
      async (text) => {
        emitted.push(text);
      },
      capture,
    );

    expect(response).toEqual({ stopReason: 'end_turn' });
    expect(capture.generated).toBe(true);
    expect(emitted).toEqual(['Done.']);
    expect(generateContent).toHaveBeenCalledTimes(2);
    const secondRequest = generateContent.mock.calls[1]![0] as Array<{
      role: string;
      parts?: Array<{
        text?: string;
        thought?: boolean;
        functionCall?: { name?: string };
      }>;
    }>;
    const assistant = secondRequest.find((entry) => entry.role === 'model');
    expect(assistant?.parts?.[0]).toEqual({
      text: reasoningMarker,
      thought: true,
    });
    expect(assistant?.parts?.[1]).toEqual(signedCall);
    expect(history).toHaveLength(2);
    expect(JSON.stringify(history)).not.toContain(reasoningMarker);
    expect(JSON.stringify(emitted)).not.toContain(reasoningMarker);
    expect(recording.recordAssistantTurn).toHaveBeenCalledWith({
      model: 'test-model',
      message: [{ text: 'Done.' }],
      tokens: undefined,
    });
  });

  it('renames reused tool call ids across steps without stalling', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent } = createMockConfig(ws);
    const capture: RestrictedTurnCapture = {
      promptId: 'p-reuse',
      ceiling: 'read-only-workspace',
    };

    generateContent
      .mockResolvedValueOnce(
        modelResponse([
          {
            functionCall: {
              id: 'ro_1_0_1',
              name: 'list_directory',
              args: {},
            },
          },
        ]),
      )
      .mockResolvedValueOnce(
        modelResponse([
          {
            functionCall: {
              id: 'ro_1_0_1',
              name: 'read_file',
              args: { path: 'README.md' },
            },
          },
        ]),
      )
      .mockResolvedValueOnce(modelResponse([{ text: 'Done.' }]));

    const response = await runReadOnlyWorkspacePrompt(
      config,
      'Reuse a tool call id.',
      'turn-reuse',
      new AbortController().signal,
      async () => {},
      capture,
    );

    expect(response).toEqual({ stopReason: 'end_turn' });
    expect(capture.generated).toBe(true);
    expect(history).toHaveLength(2);
    const finalContents = generateContent.mock.calls[2]![0] as Array<{
      parts?: Array<{ functionCall?: { id?: string } }>;
    }>;
    const callIds = finalContents
      .flatMap((content) => content.parts ?? [])
      .flatMap((part) => (part.functionCall?.id ? [part.functionCall.id] : []));
    expect(callIds).toEqual(['ro_1_0_1', 'ro_1_0_2']);
  });

  it.each([
    [
      FinishReason.MAX_TOKENS,
      'The cause of the failure is',
      'MAX_TOKENS',
      undefined,
    ],
    [
      FinishReason.FINISH_REASON_UNSPECIFIED,
      'Throttling: TPM(1/1)',
      'FINISH_REASON_UNSPECIFIED',
      undefined,
    ],
    [null, 'missing finish reason', 'missing', undefined],
    [
      FinishReason.STOP,
      'coerced missing finish reason',
      'missing',
      { explicitFinishReason: false, toolCallOutput: false },
    ],
  ] as const)(
    'fails closed when the model response stops abnormally (%s) without committing history',
    async (finishReason, partialText, expectedReason, providerCompletion) => {
      const { ws } = createWorkspaceFixture();
      const { config, history, generateContent, recording } =
        createMockConfig(ws);
      const emitted: string[] = [];
      const capture: RestrictedTurnCapture = {
        promptId: 'p-truncated',
        ceiling: 'read-only-workspace',
      };

      generateContent
        .mockResolvedValueOnce(
          modelResponse(
            [
              {
                functionCall: {
                  id: 'c1',
                  name: 'read_file',
                  args: { path: 'README.md' },
                },
              },
            ],
            undefined,
            FinishReason.STOP,
          ),
        )
        .mockResolvedValueOnce(
          modelResponse(
            [{ text: partialText }],
            undefined,
            finishReason,
            providerCompletion,
          ),
        );

      await expect(
        runReadOnlyWorkspacePrompt(
          config,
          'Diagnose the failing check.',
          'turn-truncated',
          new AbortController().signal,
          async (value) => {
            emitted.push(value);
          },
          capture,
        ),
      ).rejects.toMatchObject({
        code: -32000,
        message: expect.stringContaining(expectedReason),
      });
      expect(capture.generated).toBeUndefined();
      expect(history).toHaveLength(0);
      expect(emitted).toEqual([]);
      expect(recording.recordUserMessage).not.toHaveBeenCalled();
      expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
      expect(generateContent).toHaveBeenCalledTimes(2);
    },
  );

  it('fails closed when the provider reports legacy or secondary tool calls without converted parts', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const capture: RestrictedTurnCapture = {
      promptId: 'p-legacy-tool',
      ceiling: 'read-only-workspace',
    };
    generateContent.mockResolvedValueOnce(
      modelResponse(
        [{ text: 'ignored tool call' }],
        undefined,
        FinishReason.STOP,
        { explicitFinishReason: true, toolCallOutput: true },
      ),
    );

    await expect(
      runReadOnlyWorkspacePrompt(
        config,
        'Investigate',
        'turn-legacy-tool',
        new AbortController().signal,
        async () => {},
        capture,
      ),
    ).rejects.toMatchObject({
      code: -32000,
      message: expect.stringContaining('tool call'),
    });
    expect(capture.generated).toBeUndefined();
    expect(history).toHaveLength(0);
    expect(recording.recordUserMessage).not.toHaveBeenCalled();
    expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
  });

  it('fails closed before executing tools when hidden tool-call output accompanies a valid primary call', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const emitted: string[] = [];
    const capture: RestrictedTurnCapture = {
      promptId: 'p-hidden-tool',
      ceiling: 'read-only-workspace',
    };
    generateContent.mockResolvedValueOnce(
      modelResponse(
        [
          {
            functionCall: {
              id: 'c1',
              name: 'read_file',
              args: { path: 'README.md' },
            },
          },
        ],
        undefined,
        FinishReason.STOP,
        {
          explicitFinishReason: true,
          toolCallOutput: true,
          hiddenToolCallOutput: true,
        },
      ),
    );

    await expect(
      runReadOnlyWorkspacePrompt(
        config,
        'Investigate',
        'turn-hidden-tool',
        new AbortController().signal,
        async (value) => {
          emitted.push(value);
        },
        capture,
      ),
    ).rejects.toMatchObject({
      code: -32000,
      message: expect.stringContaining('tool call'),
    });
    expect(capture.generated).toBeUndefined();
    expect(history).toHaveLength(0);
    expect(emitted).toEqual([]);
    expect(recording.recordUserMessage).not.toHaveBeenCalled();
    expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('fails closed before executing tools when tool-call arguments failed to parse', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const emitted: string[] = [];
    const capture: RestrictedTurnCapture = {
      promptId: 'p-unparsed-args',
      ceiling: 'read-only-workspace',
    };
    generateContent.mockResolvedValueOnce(
      modelResponse(
        [{ functionCall: { id: 'c1', name: 'list_directory', args: {} } }],
        undefined,
        FinishReason.STOP,
        {
          explicitFinishReason: true,
          toolCallOutput: true,
          unparsedToolCallArguments: true,
        },
      ),
    );

    await expect(
      runReadOnlyWorkspacePrompt(
        config,
        'Investigate',
        'turn-unparsed-args',
        new AbortController().signal,
        async (value) => {
          emitted.push(value);
        },
        capture,
      ),
    ).rejects.toMatchObject({
      code: -32000,
      message: expect.stringContaining('tool call'),
    });
    expect(capture.generated).toBeUndefined();
    expect(history).toHaveLength(0);
    expect(emitted).toEqual([]);
    expect(recording.recordUserMessage).not.toHaveBeenCalled();
    expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('rejects secondary native candidates with function calls', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const capture: RestrictedTurnCapture = {
      promptId: 'p-secondary-native',
      ceiling: 'read-only-workspace',
    };
    const responseWithSecondary = {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: 'primary text' }] },
          finishReason: FinishReason.STOP,
        },
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'c2',
                  name: 'read_file',
                  args: { path: 'README.md' },
                },
              },
            ],
          },
          finishReason: FinishReason.STOP,
        },
      ],
    } as unknown as GenerateContentResponse;
    generateContent.mockResolvedValueOnce(responseWithSecondary);

    await expect(
      runReadOnlyWorkspacePrompt(
        config,
        'Investigate',
        'turn-secondary-native',
        new AbortController().signal,
        async () => {},
        capture,
      ),
    ).rejects.toMatchObject({ code: -32000 });
    expect(capture.generated).toBeUndefined();
    expect(history).toHaveLength(0);
    expect(recording.recordUserMessage).not.toHaveBeenCalled();
    expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it.each(['write_file', 'edit', 'run_shell_command', 'web_fetch'])(
    'fails closed immediately when model requests forbidden tool %s without committing history',
    async (forbiddenTool) => {
      const { ws } = createWorkspaceFixture();
      const { config, history, generateContent, recording } =
        createMockConfig(ws);
      const capture: RestrictedTurnCapture = {
        promptId: 'daemon-prompt-2',
        ceiling: 'read-only-workspace',
      };

      // Even when batched with a valid read_file call, the entire batch fails closed.
      generateContent.mockResolvedValueOnce(
        modelResponse([
          {
            functionCall: {
              id: 'c1',
              name: 'read_file',
              args: { path: 'README.md' },
            },
          },
          {
            functionCall: {
              id: 'c2',
              name: forbiddenTool,
              args: { command: 'id' },
            },
          },
        ]),
      );

      await expect(
        runReadOnlyWorkspacePrompt(
          config,
          'Investigate',
          'native-turn-2',
          new AbortController().signal,
          async () => {},
          capture,
        ),
      ).rejects.toMatchObject({ code: -32000 });

      expect(capture.generated).toBeUndefined();
      expect(history).toHaveLength(0);
      expect(recording.recordUserMessage).not.toHaveBeenCalled();
      expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
    },
  );

  it('fails closed when iteration limit, per-step call limit or cumulative byte limit is exceeded', async () => {
    const { ws } = createWorkspaceFixture();

    // 1. Iteration limit exceeded (maxIterations + 1 tool responses)
    {
      const { config, history, generateContent } = createMockConfig(ws);
      const capture: RestrictedTurnCapture = {
        promptId: 'p-iter',
        ceiling: 'read-only-workspace',
      };
      for (let i = 0; i <= RESTRICTED_READONLY_LIMITS.maxIterations; i++) {
        generateContent.mockResolvedValueOnce(
          modelResponse([
            {
              functionCall: {
                id: `iter-${i}`,
                name: 'list_directory',
                args: {},
              },
            },
          ]),
        );
      }
      await expect(
        runReadOnlyWorkspacePrompt(
          config,
          'Loop forever',
          'turn-iter',
          new AbortController().signal,
          async () => {},
          capture,
        ),
      ).rejects.toThrow(/iteration limit/i);
      expect(capture.generated).toBeUndefined();
      expect(history).toHaveLength(0);
    }

    // 2. Tool calls per response exceeded (> maxToolCallsPerStep)
    {
      const { config, history, generateContent } = createMockConfig(ws);
      const capture: RestrictedTurnCapture = {
        promptId: 'p-calls',
        ceiling: 'read-only-workspace',
      };
      const tooManyCalls = Array.from(
        { length: RESTRICTED_READONLY_LIMITS.maxToolCallsPerStep + 1 },
        (_, i) => ({
          functionCall: {
            id: `call-${i}`,
            name: 'read_file',
            args: { path: 'README.md' },
          },
        }),
      );
      generateContent.mockResolvedValueOnce(modelResponse(tooManyCalls));
      await expect(
        runReadOnlyWorkspacePrompt(
          config,
          'Too many parallel calls',
          'turn-calls',
          new AbortController().signal,
          async () => {},
          capture,
        ),
      ).rejects.toThrow(/call count/i);
      expect(capture.generated).toBeUndefined();
      expect(history).toHaveLength(0);
    }

    // 3. Cumulative tool result bytes exceeded (> 256 KiB across valid <= 64 KiB files)
    {
      const chunkBytes = 60 * 1024;
      for (let i = 0; i < 5; i++) {
        writeFileSync(join(ws, `chunk-${i}.txt`), 'x'.repeat(chunkBytes));
      }
      const { config, history, generateContent } = createMockConfig(ws);
      const capture: RestrictedTurnCapture = {
        promptId: 'p-bytes',
        ceiling: 'read-only-workspace',
      };
      generateContent.mockResolvedValueOnce(
        modelResponse(
          Array.from({ length: 5 }, (_, i) => ({
            functionCall: {
              id: `chunk-${i}`,
              name: 'read_file',
              args: { path: `chunk-${i}.txt` },
            },
          })),
        ),
      );
      await expect(
        runReadOnlyWorkspacePrompt(
          config,
          'Read too much',
          'turn-bytes',
          new AbortController().signal,
          async () => {},
          capture,
        ),
      ).rejects.toThrow(/cumulative tool result byte limit/i);
      expect(capture.generated).toBeUndefined();
      expect(history).toHaveLength(0);
    }
  });

  it('cancels cleanly mid-loop without polluting history or recording', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const controller = new AbortController();
    const capture: RestrictedTurnCapture = {
      promptId: 'p-cancel',
      ceiling: 'read-only-workspace',
    };

    generateContent
      .mockResolvedValueOnce(
        modelResponse([
          {
            functionCall: {
              id: 'c1',
              name: 'read_file',
              args: { path: 'README.md' },
            },
          },
        ]),
      )
      .mockImplementationOnce(async () => {
        controller.abort();
        return modelResponse([{ text: 'late answer' }]);
      });

    const res = await runReadOnlyWorkspacePrompt(
      config,
      'Investigate then cancel',
      'turn-cancel',
      controller.signal,
      async () => {},
      capture,
    );

    expect(res).toEqual({ stopReason: 'cancelled' });
    expect(capture.generated).toBeUndefined();
    expect(history).toHaveLength(0);
    expect(recording.recordUserMessage).not.toHaveBeenCalled();
    expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
  });
});
