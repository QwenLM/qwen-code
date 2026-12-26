/**
 * @license
 * Copyright 2026 Dmitry Mottl
 * SPDX-License-Identifier: Apache-2.0
 */

// Fidelity tests for harness system-instruction transcript recording.
//
// The recorded record must match the prompt the model actually sees:
// submit.ts captures the turn's own `resolveSystemPrompt` output (the exact
// function request preparation invokes) instead of reconstructing it, emits it
// before the first user message, and consumes the one-shot claim only when the
// record is emitted.

import { describe, it, expect, vi } from 'vitest';
import '../test-utils/mock-undici-fetch-with-global.js';
import type { RawMessageStreamEvent } from '@anthropic-ai/sdk/resources/messages/messages';
import {
  testRequestConfig,
  testProviderModel,
} from '../test-utils/model-resolution.js';
import { withSessionSelection } from '../test-utils/request-model.js';
import { createModelStreamResponse } from '../provider/modelStreamResponseFactory.js';
import { buildMessagesStreamEvents } from '../provider/transport/impl/messages-factory/response/messagesStreamRespFactory.js';
import {
  systemPromptFromText,
  systemPromptToText,
} from '../prompts/system-prompt.js';
import { mergeModelConfig } from '../provider/model/modelConfig.js';
import type { Config } from '../config/config.js';
import type { ModelSelectContext } from '../provider/model/modelSelectContext.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { QueryEvent, Terminal } from './query-event.js';
import { query } from './agent-loop.js';

/** A single successful text turn, replayed for every inference call. */
const TEXT_TURN_FRAMES: unknown[] = [
  {
    type: 'message_start',
    message: {
      id: 'msg_test',
      model: 'test-model',
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  },
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'Done' },
  },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 5 },
  },
  { type: 'message_stop' },
];

interface TestHarness {
  readonly manager: {
    readonly inference: ReturnType<typeof vi.fn>;
  };
  readonly config: Config;
}

function setup(): TestHarness {
  const getModel = vi.fn(async (key: string) => testProviderModel(key));
  const manager = {
    getModel,
    listModels: async () => [testProviderModel('test-model')],
    setMainModel: vi.fn(),
    select: vi.fn(
      async (
        input: ModelSelectContext & {
          readonly workdirs?: readonly string[];
        },
      ): Promise<ModelSelection> => ({
        model: testProviderModel('test-model'),
        config: mergeModelConfig(
          input.parentSelection?.config ?? {
            reasoning: { effort: 'high' },
            context: { contextWindow: 256000 },
          },
          input.overrideSelection?.config,
        ),
      }),
    ),
    inference: vi.fn(async () => {
      async function* source() {
        for (const frame of TEXT_TURN_FRAMES) {
          yield frame as RawMessageStreamEvent;
        }
      }
      return createModelStreamResponse(buildMessagesStreamEvents(source()));
    }),
  };
  const config = {
    ...testRequestConfig(),
    hasModelProviderManager: () => true,
    getModelProviderManager: () => manager,
    getModel: () => 'test-model',
    getSessionId: () => 'test-session',
    getToolExecutor: () => undefined,
    getProjectRoot: () => '/workspace',
    getWorkspaceContext: () => ({ getDirectories: () => [] }),
    getEffectiveContextWindow: () => 128000,
  } as unknown as Config;
  const sessionManager = withSessionSelection(manager, config);
  config.getModelProviderManager = () =>
    sessionManager as unknown as ReturnType<Config['getModelProviderManager']>;
  return { manager, config };
}

/** Turn on opt-in recording with real one-shot claim state on the config. */
function enableRecording(config: Config): { claimed: () => boolean } {
  let recorded = false;
  Object.assign(config, {
    isSystemInstructionRecordingEnabled: () => true,
    isSystemInstructionRecorded: () => recorded,
    claimSystemInstructionRecord: () => {
      if (recorded) return false;
      recorded = true;
      return true;
    },
  });
  return { claimed: () => recorded };
}

