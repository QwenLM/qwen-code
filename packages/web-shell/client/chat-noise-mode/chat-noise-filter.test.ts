/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import {
  applyTurnCollapse,
  groupParallelAgents,
  type DisplayItem,
} from '../components/MessageList';
import {
  applyChatNoiseMode,
  isTargetFullyVisible,
  isToolExemptFromNoise,
  toolHasAskUserQuestion,
  toolHasFailure,
  toolIsRunning,
} from './chat-noise-filter';

function userMsg(id: string, content = 'prompt', timestamp = 1_000): Message {
  return { id, role: 'user', content, timestamp };
}

function assistantMsg(
  id: string,
  content: string,
  extra?: Partial<Extract<Message, { role: 'assistant' }>>,
): Message {
  return { id, role: 'assistant', content, timestamp: 1_500, ...extra };
}

function thinkingMsg(
  id: string,
  content = 'thinking...',
  isStreaming = false,
): Message {
  return { id, role: 'thinking', content, isStreaming, timestamp: 1_200 };
}

function systemMsg(
  id: string,
  content: string,
  extra?: Partial<Extract<Message, { role: 'system' }>>,
): Message {
  return {
    id,
    role: 'system',
    content,
    variant: 'info',
    timestamp: 1_300,
    ...extra,
  };
}

function toolCall(
  callId: string,
  overrides?: Partial<ACPToolCall>,
): ACPToolCall {
  return {
    callId,
    toolName: 'read_file',
    status: 'completed',
    startTime: 1_100,
    endTime: 1_200,
    ...overrides,
  };
}

function toolGroupMsg(
  id: string,
  tools: ACPToolCall[],
  extra?: Partial<Extract<Message, { role: 'tool_group' }>>,
): Message {
  return {
    id,
    role: 'tool_group',
    tools,
    timestamp: 1_200,
    ...extra,
  };
}

function itemOf(message: Message): DisplayItem {
  return { type: 'message', key: message.id, message };
}

function itemSummary(items: readonly DisplayItem[]): string[] {
  return items.map((item) => {
    if (item.type === 'turn_collapse') {
      return `tc:${item.turnCollapse.turnId}(h=${item.turnCollapse.hiddenCount},live=${item.turnCollapse.liveStartedAt !== undefined},tools=${item.tools.length})`;
    }
    if (item.type === 'parallel_agents') {
      return `agents:${item.agents.map((a) => `${a.callId}:${a.status}`).join(',')}`;
    }
    if (item.type === 'message') {
      if (item.message.role === 'tool_group') {
        return `tg:${item.message.id}[${item.message.tools.map((t) => `${t.callId}:${t.status}`).join(',')}]`;
      }
      return `${item.message.role}:${item.message.id}`;
    }
    return `${item.type}:${item.key}`;
  });
}

describe('chat-noise-filter predicates', () => {
  it('detects running, failed, question, and pending-approval states including nested subTools', () => {
    const nestedFailed = toolCall('agent-1', {
      toolName: 'agent',
      status: 'completed',
      subTools: [toolCall('sub-fail', { status: 'failed' })],
    });
    const nestedRunning = toolCall('agent-2', {
      toolName: 'agent',
      status: 'completed',
      subTools: [toolCall('sub-run', { status: 'in_progress' })],
    });
    const nestedQuestion = toolCall('agent-3', {
      toolName: 'agent',
      status: 'completed',
      subTools: [
        toolCall('sub-ask', {
          toolName: 'ask_user_question',
          status: 'in_progress',
        }),
      ],
    });
    const nestedApproval = toolCall('agent-4', {
      toolName: 'agent',
      status: 'in_progress',
      subTools: [toolCall('sub-approve', { status: 'pending' })],
    });

    expect(toolHasFailure(nestedFailed)).toBe(true);
    expect(isToolExemptFromNoise(nestedFailed)).toBe(true);

    expect(toolIsRunning(nestedRunning)).toBe(true);
    expect(isToolExemptFromNoise(nestedRunning)).toBe(false);

    expect(toolHasAskUserQuestion(nestedQuestion)).toBe(true);
    expect(isToolExemptFromNoise(nestedQuestion)).toBe(true);

    expect(isToolExemptFromNoise(nestedApproval, 'sub-approve')).toBe(true);
    expect(isToolExemptFromNoise(nestedApproval, 'other-call')).toBe(false);
  });
});

