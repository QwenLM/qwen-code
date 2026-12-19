/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { FunctionDeclaration, Part } from '@google/genai';
import { AgentCore } from './agent-core.js';
import { AgentEventType } from './agent-events.js';
import { CoreToolScheduler } from '../../core/coreToolScheduler.js';
import { runAgentLoop } from '../../core/agent-loop.js';
import { streamOf } from '../../test-utils/model-fixtures.js';
import { Kind } from '../../tools/tools.js';
import type { ToolCallRequestInfo } from '../../core/turn.js';
import type { LlmChat } from '../../core/llm-chat.js';
import type { Config } from '../../config/config.js';

vi.mock('../../core/agent-loop.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../core/agent-loop.js')>();
  return { ...actual, runAgentLoop: vi.fn(actual.runAgentLoop) };
});

/**
 * The returned check asserts that the agent's rounds ran on the kernel when
 * `kernel` is set, and on the shared loop's procedural path otherwise.
 */
function trackToolSteps(kernel: boolean): () => void {
  vi.mocked(runAgentLoop).mockClear();
  return () => {
    for (const [options] of vi.mocked(runAgentLoop).mock.calls) {
      expect(options.useEventBus).toBe(kernel);
    }
  };
}

/** The loops a test runs on: the shared loop and the event-bus kernel. */
type Loop = { name: string; kernel: boolean };
const LOOPS: Loop[] = [
  { name: 'shared', kernel: false },
  { name: 'kernel', kernel: true },
];

