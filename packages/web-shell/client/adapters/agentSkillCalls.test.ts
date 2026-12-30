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
} from '@qwen-code/sdk/daemon';
import { projectMainTranscriptEventsForTesting } from '../daemon/session/DaemonSessionProvider.js';
import { agentSkillCalls } from './agentSkillCalls.js';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages.js';

function project(sessionId: string, updates: object[], full = false) {
  const events = updates.flatMap((update) =>
    normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: { sessionId, update },
    }),
  );
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState({ retainSubagentBlocks: full }),
    full ? events : projectMainTranscriptEventsForTesting(events),
  );
  return transcriptBlocksToDaemonMessages(state.blocks).flatMap((message) =>
    message.role === 'tool_group' ? message.tools : [],
  );
}

const agent = (toolCallId: string) => ({
  sessionUpdate: 'tool_call',
  toolCallId,
  _meta: { toolName: 'agent' },
});
const child = (
  parentToolCallId: string,
  toolCallId: string,
  skill: string,
) => ({
  sessionUpdate: 'tool_call',
  toolCallId,
  rawInput: { skill },
  _meta: {
    parentToolCallId,
    toolName: 'skill',
    skillActivation: { trigger: 'auto' },
  },
});
const result = (skillCalls: unknown[]) => ({
  sessionUpdate: 'tool_call_update',
  toolCallId: 'a',
  status: 'completed',
  _meta: { toolName: 'agent' },
  rawOutput: { type: 'task_execution', status: 'completed', skillCalls },
});

it('scopes interleaved live requests to their own parent and merges replay by child ID', () => {
  const one = { callId: 'one', skill: 'probe' };
  const [a, b] = project(
    'first',
    [
      agent('a'),
      agent('b'),
      child('a', 'one', 'probe'),
      child('b', 'two', 'other'),
      child('a', 'three', 'probe'),
      child('a', 'one', 'probe'),
      result([one]),
    ],
    true,
  );
  expect(agentSkillCalls(a!)).toEqual([
    one,
    { callId: 'three', skill: 'probe' },
  ]);
  expect(agentSkillCalls(b!)).toEqual([{ callId: 'two', skill: 'other' }]);
  expect(
    agentSkillCalls({ ...a!, rawOutput: undefined, subTools: b!.subTools }),
  ).toEqual([]);
});

it('does not overwrite a sibling Agent when providers reuse child IDs', () => {
  const [a, b] = project(
    's',
    [
      agent('a'),
      agent('b'),
      child('a', 'shared', 'first'),
      child('b', 'shared', 'second'),
      child('a', 'shared', 'first'),
      {
        ...child('a', 'shared', 'unowned'),
        _meta: {
          toolName: 'skill',
          subagentType: 'explore',
          skillActivation: { trigger: 'auto' },
        },
      },
    ],
    true,
  );
  expect(agentSkillCalls(a!)).toEqual([{ callId: 'shared', skill: 'first' }]);
  expect(agentSkillCalls(b!)).toEqual([{ callId: 'shared', skill: 'second' }]);
});

it('keeps only bounded invocation facts across summary reloads and session changes', () => {
  const one = { callId: 'one', skill: 'probe' };
  const update = result([
    { ...one, args: 'private' },
    one,
    null,
    { callId: 'a', skill: 'self' },
    { callId: 'bad', skill: '/path' },
    { callId: 'k', skill: 'sk-private' },
  ]);
  const [a] = project('first', [agent('a'), update, update]);
  expect(agentSkillCalls(a!)).toEqual([one]);
  expect(a!.rawOutput).toMatchObject({ skillCalls: [one] });
  expect(JSON.stringify(a!.rawOutput)).not.toContain('private');
  const [other] = project('second', [
    agent('a'),
    result([{ ...one, skill: 'other' }]),
  ]);
  expect(agentSkillCalls(other!)).toEqual([{ ...one, skill: 'other' }]);
  expect(agentSkillCalls(a!)).toEqual([one]);
});

it('ignores unmarked, query, conflicting, legacy name-only and non-Agent evidence', () => {
  const call = child('a', 'one', 'probe');
  const [a] = project(
    's',
    [
      agent('a'),
      { ...call, rawInput: { skill: 'probe', query: 'q' } },
      {
        ...child('a', 'two', 'other'),
        _meta: { toolName: 'skill', parentToolCallId: 'a' },
      },
    ],
    true,
  );
  expect(agentSkillCalls(a!)).toEqual([]);
  const rawOutput = {
    type: 'task_execution',
    skills: ['probe'],
    toolCalls: [{ name: 'skill', callId: 'one' }],
  };
  expect(agentSkillCalls({ ...a!, rawOutput })).toEqual([]);
  const one = { callId: 'one', skill: 'probe' };
  expect(
    agentSkillCalls({
      ...a!,
      rawOutput: {
        ...rawOutput,
        skillCalls: [one, { ...one, skill: 'other' }, one],
      },
    }),
  ).toEqual([]);
  expect(
    agentSkillCalls({
      ...a!,
      toolName: 'workflow',
      rawOutput: { ...rawOutput, skillCalls: [one] },
    }),
  ).toEqual([]);
});
