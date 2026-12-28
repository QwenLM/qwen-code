/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { Content, Part } from '@google/genai';
import { AgentCore } from './agent-core.js';
import { StalledToolError } from '../../core/stalled-tool-guard.js';
import { AgentInteractive } from './agent-interactive.js';
import { AgentStatus, AgentTerminateMode } from './agent-types.js';
import { ToolNames } from '../../tools/tool-names.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { ApprovalMode } from '../../config/config.js';
import { ToolRegistry } from '../../tools/tool-registry.js';
import { MockTool } from '../../test-utils/mock-tool.js';
import { Kind } from '../../tools/tools.js';
import type { LlmChat } from '../../core/llm-chat.js';
import { streamOf } from '../../test-utils/model-fixtures.js';
import { LoopType } from '../../telemetry/types.js';
import { ContextState } from './agent-headless.js';
import { AgentEventEmitter } from './agent-events.js';
import { runWithTeammateIdentity } from '../team/identity.js';
import type { TeammateIdentity } from '../team/types.js';

const TEAMMATE_IDENTITY: TeammateIdentity = {
  agentId: 'explore-ro@test-team',
  agentName: 'explore-ro',
  teamName: 'test-team',
  isTeamLead: false,
};

function functionCallStream(
  name: string,
  args: Record<string, unknown>,
  id: string,
) {
  return streamOf({
    type: 'chunk',
    value: {
      candidates: [
        {
          content: {
            parts: [{ functionCall: { name, args, id } }],
          },
          finishReason: 'STOP',
        },
      ],
      functionCalls: [{ name, args, id }],
    },
  });
}

function textStream(text: string) {
  return streamOf({
    type: 'chunk',
    value: {
      candidates: [
        {
          content: { parts: [{ text }] },
          finishReason: 'STOP',
        },
      ],
    },
  });
}

function setupRuntime(options: {
  taskListResponses: string[];
  extraTools?: MockTool[];
}) {
  const config = makeFakeConfig({ approvalMode: ApprovalMode.YOLO });
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);

  let taskListIdx = 0;
  const taskListExecute = vi.fn(async () => {
    const text =
      options.taskListResponses[
        Math.min(taskListIdx++, options.taskListResponses.length - 1)
      ] ?? 'No tasks found.';
    return {
      llmContent: text,
      returnDisplay: text.startsWith('No tasks found.')
        ? 'No tasks found.'
        : text,
    };
  });
  const taskListTool = new MockTool({
    name: ToolNames.TASK_LIST,
    kind: Kind.Read,
    execute: taskListExecute,
  });
  registry.registerTool(taskListTool);

  const toolNames: string[] = [ToolNames.TASK_LIST];
  for (const extra of options.extraTools ?? []) {
    registry.registerTool(extra);
    toolNames.push(extra.name);
  }

  const core = new AgentCore(
    'explore-ro',
    config,
    { systemPrompt: 'test' },
    { model: 'test-model' },
    {},
    { tools: toolNames },
    new AgentEventEmitter(),
  );

  return { config, core, toolNames, taskListExecute };
}

it('reports exhausted stalled tools as a loop stop in a background agent', async () => {
  const { core } = setupRuntime({ taskListResponses: [] });
  const chat = {
    sendMessageStream: vi
      .fn()
      .mockRejectedValue(new StalledToolError('No progress')),
    getHistoryToolCallFingerprints: () => [],
  } as unknown as LlmChat;
  const result = await core.runReasoningLoop(
    chat,
    [{ role: 'user', parts: [{ text: 'Find the rule.' }] }],
    [],
    new AbortController(),
    { maxTurns: 2 },
  );
  expect(result).toMatchObject({
    terminateMode: AgentTerminateMode.LOOP_DETECTED,
    loopType: LoopType.STALLED_TOOL_CALLS,
    turnsUsed: 1,
  });
});

