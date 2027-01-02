import { describe, expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  type DaemonUiEvent,
} from '@qwen-code/sdk/daemon';
import { projectMainTranscriptEventsForTesting } from './DaemonSessionProvider.js';

describe('on-demand subagent transcript projection', () => {
  it('drops child events and bounds the root agent payload', () => {
    const todoId = `todo-${'x'.repeat(160)}`;
    const events: DaemonUiEvent[] = [
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        status: 'completed',
        rawInput: {
          subagent_type: 'explore',
          prompt: 'p'.repeat(400),
          todo_id: todoId,
        },
        rawOutput: {
          type: 'task_execution',
          subagentColor: 'red',
          status: 'completed',
          terminateReason: 'max_turns',
          skills: ['repo-ops'],
          result: 'large result',
          tokenCount: 120,
          toolCalls: [{ callId: 'read-1' }],
          executionSummary: {
            totalToolCalls: 1,
            inputTokens: 100,
            outputTokens: 20,
            cachedTokens: 40,
            totalTokens: 120,
          },
        },
      },
      {
        type: 'assistant.text.delta',
        text: 'child output',
        parentToolCallId: 'agent-1',
      },
      {
        type: 'tool.update',
        toolCallId: 'read-1',
        toolName: 'read_file',
        parentToolCallId: 'agent-1',
        rawOutput: 'file contents',
      },
      {
        type: 'assistant.usage',
        usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 8 },
        parentToolCallId: 'agent-1',
      },
      {
        type: 'assistant.usage',
        usage: { inputTokens: 200, outputTokens: 30 },
      },
    ];

    const result = projectMainTranscriptEventsForTesting(events);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      type: 'tool.update',
      toolCallId: 'agent-1',
      rawInput: { subagent_type: 'explore', todo_id: todoId },
      rawOutput: {
        type: 'task_execution',
        subagentColor: 'red',
        status: 'completed',
        terminateReason: 'max_turns',
        skills: ['repo-ops'],
        executionSummary: {
          totalToolCalls: 1,
        },
      },
    });
    expect(result[1]).toMatchObject({
      type: 'assistant.usage',
      usage: { inputTokens: 200, outputTokens: 30 },
    });
    expect(result[0]).toHaveProperty('rawOutput.tokenCount', 120);
    expect(result[0]).toHaveProperty('rawOutput.executionSummary', {
      totalToolCalls: 1,
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 40,
      totalTokens: 120,
    });
    expect(result[0]).not.toHaveProperty('rawOutput.result');
    expect(result[0]).not.toHaveProperty('rawOutput.toolCalls');
    expect(
      (result[0] as Extract<DaemonUiEvent, { type: 'tool.update' }>).rawInput,
    ).toMatchObject({ prompt: `${'p'.repeat(240)}…` });
  });

  it.each(['running', 'completed', 'failed', 'cancelled'] as const)(
    'preserves settled usage through projection and repeated replay: %s',
    (status) => {
      const events = projectMainTranscriptEventsForTesting([
        {
          type: 'tool.update',
          toolCallId: 'agent-usage',
          toolName: 'agent',
          status: 'completed',
          rawOutput: {
            type: 'task_execution',
            status,
            tokenCount: 20,
            executionSummary: {
              inputTokens: 100,
              outputTokens: 20,
              cachedTokens: 40,
            },
          },
        },
        {
          type: 'assistant.usage',
          parentToolCallId: 'agent-usage',
          usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
        },
      ]);
      expect(events).toHaveLength(1);
      let state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ retainSubagentBlocks: false }),
        events,
      );
      state = reduceDaemonTranscriptEvents(state, events);
      expect(state.blocks).toHaveLength(1);
      if (status === 'running') {
        expect(state.blocks[0]).not.toHaveProperty('rawOutput.tokenCount');
        expect(state.blocks[0]).toHaveProperty('rawOutput.executionSummary', {
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
        });
      } else {
        expect(state.blocks[0]).toHaveProperty('rawOutput.tokenCount', 20);
        expect(state.blocks[0]).toHaveProperty('rawOutput.executionSummary', {
          inputTokens: 100,
          outputTokens: 20,
          cachedTokens: 40,
          totalTokens: 120,
        });
      }
    },
  );

  it('omits root output when none of its fields are projected', () => {
    const [result] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        rawOutput: { result: 'unbounded result' },
      },
    ]);

    expect(result).toMatchObject({
      type: 'tool.update',
      toolCallId: 'agent-1',
      rawOutput: undefined,
    });
  });

  it('preserves fields used to classify foreground agents', () => {
    const [result] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        status: 'in_progress',
        rawInput: {
          description: 'Review the change',
          prompt: 'Review the change.',
          subagent_type: 'general-purpose',
          run_in_background: false,
          working_dir: '.qwen/tmp/review-pr-1',
          name: 'reviewer',
        },
      },
    ]);

    expect(result).toMatchObject({
      rawInput: {
        run_in_background: false,
        working_dir: '.qwen/tmp/review-pr-1',
        name: 'reviewer',
      },
    });
  });

  it('retains executionMode in the projected task_execution output', () => {
    const [result] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        status: 'running',
        rawOutput: {
          type: 'task_execution',
          status: 'running',
          executionMode: 'background',
          subagentName: 'probe',
        },
      },
    ]);

    // Summary-mode clients classify from executionMode starting with the
    // first running update; the projection must not strip the field.
    expect(result).toMatchObject({
      type: 'tool.update',
      toolCallId: 'agent-1',
      rawOutput: {
        type: 'task_execution',
        status: 'running',
        executionMode: 'background',
      },
    });
  });

  it('retains the foreground executionMode literal in the projected output', () => {
    const [result] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        status: 'running',
        rawOutput: {
          type: 'task_execution',
          status: 'running',
          executionMode: 'foreground',
        },
      },
    ]);

    expect(result).toMatchObject({
      type: 'tool.update',
      toolCallId: 'agent-1',
      rawOutput: {
        type: 'task_execution',
        status: 'running',
        executionMode: 'foreground',
      },
    });
  });

  it('drops an unknown executionMode literal from the projected output', () => {
    // The whitelist fails closed: only the two known literals may reach
    // summary-mode clients; anything else falls back to the legacy
    // argument/status heuristic downstream instead of forcing a mode.
    const [result] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        status: 'running',
        rawOutput: {
          type: 'task_execution',
          status: 'running',
          executionMode: 'detached',
        },
      },
    ]);

    expect(result).toMatchObject({
      type: 'tool.update',
      toolCallId: 'agent-1',
      rawOutput: {
        type: 'task_execution',
        status: 'running',
      },
    });
    expect(result).not.toHaveProperty('rawOutput.executionMode');
  });
});

