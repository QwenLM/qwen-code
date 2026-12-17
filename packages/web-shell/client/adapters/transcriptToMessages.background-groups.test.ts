import { expect, it } from 'vitest';
import type {
  DaemonShellTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages.js';

function toolBlock(
  id: string,
  toolCallId: string,
  createdAt: number,
): DaemonToolTranscriptBlock {
  return {
    id,
    kind: 'tool',
    toolCallId,
    title: 'Tool',
    status: 'completed',
    toolName: 'Read',
    preview: { kind: 'generic' },
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
  };
}

function shellBlock(
  id: string,
  text: string,
  createdAt: number,
): DaemonShellTranscriptBlock {
  return {
    id,
    kind: 'shell',
    text,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
  };
}

it('keeps tool groups separate across background turn boundaries', () => {
  const backgroundTurn = {
    turnId: 'auto-3',
    taskId: 'task-3',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const start = {
    id: 'bg-start',
    kind: 'status',
    source: 'background_notification_turn_started',
    text: '',
    clientReceivedAt: 100,
    createdAt: 100,
    updatedAt: 100,
    backgroundTurn,
  } as DaemonTranscriptBlock;
  const foreground = toolBlock('tool-fg', 'read-1', 101);
  const background = {
    ...toolBlock('tool-bg', 'write-2', 102),
    backgroundTurn,
  };
  const groups = (blocks: DaemonTranscriptBlock[]) =>
    transcriptBlocksToDaemonMessages(blocks)
      .filter((message) => message.role === 'tool_group')
      .map((message) => ({
        turnId: message.backgroundTurn?.turnId,
        calls: message.tools.map((tool) => tool.callId),
      }));
  expect(groups([start, foreground, background])).toEqual([
    { turnId: undefined, calls: ['read-1'] },
    { turnId: 'auto-3', calls: ['write-2'] },
  ]);
  expect(groups([start, background, foreground])).toEqual([
    { turnId: 'auto-3', calls: ['write-2'] },
    { turnId: undefined, calls: ['read-1'] },
  ]);
  expect(
    groups([
      start,
      { ...shellBlock('shell-bg', 'bg output', 102), backgroundTurn },
      shellBlock('shell-fg', 'fg output', 103),
    ]),
  ).toEqual([
    { turnId: 'auto-3', calls: ['shell-bg'] },
    { turnId: undefined, calls: ['shell-fg'] },
  ]);
});
