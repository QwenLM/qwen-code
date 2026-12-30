/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import { projectTerminalBackgroundAgentTool } from '../adapters/toolClassification';
import { transcriptBlocksToDaemonMessages } from '../adapters/transcriptToMessages';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { applyTurnCollapse, groupParallelAgents } from './MessageList';
import { TurnToolJump, TurnToolOverview } from './TurnToolOverview';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ok: ACPToolCall = {
  callId: 'local',
  toolCallId: 'producer',
  toolName: 'read_file',
  sourceRecordIds: ['one'],
  status: 'completed',
};
const failure: ACPToolCall = {
  callId: 'failed',
  toolName: 'edit',
  sourceRecordIds: ['two'],
  status: 'failed',
};

function project(messages: Message[], isResponding = false) {
  return applyTurnCollapse(groupParallelAgents(messages), {
    overrides: new Map(),
    enabled: true,
    isResponding,
  }).filter((item) => item.type === 'turn_collapse');
}

const turn: Message[] = [
  { role: 'user', id: 'prompt', content: 'review' },
  { role: 'tool_group', id: 'tools', tools: [ok, failure] },
  { role: 'assistant', id: 'answer', content: 'done' },
];

it('keeps the prompt segment separate without changing the existing header', () => {
  const [first, next] = project([
    ...turn,
    {
      role: 'system',
      variant: 'info',
      id: 'bg',
      content: 'update',
      source: 'background_notification_turn_started',
    },
    { role: 'tool_group', id: 'extra', tools: [failure] },
    { role: 'user', id: 'next', content: 'again' },
    { role: 'tool_group', id: 'more', tools: [ok] },
    { role: 'assistant', id: 'end', content: 'finished' },
  ]);
  expect(first?.tools).toHaveLength(3);
  expect(first?.overviewTools).toEqual([ok, failure]);
  expect(next?.overviewTools).toBeUndefined();
  expect(project(turn, true)[0]?.overviewTools).toBeUndefined();
  expect(project(turn.slice(0, 2))[0]?.overviewTools).toBeUndefined();
});

it.each(['failed', 'cancelled'])(
  'associates a late %s agent notice by producer ID',
  (status) => {
    const read = {
      kind: 'tool',
      id: 'old',
      toolName: 'read_file',
      title: 'Read',
      toolCallId: 'X',
      segmentId: 'first',
      status: 'completed',
      preview: {},
      rawOutput: 'original',
    };
    const messages = transcriptBlocksToDaemonMessages([
      { kind: 'user', id: 'u', text: 'read' },
      read,
      { kind: 'user', id: 'v', text: 'delegate' },
      {
        ...read,
        id: 'agent',
        title: 'Agent',
        toolName: 'agent',
        segmentId: 'second',
        background: true,
        rawOutput: { status: 'background' },
      },
      {
        kind: 'assistant',
        id: 'notice',
        text: 'Background agent ended',
        meta: {
          source: 'background_notification',
          backgroundTask: {
            kind: 'agent',
            taskId: 'bg',
            toolUseId: 'X',
            status,
          },
        },
      },
    ] as DaemonTranscriptBlock[]);
    const calls = groupParallelAgents(messages).flatMap((item) =>
      item.type === 'message' && item.message.role === 'tool_group'
        ? item.message.tools
        : item.type === 'parallel_agents'
          ? item.agents
          : [],
    );
    expect(calls[0]).toMatchObject({
      status: 'completed',
      rawOutput: 'original',
    });
    expect(calls[1]).toMatchObject({
      toolCallId: 'X',
      status: status === 'failed' ? 'failed' : 'completed',
      ...(status === 'cancelled' && { rawOutput: { status: 'cancelled' } }),
    });
  },
);

it('counts top-level loaded results and hands each occurrence to the current session', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const first = vi.fn();
  const next = vi.fn();
  const render = (tools: ACPToolCall[], sessionId?: string, open = first) =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <TurnToolJump.Provider value={sessionId ? open : undefined}>
            <TurnToolOverview tools={tools} />
          </TurnToolJump.Provider>
        </I18nProvider>,
      ),
    );
  try {
    const child = { ...failure, parentToolCallId: 'local' };
    const calls = [
      { ...ok, rawOutput: { status: 'cancelled' } },
      child,
      failure,
      projectTerminalBackgroundAgentTool(
        {
          ...ok,
          toolName: 'agent',
          toolCallId: 'background',
          sourceRecordIds: ['agent-record'],
          subTools: [child],
        },
        'cancelled',
      ),
      { ...failure, sourceRecordIds: ['later'] },
      { ...failure, wasCancelled: true, sourceRecordIds: ['three'] },
    ];
    render(calls);
    expect(host.childElementCount).toBe(0);
    render(calls, 'one');
    expect(host.textContent).toContain('Loaded window');
    expect(host.textContent).toContain('5 tools');
    expect(host.textContent).toContain('completed 1');
    expect(host.textContent).toContain('2 failed');
    expect(host.textContent).toContain('cancelled 2');
    const buttons = host.querySelectorAll('button');
    expect(buttons).toHaveLength(3);
    buttons.forEach((button) => button.click());
    expect(first.mock.calls).toEqual([
      [{ callId: 'producer', records: ['one'], requireRecords: true }],
      [{ callId: 'failed', records: ['two'], requireRecords: true }],
      [
        {
          callId: 'background',
          records: ['agent-record'],
          requireRecords: true,
        },
      ],
    ]);
    render([ok, { ...failure, sourceRecordIds: undefined }], 'two', next);
    expect(host.querySelectorAll('button')).toHaveLength(1);
    host.querySelector('button')!.click();
    expect(next).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledTimes(3);
    for (const other of [
      child,
      { ...failure, status: 'pending' as const },
      { ...ok, backgroundResultPending: true },
    ]) {
      render([ok, other], 'two');
      expect(host.childElementCount).toBe(0);
    }
  } finally {
    act(() => root.unmount());
  }
});