it.each([false, true])(
  'retains subagent readiness=%s in compact live updates',
  (subagentSessionReady) => {
    const [event] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        subagentSessionReady,
        rawOutput: { type: 'task_execution', subagentSessionReady },
      },
    ]);
    expect(event).toMatchObject({
      subagentSessionReady,
      rawOutput: { subagentSessionReady },
    });
  },
);

it.each([false, true])(
  'preserves meta-only readiness=%s without replacing existing output',
  (subagentSessionReady) => {
    const rawOutput = {
      type: 'task_execution',
      executionSummary: { totalToolCalls: 2 },
    };
    const initial = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        {
          type: 'tool.update',
          toolCallId: 'agent-1',
          toolName: 'agent',
          status: 'in_progress',
          rawOutput,
        },
      ],
    );
    const events = projectMainTranscriptEventsForTesting(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'agent-1',
            _meta: { toolName: 'agent', subagentSessionReady },
          },
        },
      }),
    );
    expect(events).toMatchObject([{ subagentSessionReady }]);
    expect(events[0]).not.toHaveProperty('rawOutput', expect.anything());
    const state = reduceDaemonTranscriptEvents(initial, events);
    expect(state.blocks).toMatchObject([
      {
        id: initial.blocks[0].id,
        toolCallId: 'agent-1',
        status: 'in_progress',
        subagentSessionReady,
        rawOutput,
      },
    ]);
    expect(state.blocks).toHaveLength(1);
  },
);

describe('nameOnly tool lifecycle projection', () => {
  it('preserves nameOnly verbatim for main-session agent/task updates and drops subagent nameOnly frames', () => {
    const agentNameOnly: DaemonUiEvent = {
      type: 'tool.update',
      toolCallId: 'agent-lc-1',
      toolName: 'agent',
      nameOnly: true,
    };
    const taskNameOnly: DaemonUiEvent = {
      type: 'tool.update',
      toolCallId: 'task-lc-1',
      toolName: 'task',
      nameOnly: true,
    };
    const subagentNameOnly: DaemonUiEvent = {
      type: 'tool.update',
      toolCallId: 'sub-lc-1',
      toolName: 'grep_search',
      subagentId: 'subagent-9',
      nameOnly: true,
    };

    const projected = projectMainTranscriptEventsForTesting([
      agentNameOnly,
      taskNameOnly,
      subagentNameOnly,
    ]);

    expect(projected).toEqual([agentNameOnly, taskNameOnly]);
    expect(projected[0]).toBe(agentNameOnly);
    expect(projected[1]).toBe(taskNameOnly);
  });
});
