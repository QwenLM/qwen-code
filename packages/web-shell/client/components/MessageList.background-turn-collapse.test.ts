/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Message, TurnCollapseHead } from '../adapters/types';
import {
  applyTurnCollapse,
  groupParallelAgents,
  type DisplayItem,
} from './MessageList';

function makeUserMessage(
  id: string,
  promptId?: string,
): Extract<Message, { role: 'user' }> {
  return {
    id,
    role: 'user',
    content: 'prompt',
    ...(promptId ? { promptId } : {}),
  };
}

function makeAssistantMessage(
  id: string,
  content = 'response',
  promptId?: string,
): Extract<Message, { role: 'assistant' }> {
  return {
    id,
    role: 'assistant',
    content,
    ...(promptId ? { promptId } : {}),
  };
}

function makeShellTool(id: string): Extract<Message, { role: 'tool_group' }> {
  return {
    id,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${id}`,
        toolName: 'run_shell_command',
        kind: 'execute',
        status: 'completed',
        title: 'Run shell command',
      },
    ],
  };
}

function makeBackgroundAgentToolGroup(
  id: string,
): Extract<Message, { role: 'tool_group' }> {
  return {
    id,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${id}`,
        toolName: 'agent',
        kind: 'other',
        status: 'completed',
        args: { run_in_background: true },
        rawOutput: { task_id: id },
      },
    ],
  };
}