describe('AgentCore consecutive empty task_list loop protection (#20991)', () => {
  it('nudges on round 2 and stops with EMPTY_TASK_LIST_LOOP on round 3', async () => {
    const { core, taskListExecute } = setupRuntime({
      taskListResponses: [
        'No tasks found.\n\nNOTE: Do NOT poll task_list repeatedly.',
      ],
    });
    const toolsList = await runWithTeammateIdentity(TEAMMATE_IDENTITY, () =>
      core.prepareTools(),
    );
    const sentMessages: Part[][] = [];
    const addedHistory: Content[] = [];
    let callNum = 0;

    const chat = {
      sendMessageStream: async (
        _model: string,
        params: { message: Part[] },
      ) => {
        sentMessages.push(params.message);
        callNum += 1;
        return functionCallStream(ToolNames.TASK_LIST, {}, `call-${callNum}`);
      },
      getHistoryToolCallFingerprints: () => [],
      addHistory: (content: Content) => {
        addedHistory.push(content);
      },
    } as unknown as LlmChat;

    const result = await runWithTeammateIdentity(TEAMMATE_IDENTITY, () =>
      core.runReasoningLoop(
        chat,
        [{ role: 'user', parts: [{ text: 'Investigate the crash log.' }] }],
        toolsList,
        new AbortController(),
        { maxTurns: 10 },
      ),
    );

    expect(taskListExecute).toHaveBeenCalledTimes(3);
    expect(result.terminateMode).toBe(AgentTerminateMode.LOOP_DETECTED);
    expect(result.loopType).toBe(LoopType.EMPTY_TASK_LIST_LOOP);
    expect(result.turnsUsed).toBe(3);

    // Round 2 -> round 3 message carries the convergence nudge alongside tool output.
    const round3Texts = sentMessages[2]
      ?.map((p) => p.text)
      .filter((t): t is string => typeof t === 'string')
      .join('\n');
    expect(round3Texts).toContain('Stop calling task_list immediately');

    // Breaking on round 3 still records the round-3 tool response to keep history balanced.
    expect(addedHistory).toHaveLength(1);
    expect(addedHistory[0]?.role).toBe('user');
  });

  it('converges cleanly when the model emits final text after the round-2 nudge', async () => {
    const { core, taskListExecute } = setupRuntime({
      taskListResponses: ['No tasks found.'],
    });
    const toolsList = await runWithTeammateIdentity(TEAMMATE_IDENTITY, () =>
      core.prepareTools(),
    );
    let callNum = 0;

    const chat = {
      sendMessageStream: async () => {
        callNum += 1;
        if (callNum <= 2) {
          return functionCallStream(ToolNames.TASK_LIST, {}, `call-${callNum}`);
        }
        return textStream('Investigation summary.');
      },
      getHistoryToolCallFingerprints: () => [],
      addHistory: vi.fn(),
    } as unknown as LlmChat;

    const result = await runWithTeammateIdentity(TEAMMATE_IDENTITY, () =>
      core.runReasoningLoop(
        chat,
        [{ role: 'user', parts: [{ text: 'Investigate.' }] }],
        toolsList,
        new AbortController(),
        { maxTurns: 10 },
      ),
    );

    expect(taskListExecute).toHaveBeenCalledTimes(2);
    expect(result.terminateMode).toBeNull();
    expect(result.text).toBe('Investigation summary.');
    expect(result.turnsUsed).toBe(3);
  });

  it('resets the counter when task_list returns tasks, another tool runs, or filters change (#9450)', async () => {
    const readTool = new MockTool({
      name: ToolNames.READ_FILE,
      kind: Kind.Read,
      execute: async () => ({
        llmContent: 'file contents',
        returnDisplay: 'file contents',
      }),
    });
    const { core, taskListExecute } = setupRuntime({
      taskListResponses: [
        'No tasks found.', // round 1: {} (count 1)
        'No tasks found.', // round 2: {} (count 2)
        '#1 [pending] — Review log', // round 3: {} non-empty (resets to 0)
        'No tasks found.', // round 4: { status: 'pending' } (count 1)
        'No tasks found.', // round 5: { status: 'in_progress' } (different args -> count 1)
        'No tasks found.', // round 6: { status: 'in_progress' } (count 2)
        // round 7: read_file (resets to 0)
        'No tasks found.', // round 8: { status: 'in_progress' } (count 1)
      ],
      extraTools: [readTool],
    });
    const toolsList = await runWithTeammateIdentity(TEAMMATE_IDENTITY, () =>
      core.prepareTools(),
    );
    let round = 0;

    const chat = {
      sendMessageStream: async () => {
        round += 1;
        switch (round) {
          case 1:
          case 2:
          case 3:
            return functionCallStream(ToolNames.TASK_LIST, {}, `c-${round}`);
          case 4:
            return functionCallStream(
              ToolNames.TASK_LIST,
              { status: 'pending' },
              `c-${round}`,
            );
          case 5:
          case 6:
            return functionCallStream(
              ToolNames.TASK_LIST,
              { status: 'in_progress' },
              `c-${round}`,
            );
          case 7:
            return functionCallStream(
              ToolNames.READ_FILE,
              { file_path: '/tmp/a' },
              `c-${round}`,
            );
          case 8:
            return functionCallStream(
              ToolNames.TASK_LIST,
              { status: 'in_progress' },
              `c-${round}`,
            );
          default:
            return textStream('Done without false loop stop.');
        }
      },
      getHistoryToolCallFingerprints: () => [],
      addHistory: vi.fn(),
    } as unknown as LlmChat;

    const result = await runWithTeammateIdentity(TEAMMATE_IDENTITY, () =>
      core.runReasoningLoop(
        chat,
        [{ role: 'user', parts: [{ text: 'Check tasks.' }] }],
        toolsList,
        new AbortController(),
        { maxTurns: 15 },
      ),
    );

    expect(taskListExecute).toHaveBeenCalledTimes(7);
    expect(result.terminateMode).toBeNull();
    expect(result.text).toBe('Done without false loop stop.');
    expect(result.turnsUsed).toBe(9);
  });
});