async function drainQuery(
  gen: AsyncGenerator<QueryEvent, Terminal>,
): Promise<{ events: QueryEvent[]; terminal: Terminal }> {
  const events: QueryEvent[] = [];
  let result = await gen.next();
  while (!result.done) {
    events.push(result.value);
    result = await gen.next();
  }
  return { events, terminal: result.value };
}

function findInstruction(events: QueryEvent[]): QueryEvent | undefined {
  return events.find(
    (event) => event.type === 'system' && event.subtype === 'instruction',
  );
}

/** The system text the inference request actually carried to the model. */
function sentSystemText(inferenceRequest: { prompt: { messages: unknown[] } }) {
  const system = inferenceRequest.prompt.messages.find(
    (message) =>
      typeof message === 'object' &&
      message !== null &&
      (message as { role?: string }).role === 'system',
  ) as { content: unknown } | undefined;
  if (system === undefined) return undefined;
  const content = system.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block as { text?: string }).text ?? '')
      .join('\n\n');
  }
  return undefined;
}

describe('system instruction recording (harness)', () => {
  it('records the prompt the model actually sees, before the first user message', async () => {
    const { manager, config } = setup();
    enableRecording(config);
    const resolver = vi.fn(async (model: string) => ({
      blocks: systemPromptFromText(`prompt:${model}`),
      source: 'default' as const,
      bundle: 'full' as const,
    }));

    const { events, terminal } = await drainQuery(
      query({
        prompt: 'Hello',
        promptId: 'sys-instr-fidelity',
        sessionId: 'test-session',
        config,
        resolveSystemPrompt: resolver,
      }),
    );
    expect(terminal.reason).toBe('end_turn');

    const instruction = findInstruction(events);
    expect(instruction).toBeDefined();

    // The record precedes the first user message in the transcript.
    const instructionIndex = events.indexOf(instruction!);
    const firstUserIndex = events.findIndex((event) => event.type === 'user');
    expect(firstUserIndex).toBeGreaterThanOrEqual(0);
    expect(instructionIndex).toBeLessThan(firstUserIndex);

    // The recorded text is the resolver's output — the prompt the request
    // preparation sends — not a reconstruction.
    const expected = systemPromptToText([
      { type: 'text', text: 'prompt:test-model' },
    ]);
    expect((instruction as { content: string }).content).toBe(expected);

    // And it matches what the inference request actually carried.
    const inferenceRequest = manager.inference.mock.calls[0]![0] as {
      prompt: { messages: unknown[] };
    };
    expect(sentSystemText(inferenceRequest)).toBe(expected);
  });

  it('does not consume the claim when the captured prompt is empty', async () => {
    const { config } = setup();
    const claimState = enableRecording(config);
    const resolver = vi.fn(async () => ({
      blocks: systemPromptFromText(''),
      source: 'default' as const,
      bundle: 'full' as const,
    }));

    const { events } = await drainQuery(
      query({
        prompt: 'Hello',
        promptId: 'sys-instr-empty',
        sessionId: 'test-session',
        config,
        resolveSystemPrompt: resolver,
      }),
    );

    expect(findInstruction(events)).toBeUndefined();
    // The claim survives an empty capture, so a later turn can still record.
    expect(claimState.claimed()).toBe(false);
  });

  it('does not record for subagent queries', async () => {
    const { config } = setup();
    const claimState = enableRecording(config);

    const { events, terminal } = await drainQuery(
      query({
        prompt: 'Hello',
        promptId: 'sys-instr-subagent',
        sessionId: 'test-session',
        config,
        isSubagent: true,
        systemPrompt: systemPromptFromText('subagent prompt'),
      }),
    );
    // The turn runs and delivers its user message; only the session-level
    // system-instruction record is suppressed for subagents.
    expect(terminal.reason).toBe('end_turn');
    expect(events.some((event) => event.type === 'user')).toBe(true);

    expect(findInstruction(events)).toBeUndefined();
    expect(claimState.claimed()).toBe(false);
  });
});