function makeBackgroundShellToolGroup(
  id: string,
  taskId: string,
): Extract<Message, { role: 'tool_group' }> {
  return {
    id,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${id}`,
        toolName: 'run_shell_command',
        kind: 'execute',
        status: 'completed',
        args: { command: 'npm test', is_background: true },
        rawOutput: `Background shell ${taskId} started.`,
      },
    ],
  };
}

function makeOwnedAgentMarker(id: string, taskId: string): Message {
  const backgroundTurn = {
    turnId: `auto-${taskId}`,
    taskId,
    kind: 'agent' as const,
    toolUseId: `call-${taskId}`,
    sourceTurnId: 'daemon-prompt-1',
    startedAt: 100,
  };
  return {
    id,
    role: 'system',
    variant: 'info',
    source: 'background_notification_turn_started',
    content: `Agent ${taskId}`,
    data: {
      ...backgroundTurn,
      backgroundTask: {
        kind: 'agent',
        taskId,
        toolUseId: backgroundTurn.toolUseId,
        status: 'completed',
      },
    },
    backgroundTurn,
  };
}

function makePassiveBackgroundNotification(
  id: string,
  toolUseId: string,
): Extract<Message, { role: 'system' }> {
  return {
    id,
    role: 'system',
    content: 'Background agent completed.',
    variant: 'info',
    source: 'background_notification',
    data: { kind: 'agent', status: 'completed', toolUseId },
  };
}

function collapseItems(messages: Message[]): DisplayItem[] {
  return applyTurnCollapse(groupParallelAgents(messages), {
    overrides: new Map(),
    isResponding: false,
    enabled: true,
  });
}

function messageIds(items: DisplayItem[]): string[] {
  return items
    .filter((item) => item.type === 'message')
    .map((item) => item.message.id);
}

function turnCollapseOf(
  items: DisplayItem[],
  turnId: string,
): TurnCollapseHead | undefined {
  const row = items.find(
    (item) =>
      item.type === 'turn_collapse' && item.turnCollapse.turnId === turnId,
  );
  return row?.type === 'turn_collapse' ? row.turnCollapse : undefined;
}

describe('MessageList background turn collapse', () => {
  it('keeps the main prompt answer visible when same-session background agent updates land later', () => {
    const makeAgentMarker = (id: string, taskId: string): Message => {
      const backgroundTurn = {
        turnId: `turn-${id}`,
        taskId,
        kind: 'agent' as const,
        label: `Agent ${taskId}`,
        toolUseId: `call-prev-${taskId}`,
        sourceTurnId: 'turn-prev',
        startedAt: 100,
      };
      return {
        id,
        role: 'system',
        variant: 'info',
        source: 'background_notification_turn_started',
        content: backgroundTurn.label,
        data: {
          ...backgroundTurn,
          backgroundTask: {
            kind: 'agent',
            taskId,
            toolUseId: backgroundTurn.toolUseId,
            status: 'completed',
          },
        },
        backgroundTurn,
      };
    };

    const rows = collapseItems([
      makeUserMessage('u1'),
      makeShellTool('shell-1'),
      makeAssistantMessage('main-answer', 'Full answer to the main prompt.'),
      makeAgentMarker('bg-marker-1', 'agent-1'),
      makeAssistantMessage('bg-status-1', '2/5 agents completed'),
      makeAgentMarker('bg-marker-2', 'agent-2'),
      makeAssistantMessage('bg-status-2', '3/5 agents completed'),
    ]);

    expect(messageIds(rows)).toEqual(['u1', 'main-answer', 'bg-status-2']);
    expect(turnCollapseOf(rows, 'u1')).toMatchObject({
      collapsed: true,
      hiddenCount: 4,
      toolCallCount: 1,
    });
  });

  it('still collapses a same-turn background launch acknowledgment matched by toolUseId and preserves its synthesis if a foreign update lands later', () => {
    const ownMarker: Message = {
      id: 'bg-marker-own',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'Agent a1',
      data: {
        turnId: 'auto-a1',
        taskId: 'a1',
        kind: 'agent',
        toolUseId: 'call-a1',
        sourceTurnId: 'daemon-prompt-1',
        backgroundTask: {
          kind: 'agent',
          taskId: 'a1',
          toolUseId: 'call-a1',
          status: 'completed',
        },
      },
      backgroundTurn: {
        turnId: 'auto-a1',
        taskId: 'a1',
        kind: 'agent',
        toolUseId: 'call-a1',
        sourceTurnId: 'daemon-prompt-1',
        startedAt: 100,
      },
    };
    const foreignMarker: Message = {
      id: 'bg-marker-foreign',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'Earlier agent',
      data: {
        turnId: 'auto-prev',
        taskId: 'prev-agent',
        kind: 'agent',
        toolUseId: 'call-prev-agent',
        sourceTurnId: 'daemon-prompt-0',
        backgroundTask: {
          kind: 'agent',
          taskId: 'prev-agent',
          toolUseId: 'call-prev-agent',
          status: 'completed',
        },
      },
      backgroundTurn: {
        turnId: 'auto-prev',
        taskId: 'prev-agent',
        kind: 'agent',
        toolUseId: 'call-prev-agent',
        sourceTurnId: 'daemon-prompt-0',
        startedAt: 200,
      },
    };

    const ownOnlyRows = collapseItems([
      makeUserMessage('block-user-1'),
      makeBackgroundAgentToolGroup('a1'),
      makeAssistantMessage('launch-ack', 'Started background agent.'),
      ownMarker,
      makeAssistantMessage('final-synthesis', 'Completed report.'),
    ]);
    expect(messageIds(ownOnlyRows)).toEqual([
      'block-user-1',
      'final-synthesis',
    ]);

    const withForeignRows = collapseItems([
      makeUserMessage('block-user-1'),
      makeBackgroundAgentToolGroup('a1'),
      makeAssistantMessage('launch-ack', 'Started background agent.'),
      ownMarker,
      makeAssistantMessage('final-synthesis', 'Completed report.'),
      foreignMarker,
      makeAssistantMessage('foreign-status', '2/5 earlier agents completed'),
    ]);
    expect(messageIds(withForeignRows)).toEqual([
      'block-user-1',
      'final-synthesis',
      'foreign-status',
    ]);
  });

  it('matches same-turn workflow and shell markers via promptId and shell taskId', () => {
    const workflowMarker: Message = {
      id: 'bg-marker-wf',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'Workflow run',
      data: {
        turnId: 'auto-wf',
        taskId: 'run-wf-1',
        kind: 'workflow',
        sourceTurnId: 'daemon-prompt-wf',
        backgroundTask: {
          kind: 'workflow',
          taskId: 'run-wf-1',
          sourceTurnId: 'daemon-prompt-wf',
          status: 'completed',
        },
      },
      backgroundTurn: {
        turnId: 'auto-wf',
        taskId: 'run-wf-1',
        kind: 'workflow',
        sourceTurnId: 'daemon-prompt-wf',
        startedAt: 100,
      },
    };

    expect(
      messageIds(
        collapseItems([
          makeUserMessage('block-u-replay', 'daemon-prompt-wf'),
          makeAssistantMessage('wf-launch-ack', 'Started workflow.'),
          workflowMarker,
          makeAssistantMessage('wf-final', 'Workflow finished.'),
        ]),
      ),
    ).toEqual(['block-u-replay', 'wf-final']);

    expect(
      messageIds(
        collapseItems([
          makeUserMessage('block-u-live'),
          makeAssistantMessage(
            'wf-launch-ack',
            'Started workflow.',
            'daemon-prompt-wf',
          ),
          workflowMarker,
          makeAssistantMessage('wf-final', 'Workflow finished.'),
        ]),
      ),
    ).toEqual(['block-u-live', 'wf-final']);

    const shellMarker: Message = {
      id: 'bg-marker-shell',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'Background shell',
      data: {
        turnId: 'auto-shell',
        taskId: 'bg_shell_1',
        kind: 'shell',
        backgroundTask: {
          kind: 'shell',
          taskId: 'bg_shell_1',
          status: 'completed',
        },
      },
      backgroundTurn: {
        turnId: 'auto-shell',
        taskId: 'bg_shell_1',
        kind: 'shell',
        startedAt: 100,
      },
    };
    expect(
      messageIds(
        collapseItems([
          makeUserMessage('block-u-shell'),
          makeBackgroundShellToolGroup('shell-launch', 'bg_shell_1'),
          makeAssistantMessage(
            'shell-launch-ack',
            'Running tests in background.',
          ),
          shellMarker,
          makeAssistantMessage('shell-final', 'All tests passed.'),
        ]),
      ),
    ).toEqual(['block-u-shell', 'shell-final']);
  });

  it('preserves a same-turn agent synthesis after an earlier foreign update and before a later one', () => {
    const foreignMarker = (id: string, suffix: string): Message => ({
      id,
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: `Earlier agent ${suffix}`,
      data: {
        turnId: `auto-prev-${suffix}`,
        taskId: `prev-${suffix}`,
        kind: 'agent',
        toolUseId: `call-prev-${suffix}`,
        sourceTurnId: 'daemon-prompt-0',
        backgroundTask: {
          kind: 'agent',
          taskId: `prev-${suffix}`,
          toolUseId: `call-prev-${suffix}`,
          status: 'completed',
        },
      },
      backgroundTurn: {
        turnId: `auto-prev-${suffix}`,
        taskId: `prev-${suffix}`,
        kind: 'agent',
        toolUseId: `call-prev-${suffix}`,
        sourceTurnId: 'daemon-prompt-0',
        startedAt: 200,
      },
    });
    const ownMarker: Message = {
      id: 'bg-marker-own',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'Agent a1',
      data: {
        turnId: 'auto-a1',
        taskId: 'a1',
        kind: 'agent',
        toolUseId: 'call-a1',
        sourceTurnId: 'daemon-prompt-1',
        backgroundTask: {
          kind: 'agent',
          taskId: 'a1',
          toolUseId: 'call-a1',
          status: 'completed',
        },
      },
      backgroundTurn: {
        turnId: 'auto-a1',
        taskId: 'a1',
        kind: 'agent',
        toolUseId: 'call-a1',
        sourceTurnId: 'daemon-prompt-1',
        startedAt: 100,
      },
    };

    const rows = collapseItems([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1'),
      makeAssistantMessage('main-answer', 'Main answer to the main prompt.'),
      foreignMarker('bg-marker-b', 'b'),
      makeAssistantMessage('foreign-status-b', '1/5 earlier agents completed'),
      ownMarker,
      makeAssistantMessage('synthesized-a', 'Agent A synthesized answer.'),
      foreignMarker('bg-marker-c', 'c'),
      makeAssistantMessage('foreign-status-c', '3/5 earlier agents completed'),
    ]);

    expect(messageIds(rows)).toEqual([
      'u1',
      'main-answer',
      'synthesized-a',
      'foreign-status-c',
    ]);
  });

  it('does not leak mid-turn narration or passive background notifications before a same-session marker', () => {
    const marker: Message = {
      id: 'bg-marker-1',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'Agent 1',
      data: {
        backgroundTask: {
          kind: 'agent',
          taskId: 'agent-1',
          status: 'completed',
        },
      },
    };

    expect(
      messageIds(
        collapseItems([
          makeUserMessage('u1'),
          makeAssistantMessage('narration', 'Running the check now.'),
          makeShellTool('shell-1'),
          marker,
          makeAssistantMessage('bg-status', '2/5 agents completed'),
        ]),
      ),
    ).toEqual(['u1', 'bg-status']);

    expect(
      messageIds(
        collapseItems([
          makeUserMessage('u1'),
          makeShellTool('shell-1'),
          makeAssistantMessage('main-answer', 'Main answer'),
          makePassiveBackgroundNotification('passive-notice', 'call-prev'),
          marker,
          makeAssistantMessage('bg-status', '2/5 agents completed'),
        ]),
      ),
    ).toEqual(['u1', 'main-answer', 'bg-status']);

    expect(
      messageIds(
        collapseItems([
          makeUserMessage('u1'),
          makeShellTool('shell-1'),
          makePassiveBackgroundNotification('passive-notice', 'call-prev'),
          marker,
          makeAssistantMessage('bg-status', '2/5 agents completed'),
        ]),
      ),
    ).toEqual(['u1', 'bg-status']);
  });

  it('keeps the prompt answer when a cross-session relay lands after an owned marker', () => {
    const relayMarker: Message = {
      id: 'bg-marker-relay',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'Relayed session',
      data: {
        backgroundTask: {
          kind: 'agent',
          taskId: 'relay-1',
          fromSession: { sessionId: 'other-session' },
          status: 'completed',
        },
      },
    };

    const rows = collapseItems([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1'),
      makeAssistantMessage('prompt-answer', 'Full answer.'),
      makeOwnedAgentMarker('bg-marker-own', 'a1'),
      makeAssistantMessage('own-status', '1/1 agent completed'),
      relayMarker,
      makeAssistantMessage('relay-answer', 'Other session answer.'),
    ]);

    expect(messageIds(rows)).toEqual([
      'u1',
      'prompt-answer',
      'bg-marker-relay',
      'relay-answer',
    ]);
    expect(turnCollapseOf(rows, 'u1')).toMatchObject({
      collapsed: true,
      hiddenCount: 3,
    });
  });

  it('does not reach back across an owned marker when a foreign update lands later', () => {
    const foreignMarker: Message = {
      id: 'bg-marker-foreign',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'Earlier agent',
      data: {
        backgroundTask: {
          kind: 'agent',
          taskId: 'prev-agent',
          status: 'completed',
        },
      },
    };

    const rows = collapseItems([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1'),
      makeAssistantMessage('launch-ack', 'Started background agent.'),
      makeOwnedAgentMarker('bg-marker-own', 'a1'),
      makeShellTool('work'),
      foreignMarker,
      makeAssistantMessage('final', 'Done.'),
    ]);

    expect(messageIds(rows)).toEqual(['u1', 'final']);
    expect(turnCollapseOf(rows, 'u1')).toMatchObject({
      collapsed: true,
      hiddenCount: 5,
    });
  });
});
