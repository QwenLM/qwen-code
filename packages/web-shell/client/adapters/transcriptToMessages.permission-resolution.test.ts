import { expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages.js';

it.each([
  ['run_shell_command', false, 'in_progress'],
  ['run_shell_command', true, 'in_progress'],
  ['agent', false, 'pending'],
  ['agent', true, 'in_progress'],
] as const)(
  'keeps %s waiting for the result after a neutral resolution (tool first=%s)',
  (toolName, toolFirst, expectedStatus) => {
    const call = { toolCallId: 'call-1', toolName };
    const update = { type: 'tool.update' as const, ...call };
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      ...(toolFirst ? [{ ...update, status: 'in_progress' }] : []),
      {
        type: 'permission.request',
        requestId: 'approval',
        title: toolName,
        options: [],
        toolCall:
          toolName === 'agent'
            ? { ...call, rawInput: { subagent_type: 'Explore' } }
            : { ...call, kind: 'execute' },
      },
      {
        type: 'permission.resolved',
        requestId: 'approval',
        outcome: 'resolved',
      },
    ]);
    const waiting = transcriptBlocksToDaemonMessages(state.blocks);
    expect(waiting).toHaveLength(1);
    const group = waiting.find((message) => message.role === 'tool_group');
    expect(group?.tools).toMatchObject([
      { callId: 'call-1', status: expectedStatus },
    ]);
    expect(group?.tools[0].endTime).toBeUndefined();

    const completed = reduceDaemonTranscriptEvents(state, [
      { ...update, status: 'completed', rawOutput: 'check passed' },
    ]);
    expect(transcriptBlocksToDaemonMessages(completed.blocks)).toMatchObject([
      {
        id: group?.id,
        tools: [
          { callId: 'call-1', status: 'completed', rawOutput: 'check passed' },
        ],
      },
    ]);
  },
);
