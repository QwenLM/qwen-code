/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { it, expect } from 'vitest';
import type { ConversationRecord } from '@qwen-code/qwen-code-core';
import { buildResumedHistoryItems } from './resumeHistoryUtils.js';
import { transcriptToEvents } from '../opentui/transcript-adapter.js';

it('restores the skill once and keeps identical legacy input untagged', () => {
  const skillActivation = { trigger: 'manual', source: 'user' };
  const text = '/probe sample';
  const args = { skill: 'probe' };
  const functionCall = { id: 'c1', name: 'skill', args };
  const messages = [
    {
      type: 'system',
      subtype: 'slash_command',
      systemPayload: {
        phase: 'invocation',
        rawCommand: text,
        hiddenInvocation: true,
      },
    },
    {
      type: 'user',
      promptId: 'p1',
      message: { role: 'user', parts: [{ text: 'instructions' }] },
      systemPayload: { displayText: text, hookContext: '', skillActivation },
    },
    {
      type: 'assistant',
      message: { role: 'model', parts: [{ functionCall }] },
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
  const manual = { type: 'user', text, promptId: 'p1', skillActivation };
  expect(items).toMatchObject([
    manual,
    {
      type: 'tool_group',
      tools: [{ callId: 'c1', args, skillActivation: { trigger: 'auto' } }],
    },
    { type: 'user', text, promptId: 'p2' },
  ]);
  expect(items[2]).not.toHaveProperty('skillActivation');
  const events = transcriptToEvents(
    messages.map((m) => JSON.stringify(m)).join('\n'),
  );
  expect(events.filter((e) => e.type === 'user')).toEqual([
    manual,
    { type: 'user', text },
  ]);
  expect(events.filter((e) => e.type === 'tool-start')).toMatchObject([
    { id: 'c1', skillActivation: { trigger: 'auto' } },
  ]);
});