describe('AgentCore truncation output budget', () => {
  // A response the output limit cut off: total − prompt = 12288 − 8192 = 4096
  // tokens spent of the 8192 the send layer used.
  const CUT_OFF_USAGE = {
    totalTokenCount: 12288,
    promptTokenCount: 8192,
    candidatesTokenCount: 4096,
  };
  const BUDGET = { usedTokens: 4096, limitTokens: 8192 };
  const CUT_OFF_CALL = {
    id: 'call-cut',
    name: 'write_file',
    args: { file_path: 'a.txt', content: 'half-written' },
  };
  const TOOLS_LIST = [{ name: 'write_file' } as FunctionDeclaration];

  function buildAgent(
    kernel: boolean,
    overrides: Record<string, unknown> = {},
  ): AgentCore {
    return new AgentCore(
      'truncation-budget-agent',
      {
        isEventBusAgentLoopEnabled: () => kernel,
        getMaxToolCallsPerTurn: () => Number.POSITIVE_INFINITY,
        getToolRegistry: vi.fn().mockReturnValue({ getTool: vi.fn() }),
        getDebugLogger: vi
          .fn()
          .mockReturnValue({ debug: vi.fn(), error: vi.fn() }),
        getToolOutputBatchBudget: vi
          .fn()
          .mockReturnValue(Number.POSITIVE_INFINITY),
        getToolResultBytesWritten: vi.fn().mockReturnValue(0),
        getSessionId: vi.fn().mockReturnValue('truncation-budget-session'),
        ...overrides,
      } as unknown as Config,
      { systemPrompt: '' },
      { model: 'test-model' },
      { max_turns: 1 },
    );
  }

  const CUT_OFF_CHUNK = {
    functionCalls: [CUT_OFF_CALL],
    candidates: [
      {
        content: { parts: [{ functionCall: CUT_OFF_CALL }] },
        finishReason: 'MAX_TOKENS',
      },
    ],
    usageMetadata: CUT_OFF_USAGE,
  };

  /**
   * Starts a run whose first response streams `firstSend` (a cut-off
   * `write_file` call by default) and whose later responses just finish.
   * Returns the run, its controller, and the tool results finalized so far.
   * A mocked scheduler never completes its batch, so a test aborts the
   * controller to end the run once it has what it came for.
   */
  function startRound(core: AgentCore, firstSend: unknown[] = [CUT_OFF_CHUNK]) {
    let sent = 0;
    const chat = {
      sendMessageStream: async () =>
        sent++ === 0
          ? (async function* () {
              // A bare payload is a model chunk; anything else is a stream
              // event of its own, such as a retry.
              for (const event of firstSend) {
                yield event && typeof event === 'object' && 'type' in event
                  ? event
                  : { type: 'chunk', value: event };
              }
            })()
          : streamOf({
              type: 'chunk',
              value: {
                candidates: [
                  {
                    content: { parts: [{ text: 'Done.' }] },
                    finishReason: 'STOP',
                  },
                ],
              },
            }),
      getHistoryToolCallFingerprints: () => [],
      getLastRequestMaxOutputTokens: () => BUDGET.limitTokens,
    } as unknown as LlmChat;
    const responses: Part[] = [];
    core
      .getEventEmitter()
      .on(AgentEventType.TOOL_RESPONSES_FINALIZED, ({ responses: batch }) => {
        responses.push(
          ...(batch.flatMap(({ responseParts }) => responseParts) as Part[]),
        );
      });
    const controller = new AbortController();
    const run = core.runReasoningLoop(
      chat,
      [{ role: 'user', parts: [{ text: 'Go.' }] }],
      TOOLS_LIST,
      controller,
    );
    return { run, controller, responses };
  }

  /** The single request a mocked scheduler was given. */
  async function scheduledRequest(
    core: AgentCore,
    firstSend: unknown[] = [CUT_OFF_CHUNK],
  ): Promise<ToolCallRequestInfo> {
    const scheduleSpy = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockResolvedValue(undefined);
    const { run, controller } = startRound(core, firstSend);
    try {
      await vi.waitFor(() => expect(scheduleSpy).toHaveBeenCalledOnce());
      // `schedule` takes one request or a batch; the agent always sends a
      // batch.
      const scheduled = scheduleSpy.mock.calls[0]?.[0];
      if (!Array.isArray(scheduled)) throw new Error('expected a batch');
      return scheduled[0];
    } finally {
      controller.abort();
      await run;
      scheduleSpy.mockRestore();
    }
  }

  it.each(LOOPS)(
    'carries the cut response budget to the scheduled request ($name loop)',
    async ({ kernel }) => {
      const checkToolSteps = trackToolSteps(kernel);
      const request = await scheduledRequest(buildAgent(kernel));

      // The subagent builds its own requests in place of the Turn's, so the
      // budget has to reach them as the truncation mark does (#17306).
      expect(request).toMatchObject({
        callId: 'call-cut',
        name: 'write_file',
        wasOutputTruncated: true,
        outputBudgetAtTruncation: BUDGET,
      });
      checkToolSteps();
    },
  );

  // A retried attempt is a new response: the cut attempt's budget must not
  // be stamped on its calls, as its truncation mark is not.
  it.each(LOOPS)(
    'does not carry a cut attempt budget over a retry ($name loop)',
    async ({ kernel }) => {
      const checkToolSteps = trackToolSteps(kernel);
      const request = await scheduledRequest(buildAgent(kernel), [
        CUT_OFF_CHUNK,
        {
          type: 'retry',
          retryInfo: {
            message: 'retrying',
            attempt: 1,
            maxRetries: 3,
            delayMs: 0,
            skipDelay: true,
          },
        },
        {
          functionCalls: [CUT_OFF_CALL],
          candidates: [
            { content: { parts: [{ functionCall: CUT_OFF_CALL }] } },
          ],
        },
      ]);

      expect(request).toMatchObject({
        callId: 'call-cut',
        wasOutputTruncated: false,
      });
      expect(request).not.toHaveProperty('outputBudgetAtTruncation');
      checkToolSteps();
    },
  );

  it.each(LOOPS)(
    'leaves the budget off when the cut reports only zeroed counts ($name loop)',
    async ({ kernel }) => {
      const checkToolSteps = trackToolSteps(kernel);
      const request = await scheduledRequest(buildAgent(kernel), [
        {
          functionCalls: [CUT_OFF_CALL],
          candidates: [
            {
              content: { parts: [{ functionCall: CUT_OFF_CALL }] },
              finishReason: 'MAX_TOKENS',
            },
          ],
          // OpenAI converters stamp every count with `|| 0`.
          usageMetadata: {
            totalTokenCount: 0,
            promptTokenCount: 0,
            candidatesTokenCount: 0,
          },
        },
      ]);

      expect(request).toMatchObject({
        callId: 'call-cut',
        wasOutputTruncated: true,
      });
      expect(request).not.toHaveProperty('outputBudgetAtTruncation');
      checkToolSteps();
    },
  );

  it.each(LOOPS)(
    'leaves the truncation mark and the budget off an uncut response ($name loop)',
    async ({ kernel }) => {
      const checkToolSteps = trackToolSteps(kernel);
      const request = await scheduledRequest(buildAgent(kernel), [
        {
          functionCalls: [CUT_OFF_CALL],
          candidates: [
            { content: { parts: [{ functionCall: CUT_OFF_CALL }] } },
          ],
          usageMetadata: CUT_OFF_USAGE,
        },
      ]);

      expect(request).toMatchObject({
        callId: 'call-cut',
        wasOutputTruncated: false,
      });
      expect(request).not.toHaveProperty('outputBudgetAtTruncation');
      checkToolSteps();
    },
  );

  it.each(LOOPS)(
    'names the spent and limit tokens when refusing a cut-off edit ($name loop)',
    async ({ kernel }) => {
      const checkToolSteps = trackToolSteps(kernel);
      const core = buildAgent(kernel, {
        getToolRegistry: () => ({
          getTool: vi.fn(),
          ensureTool: async (name: string) =>
            name === 'write_file'
              ? { name, kind: Kind.Edit, build: vi.fn() }
              : undefined,
        }),
      });

      const { run, responses } = startRound(core);
      await run;

      // The scheduler's own data-loss guard refuses before the tool runs,
      // and the refusal now tells the model what the cut spent (#17306).
      expect(JSON.stringify(responses)).toContain(
        'truncated due to max_tokens limit',
      );
      expect(JSON.stringify(responses)).toContain(
        'used 4096 of the 8192-token output limit',
      );
      checkToolSteps();
    },
  );
});
