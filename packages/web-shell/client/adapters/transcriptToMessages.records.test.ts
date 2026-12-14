/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages';

const block = (value: Record<string, unknown>) =>
  value as unknown as DaemonTranscriptBlock;

describe('per-tool records identity', () => {
  it('unions the approval and tool blocks of the own call, not sub-agent blocks', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        block({
          id: 'perm-b',
          kind: 'permission',
          requestId: 'req-1',
          toolCallId: 'call_1',
          resolved: 'approved',
          title: 'ReadFile',
          options: [],
          preview: {},
          toolCall: {
            id: 'call_1',
            kind: 'read_file',
            name: 'read_file',
            args: { file_path: 'note.txt' },
          },
          sourceRecordIds: ['perm-1'],
        }),
        block({
          id: 'tool-b',
          kind: 'tool',
          toolCallId: 'call_1',
          title: 'ReadFile',
          status: 'completed',
          preview: {},
          sourceRecordIds: ['tool-1'],
        }),
        block({
          id: 'child-b',
          kind: 'tool',
          toolCallId: 'child-call',
          parentToolCallId: 'call_1',
          title: 'Child',
          status: 'completed',
          preview: {},
          sourceRecordIds: ['child-1'],
        }),
      ],
      { includeSourceIdentity: true },
    );
    const group = messages.find((message) => message.role === 'tool_group');
    const tool = group?.tools[0];
    expect(tool?.callId).toBe('call_1');
    expect(tool?.sourceRecordIds).toEqual(['perm-1', 'tool-1']);
    // Sub-nodes carry their own call's records so nested locate can read them.
    expect(tool?.subTools?.[0]?.sourceRecordIds).toEqual(['child-1']);
  });

  it('stamps records from the own-call tool block', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        block({
          id: 'tool-b',
          kind: 'tool',
          toolCallId: 'call_1',
          title: 'ReadFile',
          status: 'completed',
          preview: {},
          sourceRecordIds: ['tool-1'],
        }),
      ],
      { includeSourceIdentity: true },
    );
    const group = messages.find((message) => message.role === 'tool_group');
    expect(group?.tools[0]?.sourceRecordIds).toEqual(['tool-1']);
  });
});
