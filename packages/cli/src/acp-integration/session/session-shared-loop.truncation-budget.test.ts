/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  agentTelemetry,
  createEmptyStream,
  mockConfig,
  mockLlmClient,
  mockToolRegistry,
  runAcpToolBatchSpy,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FunctionCall } from '@google/genai';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';
import { runAgentLoop } from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

describe.each([false, true])('shared loop round (kernel=%s)', (kernel) => {
  type RoundEvent = core.ServerLlmStreamEvent;

  setupSessionTests();

  beforeEach(() => {
    vi.mocked(runAgentLoop).mockClear();
  });

  afterEach(() => {
    // Each round ran in its own `runAgentLoop` call, on the kernel when on.
    for (const [options] of vi.mocked(runAgentLoop).mock.calls) {
      expect(options).toMatchObject({ maxRounds: 1, useEventBus: kernel });
    }
  });

  /** Streams each round's events from LlmClient, then empty rounds. */
  function useSharedRounds(...rounds: RoundEvent[][]) {
    mockConfig.isUnifiedAgentLoopEnabled = vi.fn().mockReturnValue(true);
    mockConfig.isEventBusAgentLoopEnabled = vi.fn().mockReturnValue(kernel);
    agentTelemetry.getActiveInteractionSpan.mockReturnValue(
      agentTelemetry.span,
    );
    Object.assign(mockLlmClient, {
      admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
    });
    const send = vi.fn();
    for (const events of rounds) {
      send.mockImplementationOnce(() =>
        (async function* () {
          for (const event of events) yield event;
        })(),
      );
    }
    send.mockImplementation(() => createEmptyStream());
    Object.assign(mockLlmClient, { sendMessageStream: send });
    return send;
  }

  const finished = (
    reason = FinishReason.STOP,
    usageMetadata?: object,
  ): RoundEvent => ({
    type: core.LlmEventType.Finished,
    value: { reason, usageMetadata },
  });
  const toolCall = (functionCall: FunctionCall): RoundEvent => ({
    type: core.LlmEventType.ToolCallRequest,
    value: {
      callId: functionCall.id!,
      name: functionCall.name!,
      args: functionCall.args ?? {},
      isClientInitiated: false,
      prompt_id: 'test-session-id########1',
    },
    functionCall,
  });

  function useTool(kind: core.Kind, name: string) {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'done',
      returnDisplay: 'done',
    });
    mockToolRegistry.getTool.mockReturnValue({
      name,
      kind,
      build: vi.fn((params: Record<string, unknown> = {}) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue(name),
        toolLocations: vi.fn().mockReturnValue([]),
        execute,
      })),
    });
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    return execute;
  }

  const prompt = () =>
    session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'hello' }],
    });

  it('names the output budget of a cut-off call on the shared tool batch (#17306)', async () => {
    const execute = useTool(core.Kind.Edit, 'write_file');
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    runAcpToolBatchSpy.mockImplementationOnce(
      (
        await vi.importActual<typeof import('./acp-tool-batch.js')>(
          './acp-tool-batch.js',
        )
      ).runAcpToolBatch as never,
    );
    (
      session as unknown as { liveScreenContextTool: object }
    ).liveScreenContextTool = {};
    const cutCall = toolCall({
      id: 'call-cut',
      name: 'write_file',
      args: { file_path: '/tmp/notes.txt', content: 'p' },
    });
    // The client records the truncation and its budget on the cut
    // response's pending calls; the mocked model stream omits that step,
    // so mark the request here as the client would.
    Object.assign((cutCall as { value: core.ToolCallRequestInfo }).value, {
      wasOutputTruncated: true,
      outputBudgetAtTruncation: { usedTokens: 4096, limitTokens: 8192 },
    });
    const send = useSharedRounds([cutCall, finished(FinishReason.MAX_TOKENS)]);

    await prompt();

    // The shared batch schedules the client's own requests, so the
    // scheduler's guard has the budget without further wiring.
    expect(execute).not.toHaveBeenCalled();
    expect(JSON.stringify(send.mock.calls[1][0])).toContain(
      'used 4096 of the 8192-token output limit',
    );
  });
});
