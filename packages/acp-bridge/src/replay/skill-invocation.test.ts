/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { it, expect } from 'vitest';
import { summarizeReplay } from './replay-summary.js';
import {
  createTranscriptReplayMachine,
  createTranscriptToolCallStartUpdate,
  createTranscriptToolCallResultUpdate,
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

it('projects bounded Skill diagnostics identically live and from the transcript', () => {
  const skillActivation = {
    kind: 'loaded',
    source: 'project',
    warnings: ['MCP dependencies unavailable.', 'private'],
    path: 'private',
  };
  const params = {
    toolName: 'skill',
    callId: 'c1',
    success: true,
    skillActivation,
  };
  const live = createTranscriptToolCallResultUpdate(params);
  const [restored] = createTranscriptReplayMachine().project({
    uuid: 'r',
    sessionId: 's',
    parentUuid: null,
    type: 'tool_result',
    toolCallResult: { callId: 'c1', status: 'success', skillActivation },
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'skill',
            id: 'c1',
            response: { output: 'ok' },
          },
        },
      ],
    },
  });
  for (const update of [live, restored.update])
    expect(update._meta?.['skillActivation']).toEqual({
      kind: 'loaded',
      source: 'project',
      warning: 'mcp',
    });
  for (const override of [
    { toolName: 'other' },
    { success: false },
    { skillActivation: { kind: 'private' } },
  ])
    expect(
      createTranscriptToolCallResultUpdate({ ...params, ...override })._meta,
    ).not.toHaveProperty('skillActivation');
});

it('keeps Agent Skill IDs through compacted result replay without child arguments', () => {
  const skillCalls = [{ callId: 'child', skill: 'probe' }];
  const resultDisplay = {
    type: 'task_execution',
    status: 'completed',
    subagentName: 'general-purpose',
    skillCalls,
    toolCalls: [{ name: 'skill', callId: 'child', args: { args: 'private' } }],
  };
  const live = createTranscriptToolCallResultUpdate({
    toolName: 'agent',
    callId: 'parent',
    success: true,
    resultDisplay,
  });
  if (live.sessionUpdate !== 'tool_call_update') throw new Error('No result');
  expect(JSON.stringify(live)).not.toContain('private');
  const [restored] = createTranscriptReplayMachine().project({
    uuid: 'r',
    sessionId: 's',
    parentUuid: null,
    type: 'tool_result',
    toolCallResult: {
      callId: 'parent',
      status: 'success',
      resultDisplay: live.rawOutput,
    },
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'agent',
            id: 'parent',
            response: { output: 'done' },
          },
        },
      ],
    },
  });
  for (const update of [live, restored.update]) {
    const [summary] = summarizeReplay([
      { id: 1, v: 1, type: 'session_update', data: { sessionId: 's', update } },
    ]);
    expect(summary.data).toMatchObject({
      update: { toolCallId: 'parent', rawOutput: { skillCalls } },
    });
    expect(summary.data).not.toHaveProperty('update.rawOutput.toolCalls');
  }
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
