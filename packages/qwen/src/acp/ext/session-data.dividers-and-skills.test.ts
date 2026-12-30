/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  projectHarnessTranscript,
  type ProjectedChatRecord,
} from '@qwen-code/acp-protocol/transcript/index.js';
import { describe, expect, it } from 'vitest';
import { projectRecordsToSessionUpdates } from './session-data.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';

describe('session-data divider and skill metadata projection', () => {
  it('projects chat_compression, model_change, and reasoning_effort_change dividers from Harness transcripts', () => {
    const projected = projectHarnessTranscript([
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:00.000Z'),
      },
      {
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        isSidechain: false,
        userType: 'external',
        cwd: '/repo',
        sessionId: SESSION_ID,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:01.000Z',
        message: { role: 'user', content: 'hi' },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'u-1',
        isSidechain: false,
        userType: 'external',
        cwd: '/repo',
        sessionId: SESSION_ID,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: {
          id: 'msg-1',
          role: 'assistant',
          model: 'model-a',
          content: [{ type: 'text', text: 'hello' }],
        },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-1',
        parentUuid: null,
        logicalParentUuid: 'a-1',
        isSidechain: false,
        userType: 'external',
        cwd: '/repo',
        sessionId: SESSION_ID,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:03.000Z',
        compactMetadata: {
          trigger: 'manual',
          preTokens: 32_000,
          postTokens: 8_400,
        },
      },
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-b',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:04.000Z'),
      },
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-b',
        reasoningEffort: 'high',
        timestamp: Date.parse('2026-04-01T10:00:05.000Z'),
      },
    ]);

    const updates = projectRecordsToSessionUpdates(projected.records, {
      finalizeDangling: true,
    });

    const compression = updates.find(
      (u) => u._meta?.['source'] === 'chat_compression',
    );
    expect(compression).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Context compressed (32000 -> 8400).' },
      _meta: {
        [META_KEYS.discreteMessage]: true,
        source: 'chat_compression',
        contextCompression: {
          phase: 'done',
          originalTokenCount: 32_000,
          newTokenCount: 8_400,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: false,
        },
      },
    });

    const modelChange = updates.find(
      (u) => u._meta?.['source'] === 'model_change',
    );
    expect(modelChange).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Model switched: model-b' },
      _meta: {
        [META_KEYS.discreteMessage]: true,
        source: 'model_change',
        modelChange: {
          previousModelId: 'model-a',
          modelId: 'model-b',
        },
      },
    });

    const effortChange = updates.find(
      (u) => u._meta?.['source'] === 'reasoning_effort_change',
    );
    expect(effortChange).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Thinking Effort: medium → high' },
      _meta: {
        [META_KEYS.discreteMessage]: true,
        source: 'reasoning_effort_change',
        reasoningEffortChange: {
          previous: 'medium',
          next: 'high',
        },
      },
    });
  });

  it('forwards manual and auto/deferred skillActivation metadata in replayed updates', () => {
    const records: ProjectedChatRecord[] = [
      {
        uuid: 'u-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: '2026-04-01T10:00:01.000Z',
        type: 'user',
        cwd: '/repo',
        version: '1.0.0',
        daemonPromptId: 'prompt-1',
        message: {
          role: 'user',
          parts: [
            {
              text: '<command-message>probe</command-message>\n<command-name>/probe</command-name>\n<command-args>sample</command-args>',
            },
          ],
        },
        systemPayload: {
          skillActivation: {
            trigger: 'manual',
            source: 'project',
            path: '/should-not-leak',
          },
        },
      },
      {
        uuid: 'a-1',
        parentUuid: 'u-1',
        sessionId: SESSION_ID,
        timestamp: '2026-04-01T10:00:02.000Z',
        type: 'assistant',
        cwd: '/repo',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'c1',
                name: 'Skill',
                args: { skill: 'probe', args: 'run' },
              },
            },
            {
              functionCall: {
                id: 'c2',
                name: 'tool_call',
                args: {
                  name: 'Skill',
                  arguments: { skill: 'probe' },
                },
              },
            },
            {
              functionCall: {
                id: 'c3',
                name: 'Skill',
                args: { query: 'probe' },
              },
            },
          ],
        },
      },
    ];

    const updates = projectRecordsToSessionUpdates(records, {
      finalizeDangling: false,
    });

    const userUpdate = updates.find(
      (u) => u.sessionUpdate === 'user_message_chunk',
    );
    expect(userUpdate).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '/probe sample' },
    });
    expect(userUpdate?._meta).toMatchObject({
      promptId: 'prompt-1',
      skillActivation: { trigger: 'manual', source: 'project' },
    });
    expect(
      (userUpdate?._meta?.['skillActivation'] as Record<string, unknown>)?.[
        'path'
      ],
    ).toBeUndefined();

    const toolCalls = updates.filter((u) => u.sessionUpdate === 'tool_call');
    expect(toolCalls).toHaveLength(3);
    expect(toolCalls[0]?._meta).toMatchObject({
      toolName: 'Skill',
      skillActivation: { trigger: 'auto' },
    });
    expect(toolCalls[1]?._meta).toMatchObject({
      toolName: 'tool_call',
      skillActivation: { trigger: 'auto' },
    });
    expect(toolCalls[2]?._meta).not.toHaveProperty('skillActivation');
  });

  it('preserves plain multiline user prompts that mention <command-name> in prose', () => {
    const prompt =
      'Why does `<command-name>/probe</command-name>` appear in logs?\n  Line 2 stays indented.';
    const records: ProjectedChatRecord[] = [
      {
        uuid: 'u-prose',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: '2026-04-01T10:00:01.000Z',
        type: 'user',
        cwd: '/repo',
        version: '1.0.0',
        daemonPromptId: 'prompt-prose',
        message: {
          role: 'user',
          parts: [{ text: prompt }],
        },
      },
    ];

    const updates = projectRecordsToSessionUpdates(records, {
      finalizeDangling: false,
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: prompt },
    });
  });
});