describe('applyChatNoiseMode', () => {
  it('returns the exact same array reference in show-all mode (zero scan overhead)', () => {
    const source = [
      itemOf(userMsg('u1')),
      itemOf(toolGroupMsg('tg1', [toolCall('c1', { status: 'completed' })])),
      itemOf(assistantMsg('a1', 'done')),
    ];
    const out = applyChatNoiseMode(source, {
      mode: 'show-all',
      sourceItems: source,
      isResponding: false,
    });
    expect(out).toBe(source);
  });

  describe('hide-successful', () => {
    it('keeps running and failed tools while hiding completed tools inside mixed tool groups and parallel agents', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1')),
        itemOf(
          toolGroupMsg('tg-all-ok', [
            toolCall('ok-1', { status: 'completed' }),
            toolCall('ok-2', { status: 'completed' }),
          ]),
        ),
        itemOf(
          toolGroupMsg('tg-mixed', [
            toolCall('ok-3', { status: 'completed' }),
            toolCall('run-1', { status: 'in_progress' }),
            toolCall('fail-1', { status: 'failed' }),
          ]),
        ),
        {
          type: 'parallel_agents',
          key: 'pa-1',
          timestamp: 1_250,
          agents: [
            toolCall('ag-ok', { toolName: 'agent', status: 'completed' }),
            toolCall('ag-run', { toolName: 'agent', status: 'running' }),
            toolCall('ag-fail', { toolName: 'agent', status: 'failed' }),
          ],
        },
        itemOf(assistantMsg('a1', 'Working on it')),
      ];

      const out = applyChatNoiseMode(source, {
        mode: 'hide-successful',
        sourceItems: source,
        isResponding: true,
      });

      expect(itemSummary(out)).toEqual([
        'user:u1',
        'tg:tg-mixed[run-1:in_progress,fail-1:failed]',
        'agents:ag-run:running,ag-fail:failed',
        'assistant:a1',
      ]);
    });

    it('surfaces failed tools from collapsed completed turns while preserving desktop turn summaries and updating hiddenCount', () => {
      const messages: Message[] = [
        userMsg('u1', 'fix test', 1_000),
        toolGroupMsg('tg-ok', [toolCall('ok-1', { status: 'completed' })]),
        toolGroupMsg('tg-fail', [toolCall('fail-1', { status: 'failed' })]),
        assistantMsg('a1', 'Fixed!', { timestamp: 3_000 }),
        userMsg('u2', 'next', 4_000),
        assistantMsg('a2', 'Ready', { timestamp: 5_000 }),
      ];
      const source = groupParallelAgents(messages);
      const collapsed = applyTurnCollapse(source, {
        overrides: new Map(),
        isResponding: false,
        enabled: true,
      });

      const out = applyChatNoiseMode(collapsed, {
        mode: 'hide-successful',
        sourceItems: source,
        isResponding: false,
      });

      expect(itemSummary(out)).toEqual([
        'user:u1',
        'tc:u1(h=0,live=false,tools=2)',
        'tg:tg-fail[fail-1:failed]',
        'assistant:a1',
        'user:u2',
        'tc:u2(h=0,live=false,tools=0)',
        'assistant:a2',
      ]);
    });

    it('keeps non-zero hiddenCount on collapsed turn when intermediate narration remains foldable', () => {
      const messages: Message[] = [
        userMsg('u1', 'investigate', 1_000),
        assistantMsg('narration', 'Checking logs first', { timestamp: 1_500 }),
        toolGroupMsg('tg-ok', [toolCall('ok-1', { status: 'completed' })]),
        assistantMsg('a1', 'Found root cause', { timestamp: 3_000 }),
        userMsg('u2', 'thanks', 4_000),
        assistantMsg('a2', 'Welcome', { timestamp: 5_000 }),
      ];
      const source = groupParallelAgents(messages);
      const collapsed = applyTurnCollapse(source, {
        overrides: new Map(),
        isResponding: false,
        enabled: true,
      });

      const out = applyChatNoiseMode(collapsed, {
        mode: 'hide-successful',
        sourceItems: source,
        isResponding: false,
      });

      expect(itemSummary(out)).toEqual([
        'user:u1',
        'tc:u1(h=1,live=false,tools=1)',
        'assistant:a1',
        'user:u2',
        'tc:u2(h=0,live=false,tools=0)',
        'assistant:a2',
      ]);
    });
  });

  describe('hide-all', () => {
    it('hides running and completed routine tools but never hides approvals, questions, or errors', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1')),
        itemOf(thinkingMsg('th1', 'Planning edit', true)),
        itemOf(assistantMsg('narration', 'Editing files now')),
        itemOf(
          toolGroupMsg('tg-routine', [
            toolCall('ok-1', { status: 'completed' }),
            toolCall('run-1', { status: 'in_progress' }),
          ]),
        ),
        itemOf(
          toolGroupMsg('tg-exempt', [
            toolCall('ok-2', { status: 'completed' }),
            toolCall('approve-1', { status: 'pending', toolName: 'shell' }),
            toolCall('ask-1', {
              status: 'in_progress',
              toolName: 'ask_user_question',
            }),
            toolCall('fail-1', { status: 'failed', toolName: 'shell' }),
          ]),
        ),
        itemOf(
          systemMsg('err-1', 'Tool runner crashed', {
            variant: 'error',
            source: 'turn_error',
          }),
        ),
      ];

      const out = applyChatNoiseMode(source, {
        mode: 'hide-all',
        sourceItems: source,
        isResponding: true,
        pendingApprovalCallId: 'approve-1',
      });

      expect(itemSummary(out)).toEqual([
        'user:u1',
        'thinking:th1',
        'assistant:narration',
        'tg:tg-exempt[approve-1:pending,ask-1:in_progress,fail-1:failed]',
        'system:err-1',
      ]);
    });

    it('keeps a lightweight live processing indicator when the model is working with all tools hidden', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'run checks', 1_000)),
        itemOf(
          toolGroupMsg('tg-run', [
            toolCall('run-1', { status: 'in_progress' }),
          ]),
        ),
      ];
      const collapsed = applyTurnCollapse(source, {
        overrides: new Map(),
        isResponding: true,
        activeTurnStartedAt: 2_000,
        enabled: true,
      });

      const outWithTurnCollapse = applyChatNoiseMode(collapsed, {
        mode: 'hide-all',
        sourceItems: source,
        isResponding: true,
        activeTurnStartedAt: 2_000,
      });
      expect(itemSummary(outWithTurnCollapse)).toEqual([
        'user:u1',
        'tc:u1(h=0,live=true,tools=0)',
      ]);

      // When turn collapse is disabled, synthesize a lightweight live indicator.
      const outWithoutTurnCollapse = applyChatNoiseMode(source, {
        mode: 'hide-all',
        sourceItems: source,
        isResponding: true,
        activeTurnStartedAt: 2_000,
      });
      expect(itemSummary(outWithoutTurnCollapse)).toEqual([
        'user:u1',
        'tc:u1(h=0,live=true,tools=0)',
      ]);
    });
  });

  describe('zen', () => {
    it.each([
      ['teammate', true],
      ['teammate', false],
      ['shell', true],
    ] as const)(
      'filters consecutive %s turns without losing replies (metadata: %s)',
      (kind, withMetadata) => {
        const source = [
          itemOf(userMsg('u')),
          itemOf(assistantMsg('a', 'On it.')),
        ];
        for (const id of ['one', 'two']) {
          const backgroundTurn = {
            kind,
            turnId: id,
            taskId: id,
            startedAt: 1600,
          };
          source.push(
            itemOf(
              systemMsg(id, 'Report', {
                source: 'background_notification_turn_started',
                ...(withMetadata ? { backgroundTurn } : {}),
                data: backgroundTurn,
              }),
            ),
            itemOf(assistantMsg('reply-' + id, 'Thanks.', { backgroundTurn })),
          );
        }
        const out = applyChatNoiseMode(source, {
          mode: 'zen',
          sourceItems: source,
          isResponding: false,
        });
        expect(itemSummary(out)).toEqual(
          kind === 'teammate'
            ? itemSummary(source)
            : ['user:u', 'assistant:reply-two'],
        );
      },
    );

    it('hides routine tools, thinking, plans, and intermediate narration while retaining only user prompts and final answers', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'refactor module', 1_000)),
        itemOf(thinkingMsg('th1', 'Step 1')),
        itemOf(assistantMsg('narration-1', 'Let me inspect the files first.')),
        itemOf(toolGroupMsg('tg1', [toolCall('c1', { status: 'completed' })])),
        itemOf({
          id: 'plan-1',
          role: 'plan',
          todos: [{ content: 'refactor', status: 'completed' }],
          timestamp: 1_300,
        }),
        itemOf(assistantMsg('narration-2', 'Applying patch now.')),
        itemOf(toolGroupMsg('tg2', [toolCall('c2', { status: 'completed' })])),
        itemOf(assistantMsg('final-1', 'Refactored the module cleanly.')),
        {
          type: 'turn_outputs',
          key: 'u1',
          turnId: 'u1',
          changes: [],
          artifacts: [],
          scheduledTasks: [],
        },
      ];
      const collapsed = applyTurnCollapse(source, {
        overrides: new Map(),
        isResponding: false,
        enabled: true,
      });

      const out = applyChatNoiseMode(collapsed, {
        mode: 'zen',
        sourceItems: source,
        isResponding: false,
      });

      expect(itemSummary(out)).toEqual([
        'user:u1',
        'assistant:final-1',
        'turn_outputs:u1',
      ]);
    });

    it('preserves completed replies immediately preceding mid-turn steers (single and multiple steers)', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'build feature', 1_000)),
        itemOf(assistantMsg('narration-a', 'Reading code...')),
        itemOf(toolGroupMsg('tg1', [toolCall('c1', { status: 'completed' })])),
        itemOf(
          assistantMsg('reply-before-steer-1', 'Phase 1 is done.', {
            isStreaming: false,
          }),
        ),
        itemOf(
          systemMsg('steer-1', 'Actually switch to approach B', {
            source: 'mid_turn_message_injected',
          }),
        ),
        itemOf(assistantMsg('narration-b', 'Checking approach B...')),
        itemOf(toolGroupMsg('tg2', [toolCall('c2', { status: 'completed' })])),
        itemOf(
          assistantMsg('reply-before-steer-2', 'Phase 2 uses approach B.', {
            isStreaming: false,
          }),
        ),
        itemOf({
          id: 'steer-2',
          role: 'user',
          content: 'Add unit tests too',
          source: 'mid_turn_message_injected',
          timestamp: 2_000,
        }),
        itemOf(toolGroupMsg('tg3', [toolCall('c3', { status: 'completed' })])),
        itemOf(assistantMsg('final-reply', 'All done with tests.')),
      ];

      const out = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: false,
      });

      expect(itemSummary(out)).toEqual([
        'user:u1',
        'assistant:reply-before-steer-1',
        'system:steer-1',
        'assistant:reply-before-steer-2',
        'user:steer-2',
        'assistant:final-reply',
      ]);
    });

    it('keeps steer-preceding completed reply and shows lightweight live indicator while steer follow-up work runs', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'task', 1_000)),
        itemOf(
          assistantMsg('pre-steer', 'Finished part 1', { isStreaming: false }),
        ),
        itemOf(
          systemMsg('steer-1', 'Also update docs', {
            source: 'mid_turn_message_injected',
          }),
        ),
        itemOf(assistantMsg('post-steer-narration', 'Reading docs...')),
        itemOf(
          toolGroupMsg('tg1', [toolCall('c1', { status: 'in_progress' })]),
        ),
      ];

      const out = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: true,
        activeTurnStartedAt: 5_000,
      });

      expect(itemSummary(out)).toEqual([
        'user:u1',
        'assistant:pre-steer',
        'system:steer-1',
        'tc:u1(h=0,live=true,tools=0)',
      ]);
    });

    it('never hides pending approvals, questions, failed tools, or errors in zen mode and strips non-streaming thoughts from failed groups', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'deploy', 1_000)),
        itemOf(assistantMsg('narration', 'Running deploy...')),
        itemOf(
          toolGroupMsg(
            'tg-fail',
            [
              toolCall('ok-1', { status: 'completed' }),
              toolCall('fail-1', { status: 'failed' }),
              toolCall('approve-1', { status: 'pending', toolName: 'shell' }),
              toolCall('ask-1', {
                status: 'completed',
                toolName: 'ask_user_question',
                rawOutput: { answers: { env: 'staging' } },
              }),
            ],
            {
              thoughts: [
                { id: 't1', content: 'hidden thought', isStreaming: false },
              ],
            },
          ),
        ),
        itemOf(
          systemMsg('err-1', 'Deploy failed', {
            variant: 'error',
            source: 'turn_error',
          }),
        ),
        itemOf(assistantMsg('final', 'Deployment aborted due to error.')),
      ];

      const out = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: false,
        pendingApprovalCallId: 'approve-1',
      });

      expect(itemSummary(out)).toEqual([
        'user:u1',
        'tg:tg-fail[fail-1:failed,approve-1:pending,ask-1:completed]',
        'system:err-1',
        'assistant:final',
      ]);
      const tg = out[1];
      expect(
        tg?.type === 'message' &&
          tg.message.role === 'tool_group' &&
          tg.message.thoughts,
      ).toBeUndefined();
    });

    it('retains contiguous final-answer segments split by passive background_task_completed markers', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'summarize', 1_000)),
        itemOf(assistantMsg('narration', 'Reading...')),
        itemOf(toolGroupMsg('tg1', [toolCall('c1', { status: 'completed' })])),
        itemOf(assistantMsg('final-part-1', 'First half of final answer')),
        itemOf(
          systemMsg('bg-done', 'Background shell finished', {
            source: 'background_task_completed',
          }),
        ),
        itemOf(assistantMsg('final-part-2', 'Second half of final answer')),
      ];

      const out = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: false,
      });

      expect(itemSummary(out)).toEqual([
        'user:u1',
        'assistant:final-part-1',
        'assistant:final-part-2',
      ]);
    });
  });

  describe('locate reveal targets', () => {
    it('temporarily reveals hidden intermediate messages and specific callIds inside partially filtered tool groups', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'search test', 1_000)),
        itemOf(assistantMsg('narration', 'Hidden commentary hit')),
        itemOf(
          toolGroupMsg('tg-mixed', [
            toolCall('ok-target', { status: 'completed' }),
            toolCall('fail-kept', { status: 'failed' }),
          ]),
        ),
        itemOf(assistantMsg('final', 'Final reply')),
      ];

      const beforeReveal = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: false,
      });
      expect(
        isTargetFullyVisible(beforeReveal, { messageId: 'narration' }),
      ).toBe(false);
      expect(
        isTargetFullyVisible(beforeReveal, {
          messageId: 'tg-mixed',
          callId: 'ok-target',
        }),
      ).toBe(false);

      const afterReveal = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: false,
        revealedTargets: [
          { messageId: 'narration' },
          { messageId: 'tg-mixed', callId: 'ok-target' },
        ],
      });
      expect(itemSummary(afterReveal)).toEqual([
        'user:u1',
        'assistant:narration',
        'tg:tg-mixed[ok-target:completed,fail-kept:failed]',
        'assistant:final',
      ]);
      expect(
        isTargetFullyVisible(afterReveal, {
          messageId: 'tg-mixed',
          callId: 'ok-target',
        }),
      ).toBe(true);
    });
  });

  describe('edge cases', () => {
    it('tolerates runtime-undefined assistant content from daemon SSE streams without crashing', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'check', 1_000)),
        itemOf(assistantMsg('bad-content', undefined as unknown as string)),
        itemOf(toolGroupMsg('tg1', [toolCall('c1', { status: 'completed' })])),
        itemOf(assistantMsg('final', 'Done', { timestamp: 2_000 })),
      ];

      expect(() =>
        applyChatNoiseMode(source, {
          mode: 'zen',
          sourceItems: source,
          isResponding: false,
        }),
      ).not.toThrow();
      expect(
        itemSummary(
          applyChatNoiseMode(source, {
            mode: 'zen',
            sourceItems: source,
            isResponding: false,
          }),
        ),
      ).toEqual(['user:u1', 'assistant:final']);
      expect(() =>
        applyChatNoiseMode(source, {
          mode: 'hide-all',
          sourceItems: source,
          isResponding: true,
        }),
      ).not.toThrow();
    });

    it('still shows lightweight live indicator in zen and hide-all after an answered ask_user_question when follow-up tools run', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'setup', 1_000)),
        itemOf(
          toolGroupMsg('tg-answered', [
            toolCall('ask-done', {
              toolName: 'ask_user_question',
              status: 'completed',
              rawOutput: { answers: { mode: 'fast' } },
            }),
          ]),
        ),
        itemOf(
          toolGroupMsg('tg-run', [
            toolCall('run-1', { status: 'in_progress' }),
          ]),
        ),
      ];

      const zenOut = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: true,
        activeTurnStartedAt: 3_000,
      });
      expect(itemSummary(zenOut)).toEqual([
        'user:u1',
        'tg:tg-answered[ask-done:completed]',
        'tc:u1(h=0,live=true,tools=0)',
      ]);

      const hideAllOut = applyChatNoiseMode(source, {
        mode: 'hide-all',
        sourceItems: source,
        isResponding: true,
        activeTurnStartedAt: 3_000,
      });
      expect(itemSummary(hideAllOut)).toEqual([
        'user:u1',
        'tg:tg-answered[ask-done:completed]',
        'tc:u1(h=0,live=true,tools=0)',
      ]);
    });

    it('keeps non-zero hiddenCount on a collapsed turn when a mixed tool group surfaces a failure while a running tool remains folded', () => {
      const mixedGroup = itemOf(
        toolGroupMsg('tg-mixed', [
          toolCall('run-1', { status: 'in_progress' }),
          toolCall('fail-1', { status: 'failed' }),
        ]),
      );
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'check', 1_000)),
        mixedGroup,
        itemOf(assistantMsg('a1', 'partial result')),
      ];
      const collapsed: DisplayItem[] = [
        source[0]!,
        {
          type: 'turn_collapse',
          key: 'tc:u1',
          tools: [
            toolCall('run-1', { status: 'in_progress' }),
            toolCall('fail-1', { status: 'failed' }),
          ],
          turnCollapse: {
            turnId: 'u1',
            collapsed: true,
            hiddenCount: 1,
          },
        },
        source[2]!,
      ];

      const out = applyChatNoiseMode(collapsed, {
        mode: 'hide-successful',
        sourceItems: source,
        isResponding: true,
      });

      expect(itemSummary(out)).toEqual([
        'user:u1',
        'tc:u1(h=1,live=false,tools=2)',
        'tg:tg-mixed[fail-1:failed]',
        'assistant:a1',
      ]);
    });

    it('does not show a synthetic live indicator when a completed turn already has a final answer and only a non-blocking background tool is still running', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'run background build', 1_000)),
        itemOf(assistantMsg('narration', 'Starting build in background...')),
        itemOf(
          toolGroupMsg('tg-bg', [
            toolCall('bg-1', {
              toolName: 'shell',
              status: 'in_progress',
              args: { is_background: true },
            }),
            toolCall('bg-agent', {
              toolName: 'agent',
              status: 'in_progress',
              executionMode: 'background',
            }),
          ]),
        ),
        itemOf(assistantMsg('final', 'Build is running in the background.')),
      ];

      const zenOut = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: false,
      });
      expect(itemSummary(zenOut)).toEqual(['user:u1', 'assistant:final']);

      const hideAllOut = applyChatNoiseMode(source, {
        mode: 'hide-all',
        sourceItems: source,
        isResponding: false,
      });
      expect(itemSummary(hideAllOut)).toEqual([
        'user:u1',
        'assistant:narration',
        'assistant:final',
      ]);
    });

    it('retains workspace agent direct replies in zen mode via agentMessage metadata', () => {
      const agentReplyMeta = {
        kind: 'agent_message',
      } as unknown as NonNullable<
        Extract<Message, { role: 'assistant' }>['agentMessage']
      >;
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'check', 1_000)),
        itemOf(assistantMsg('narration', 'Delegating to workspace agent')),
        itemOf(toolGroupMsg('tg1', [toolCall('c1', { status: 'completed' })])),
        itemOf(
          assistantMsg('agent-reply', 'Workspace agent finished review.', {
            agentMessage: agentReplyMeta,
          }),
        ),
        itemOf(assistantMsg('final', 'All checks passed.')),
      ];

      const zenOut = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: false,
      });
      expect(itemSummary(zenOut)).toEqual([
        'user:u1',
        'assistant:agent-reply',
        'assistant:final',
      ]);
    });

    it('treats a trailing turn with an in-progress tool as active even when isResponding is false (e.g. post-replay reconnect)', () => {
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'run checks', 1_000)),
        itemOf(assistantMsg('narration', 'Running integration suite...')),
        itemOf(
          toolGroupMsg('tg-run', [
            toolCall('ok-1', { status: 'completed' }),
            toolCall('fail-1', { status: 'failed', toolName: 'shell' }),
            toolCall('run-1', { status: 'in_progress', toolName: 'shell' }),
          ]),
        ),
      ];

      const zenOut = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: false,
        activeTurnStartedAt: 4_000,
      });
      expect(itemSummary(zenOut)).toEqual([
        'user:u1',
        'tg:tg-run[fail-1:failed]',
        'tc:u1(h=0,live=true,tools=0)',
      ]);

      const hideAllOut = applyChatNoiseMode(source, {
        mode: 'hide-all',
        sourceItems: source,
        isResponding: false,
        activeTurnStartedAt: 4_000,
      });
      expect(itemSummary(hideAllOut)).toEqual([
        'user:u1',
        'assistant:narration',
        'tg:tg-run[fail-1:failed]',
        'tc:u1(h=0,live=true,tools=0)',
      ]);
    });

    it('preserves mid-turn chart assistant rows in zen mode and excludes them from hiddenCount in hide-all mode', () => {
      const chartContent =
        '```markdown-chart\n{"version":1,"renderer":"echarts","spec":{}}\n```';
      const source: DisplayItem[] = [
        itemOf(userMsg('u1', 'plot sales', 1_000)),
        itemOf(assistantMsg('plain', 'Querying database...')),
        itemOf(assistantMsg('chart', chartContent)),
        itemOf(toolGroupMsg('tg-1', [toolCall('c1', { status: 'completed' })])),
        itemOf(assistantMsg('final', 'See the chart above.')),
      ];

      const collapsed = applyTurnCollapse(source, {
        overrides: new Map(),
        isResponding: false,
        enabled: true,
      });
      const hideAllOut = applyChatNoiseMode(collapsed, {
        mode: 'hide-all',
        sourceItems: source,
        isResponding: false,
      });
      expect(itemSummary(hideAllOut)).toEqual([
        'user:u1',
        'tc:u1(h=1,live=false,tools=1)',
        'assistant:chart',
        'assistant:final',
      ]);

      const zenOut = applyChatNoiseMode(source, {
        mode: 'zen',
        sourceItems: source,
        isResponding: false,
      });
      expect(itemSummary(zenOut)).toEqual([
        'user:u1',
        'assistant:chart',
        'assistant:final',
      ]);
    });
  });
});
