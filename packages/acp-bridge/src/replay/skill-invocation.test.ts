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
