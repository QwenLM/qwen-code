/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it } from 'vitest';
import type { Message } from '../adapters/types';
import { applyTurnCollapse, groupParallelAgents } from './MessageList';

it.each(['teammate', 'shell'] as const)(
  'collapses tool steps while preserving conversation boundaries for %s turns',
  (kind) => {
    const messages: Message[] = [
      { id: 'u', role: 'user', content: 'Check both tasks.' },
      { id: 'ack', role: 'assistant', content: 'Started.' },
    ];
    for (const id of ['first', 'second']) {
      messages.push(
        {
          id,
          role: 'system',
          variant: 'info',
          source: 'background_notification_turn_started',
          content: id,
          backgroundTurn: { kind, turnId: id, taskId: id, startedAt: 100 },
        },
        {
          id: 'tool-' + id,
          role: 'tool_group',
          tools: [
            {
              callId: id,
              toolName: 'read_file',
              status: 'completed',
              args: {},
            },
          ],
        },
        { id: 'reply-' + id, role: 'assistant', content: 'Done.' },
      );
    }
    const rows = applyTurnCollapse(groupParallelAgents(messages), {
      enabled: true,
      overrides: new Map(),
      isResponding: false,
      pendingApprovalCallId: null,
    });
    expect(
      rows.map((row) => (row.type === 'message' ? row.message.id : row.key)),
    ).toEqual(
      kind === 'teammate'
        ? ['u', 'tc-u', 'ack', 'first', 'reply-first', 'second', 'reply-second']
        : ['u', 'tc-u', 'reply-second'],
    );
  },
);