describe('AgentInteractive mid-round external message injection (#20991)', () => {
  it('delivers an injected shutdown message at the next tool-round boundary', async () => {
    const readTool = new MockTool({
      name: ToolNames.READ_FILE,
      kind: Kind.Read,
      execute: async () => ({
        llmContent: 'line 1',
        returnDisplay: 'line 1',
      }),
    });
    const { core } = setupRuntime({
      taskListResponses: ['No tasks found.'],
      extraTools: [readTool],
    });

    const sentMessages: Part[][] = [];
    let callNum = 0;
    const agent = new AgentInteractive(
      {
        agentId: 'explore@team',
        agentName: 'explore',
        initialTask: 'Review logs',
      },
      core,
    );

    const chat = {
      sendMessageStream: async (
        _model: string,
        params: { message: Part[] },
      ) => {
        sentMessages.push(params.message);
        callNum += 1;
        if (callNum === 1) {
          // Inject shutdown mid-round while the first tool round is active.
          const accepted = agent.injectExternalMessage({
            kind: 'notification',
            text: 'The team leader has requested that you shut down.',
          });
          expect(accepted).toBe(true);
          return functionCallStream(
            ToolNames.READ_FILE,
            { file_path: '/tmp/log' },
            'r-1',
          );
        }
        return textStream('shutdown_approved');
      },
      getHistoryToolCallFingerprints: () => [],
      addHistory: vi.fn(),
    } as unknown as LlmChat;

    vi.spyOn(core, 'createChat').mockResolvedValue(chat);

    await agent.start(new ContextState());
    await agent.waitForCompletion();

    expect(agent.getStatus()).toBe(AgentStatus.IDLE);
    expect(callNum).toBe(2);
    const round2Texts = sentMessages[1]
      ?.map((p) => p.text)
      .filter((t): t is string => typeof t === 'string')
      .join('\n');
    expect(round2Texts).toContain(
      'The team leader has requested that you shut down.',
    );
    // Rejects mid-round injection once IDLE.
    expect(
      agent.injectExternalMessage({ kind: 'notification', text: 'late' }),
    ).toBe(false);
  });

  it('promotes late mid-round injections to the follow-up queue if the round finishes first', async () => {
    const { core } = setupRuntime({ taskListResponses: ['No tasks found.'] });

    const sentMessages: Part[][] = [];
    let callNum = 0;
    const agent = new AgentInteractive(
      {
        agentId: 'explore@team',
        agentName: 'explore',
        initialTask: 'Start',
      },
      core,
    );

    const chat = {
      sendMessageStream: async (
        _model: string,
        params: { message: Part[] },
      ) => {
        sentMessages.push(params.message);
        callNum += 1;
        if (callNum === 1) {
          // Model returns text (no tool call); inject right before returning
          // so the message arrives before the round settles.
          return {
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'chunk' as const,
                value: {
                  candidates: [
                    {
                      content: { parts: [{ text: 'First answer.' }] },
                      finishReason: 'STOP',
                    },
                  ],
                },
              };
            },
          };
        }
        return textStream('Handled injected shutdown.');
      },
      getHistoryToolCallFingerprints: () => [],
      addHistory: vi.fn(),
    } as unknown as LlmChat;

    vi.spyOn(core, 'createChat').mockResolvedValue(chat);
    // Simulate injection landing after runReasoningLoop's final drain check by
    // wrapping runReasoningLoop to push right before returning on round 1.
    const origRun = core.runReasoningLoop.bind(core);
    vi.spyOn(core, 'runReasoningLoop').mockImplementation(async (...args) => {
      const res = await origRun(...args);
      if (callNum === 1) {
        expect(
          agent.injectExternalMessage({
            kind: 'notification',
            text: 'Late shutdown request',
          }),
        ).toBe(true);
      }
      return res;
    });

    await agent.start(new ContextState());
    await agent.waitForCompletion();

    expect(callNum).toBe(2);
    expect(sentMessages[1]?.map((p) => p.text).join('')).toContain(
      'Late shutdown request',
    );
  });
});
