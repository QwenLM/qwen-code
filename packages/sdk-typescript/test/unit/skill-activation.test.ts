/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '../../src/daemon/ui/index.js';

function events(update: Record<string, unknown>) {
  return normalizeDaemonEvent({
    v: 1,
    type: 'session_update',
    data: { update },
  });
}

it('joins the auto marker and safe terminal diagnostics on the same call', () => {
  const blocks = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
    ...events({
      sessionUpdate: 'tool_call',
      toolCallId: 'c',
      title: 'Skill',
      status: 'pending',
      _meta: { toolName: 'skill', skillActivation: { trigger: 'auto' } },
    }),
    ...events({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c',
      status: 'completed',
      _meta: {
        toolName: 'skill',
        skillActivation: {
          kind: 'reused',
          source: 'project',
          warning: 'mcp',
          path: 'private',
        },
      },
    }),
  ]).blocks;
  expect(blocks).toHaveLength(1);
  expect(blocks[0]).toMatchObject({
    kind: 'tool',
    skillActivation: {
      kind: 'reused',
      trigger: 'auto',
      source: 'project',
      warning: 'mcp',
    },
  });
  expect(JSON.stringify(blocks)).not.toContain('private');
});

it('attaches a manual activation only to its own existing user input', () => {
  const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
    ...events({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '/demo' },
      _meta: { promptId: 'p' },
    }),
  ]);
  const mark = (promptId: string) =>
    events({
      sessionUpdate: 'session_info_update',
      _meta: {
        promptId,
        skillActivation: { trigger: 'manual', source: 'private' },
      },
    });
  expect(reduceDaemonTranscriptEvents(state, mark('other')).blocks).toEqual(
    state.blocks,
  );
  const next = reduceDaemonTranscriptEvents(state, mark('p'));
  expect(next.blocks).toHaveLength(1);
  expect(next.blocks[0]).toMatchObject({
    kind: 'user',
    text: '/demo',
    meta: { skillActivation: { trigger: 'manual' } },
  });
  expect(JSON.stringify(next.blocks)).not.toContain('private');
  expect(state.blocks[0]).not.toHaveProperty('meta.skillActivation');
});
