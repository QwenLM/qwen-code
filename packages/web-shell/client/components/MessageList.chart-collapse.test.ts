/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Message } from '../adapters/types';
import {
  applyBackgroundRoundCollapse,
  applyTurnCollapse,
  groupParallelAgents,
  type DisplayItem,
} from './MessageList';

function makeUserMessage(id: string): Extract<Message, { role: 'user' }> {
  return { id, role: 'user', content: 'plot chart' };
}

function makeAssistantMessage(
  id: string,
  content = 'response',
): Extract<Message, { role: 'assistant' }> {
  return { id, role: 'assistant', content };
}

function makeToolGroup(id: string): Extract<Message, { role: 'tool_group' }> {
  return {
    id,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${id}`,
        toolName: 'run_shell_command',
        status: 'completed',
        args: { command: 'echo ok' },
      },
    ],
  };
}

function rowIds(items: DisplayItem[]): string[] {
  return items.map((item) =>
    item.type === 'message' ? item.message.id : item.key,
  );
}

function turnCollapseOf(items: DisplayItem[]) {
  const row = items.find((item) => item.type === 'turn_collapse');
  return row?.type === 'turn_collapse' ? row.turnCollapse : undefined;
}

describe('MessageList chart collapse exemption', () => {
  it('keeps mid-turn assistant messages with closed chart fences visible on collapse while hiding plain text and tools', () => {
    const chartContent = [
      'Sales trend:',
      '```markdown-chart',
      '{"version":1,"renderer":"echarts","spec":{"xAxis":{},"yAxis":{},"series":[]}}',
      '```',
    ].join('\n');
    const echartsContent = [
      'Legacy chart:',
      '```echarts-fulldata',
      '{"xAxis":{},"yAxis":{},"series":[]}',
      '```',
    ].join('\n');
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeAssistantMessage('a-plain', 'Checking data...'),
      makeAssistantMessage('a-chart', chartContent),
      makeToolGroup('g1'),
      makeAssistantMessage('a-echarts', echartsContent),
      makeToolGroup('g2'),
      makeAssistantMessage('a-final', 'Summary referring to the charts above.'),
    ]);

    const out = applyTurnCollapse(items, {
      overrides: new Map(),
      isResponding: false,
      enabled: true,
    });
    expect(rowIds(out)).toEqual([
      'u1',
      'tc-u1',
      'a-chart',
      'a-echarts',
      'a-final',
    ]);
    expect(turnCollapseOf(out)).toMatchObject({
      turnId: 'u1',
      collapsed: true,
      hiddenCount: 3,
    });
  });

  it('honors custom and disabled chartRegistry in applyTurnCollapse', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeAssistantMessage('a-custom', '```custom-kpi\n{"value":1}\n```'),
      makeAssistantMessage(
        'a-echarts',
        '```echarts-fulldata\n{"xAxis":{}}\n```',
      ),
      makeToolGroup('g1'),
      makeAssistantMessage('a-final', 'Done'),
    ]);

    const customOut = applyTurnCollapse(items, {
      overrides: new Map(),
      isResponding: false,
      chartRegistry: { has: (language) => language === 'custom-kpi' },
      enabled: true,
    });
    expect(rowIds(customOut)).toEqual(['u1', 'tc-u1', 'a-custom', 'a-final']);
    expect(turnCollapseOf(customOut)?.hiddenCount).toBe(2);

    const disabledOut = applyTurnCollapse(items, {
      overrides: new Map(),
      isResponding: false,
      chartRegistry: null,
      enabled: true,
    });
    expect(rowIds(disabledOut)).toEqual(['u1', 'tc-u1', 'a-final']);
    expect(turnCollapseOf(disabledOut)?.hiddenCount).toBe(3);
  });

  it('does not fold a background wakeup round whose assistant message contains a rendered chart block', () => {
    const shellRound = (n: number): Message[] => [
      {
        id: `bg-marker-${n}`,
        role: 'system',
        variant: 'info',
        source: 'background_notification_turn_started',
        content: 'Background shell update',
        backgroundTurn: { kind: 'shell', taskId: `sh-${n}`, status: 'running' },
      },
      makeAssistantMessage(`bg-asst-${n}`, `Still checking ${n}`),
    ];
    const chartRound: Message[] = [
      {
        id: 'bg-marker-2',
        role: 'system',
        variant: 'info',
        source: 'background_notification_turn_started',
        content: 'Background shell update',
        backgroundTurn: { kind: 'shell', taskId: 'sh-2', status: 'running' },
      },
      makeAssistantMessage(
        'bg-chart-2',
        '```markdown-chart\n{"version":1,"renderer":"echarts","spec":{}}\n```',
      ),
    ];
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      ...shellRound(1),
      ...chartRound,
      ...shellRound(3),
      ...shellRound(4),
    ]);
    const collapsed = applyBackgroundRoundCollapse(items);
    expect(
      collapsed.some(
        (i) => i.type === 'message' && i.message.id === 'bg-chart-2',
      ),
    ).toBe(true);
    expect(collapsed.some((i) => i.type === 'background_round_collapse')).toBe(
      false,
    );

    const disabledCollapsed = applyBackgroundRoundCollapse(items, {
      chartRegistry: null,
    });
    expect(
      disabledCollapsed.some((i) => i.type === 'background_round_collapse'),
    ).toBe(true);
  });
});
