/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { it, expect } from 'vitest';
import type { ConversationRecord } from '@qwen-code/qwen-code-core';
import { buildResumedHistoryItems } from './resumeHistoryUtils.js';
import { transcribeSession } from '../opentui/transcript-adapter.js';
import { isRewindableUserTurn } from './historyMapping.js';
import { rewindableTurns } from '../opentui/session-rewind-model.js';

it('restores the skill once and keeps identical legacy input untagged', () => {
  const skillActivation = { trigger: 'manual', source: 'user' };
  const text = '/probe sample';
  const args = { skill: 'probe' };
  const functionCall = { id: 'c1', name: 'skill', args };
  const deferred = {
    id: 'c2',
    name: 'tool_call',
    args: { name: 'skill', arguments: args },
  };
  const invocation = {
    type: 'system',
    subtype: 'slash_command',
    systemPayload: {
      phase: 'invocation',
      rawCommand: text,
      hiddenInvocation: false,
      sentToModel: false,
    },
  };
  const messages = [
    { ...invocation, promptId: 'interrupted' },
    { ...invocation, promptId: 'p1' },
    {
      type: 'user',
      promptId: 'p1',
      message: { role: 'user', parts: [{ text: 'instructions' }] },
      systemPayload: { displayText: text, hookContext: '', skillActivation },
    },
    {
      type: 'assistant',
      message: {
        role: 'model',
        parts: [{ functionCall }, { functionCall: deferred }],
      },
    },
    {
      type: 'user',
      promptId: 'p2',
      message: { role: 'user', parts: [{ text }] },
    },
  ];
  const items = buildResumedHistoryItems(
    { conversation: { messages } as unknown as ConversationRecord },
    null,
  );
  const manual = {
    type: 'user',
    text,
    promptId: 'p1',
    skillActivation,
    sentToModel: true,
  };
  expect(items.filter(isRewindableUserTurn)).toMatchObject([manual]);
  expect(items).toMatchObject([
    { type: 'user', text, sentToModel: false },
    manual,
    {
      type: 'tool_group',
      tools: [
        { callId: 'c1', args, skillActivation: { trigger: 'auto' } },
        {
          callId: 'c2',
          args: deferred.args,
          skillActivation: { trigger: 'auto' },
        },
      ],
    },
    { type: 'user', text, promptId: 'p2' },
  ]);
  expect(items[3]).not.toHaveProperty('skillActivation');
  const { events, prompts } = transcribeSession(
    messages.map((m) => JSON.stringify(m)).join('\n'),
  );
  const users = events.filter((e) => e.type === 'user');
  expect(prompts).toEqual([text, text, text]);
  expect(users).toEqual([
    { type: 'user', text },
    manual,
    { type: 'user', text },
  ]);
  expect(
    rewindableTurns(users.map((row, i) => ({ ...row, id: String(i) }))),
  ).toMatchObject([manual]);
  expect(events.filter((e) => e.type === 'tool-start')).toMatchObject([
    { id: 'c1', skillActivation: { trigger: 'auto' } },
    { id: 'c2', tool: 'tool_call', skillActivation: { trigger: 'auto' } },
  ]);
});
