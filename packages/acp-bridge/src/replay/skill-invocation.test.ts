/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { it, expect } from 'vitest';
import {
  createTranscriptReplayMachine,
  createTranscriptToolCallStartUpdate,
} from './transcript-replay.js';

it('projects only recorded manual fields without tagging identical old input', () => {
  const replay = createTranscriptReplayMachine();
  const message = { role: 'user', parts: [{ text: '/probe sample' }] };
  const skillActivation = { trigger: 'manual', source: 'project' };
  function project(uuid: string, systemPayload?: unknown) {
    const [emission] = replay.project({
      uuid,
      parentUuid: null,
      sessionId: 's',
      type: 'user',
      promptId: 'p1',
      message,
      systemPayload,
    });
    return emission.update._meta;
  }
  const saved = project('first', {
    skillActivation: { ...skillActivation, path: 'private' },
  });
  expect(saved?.['skillActivation']).toEqual(skillActivation);
  expect(saved?.['promptId']).toBe('p1');
  expect(project('old')).not.toHaveProperty('skillActivation');
  expect(
    project('bad', { skillActivation: { trigger: 'auto' } }),
  ).not.toHaveProperty('skillActivation');
});

it('prefers the daemon prompt ID when both prompt IDs are recorded', () => {
  const [emission] = createTranscriptReplayMachine().project({
    uuid: 'user-1',
    parentUuid: null,
    sessionId: 's',
    type: 'user',
    promptId: 'native-prompt',
    daemonPromptId: 'daemon-prompt',
    message: { role: 'user', parts: [{ text: '/probe sample' }] },
    systemPayload: {
      skillActivation: { trigger: 'manual', source: 'user' },
    },
  });
  expect(emission.update._meta).toMatchObject({
    promptId: 'daemon-prompt',
    skillActivation: { trigger: 'manual', source: 'user' },
  });
});

it('matches live and replay call identity without labelling skill discovery', () => {
  const args = { skill: 'probe', args: 'sample' };
  const live = createTranscriptToolCallStartUpdate({
    toolName: 'skill',
    callId: 'c1',
    args,
    metadata: { title: 'Skill', kind: 'other', locations: [] },
  });
  const [restored, query, mixed] = createTranscriptReplayMachine().project({
    uuid: 'assistant-1',
    parentUuid: null,
    sessionId: 's',
    type: 'assistant',
    message: {
      role: 'model',
      parts: [
        { functionCall: { name: 'skill', id: 'c1', args } },
        { functionCall: { name: 'skill', id: 'c2', args: { query: 'probe' } } },
        {
          functionCall: {
            name: 'skill',
            id: 'c3',
            args: { skill: 'probe', query: 'probe' },
          },
        },
      ],
    },
  });
  for (const update of [live, restored.update]) {
    expect(update).toMatchObject({ toolCallId: 'c1', rawInput: args });
    expect(update._meta?.['skillActivation']).toEqual({ trigger: 'auto' });
  }
  expect(query.update._meta).not.toHaveProperty('skillActivation');
  expect(mixed.update._meta).not.toHaveProperty('skillActivation');
});

it('recognizes one deferred skill call without rewriting the recorded input', () => {
  const args = { name: 'skill', arguments: { skill: 'probe', args: 'sample' } };
  const inputs = [
    args,
    { name: 'skill', arguments: { query: 'probe' } },
    { name: 'skill', arguments: { skill: 'probe', query: 'probe' } },
    { name: 'skill', arguments: { skill: ' ' } },
    { name: 'skill', arguments: null },
    { name: 'tool_call', arguments: args },
    { name: 'other', arguments: args.arguments },
  ];
  const [invocation, ...others] = createTranscriptReplayMachine().project({
    uuid: 'assistant',
    parentUuid: null,
    sessionId: 's',
    type: 'assistant',
    message: {
      role: 'model',
      parts: inputs.map((input, i) => ({
        functionCall: { name: 'tool_call', id: `c${i}`, args: input },
      })),
    },
  });
  expect(invocation.update).toMatchObject({
    toolCallId: 'c0',
    rawInput: args,
    _meta: { toolName: 'tool_call', skillActivation: { trigger: 'auto' } },
  });
  expect(others).toHaveLength(inputs.length - 1);
  for (const { update } of others) {
    expect(update._meta).not.toHaveProperty('skillActivation');
  }
});

it('matches deferred skill target names case-insensitively like the bridge', () => {
  const args = { name: 'Skill', arguments: { skill: 'probe' } };
  const [emission] = createTranscriptReplayMachine().project({
    uuid: 'assistant-case',
    parentUuid: null,
    sessionId: 's',
    type: 'assistant',
    message: {
      role: 'model',
      parts: [{ functionCall: { name: 'tool_call', id: 'c-case', args } }],
    },
  });
  expect(emission.update).toMatchObject({
    toolCallId: 'c-case',
    rawInput: args,
    _meta: { skillActivation: { trigger: 'auto' } },
  });
});
