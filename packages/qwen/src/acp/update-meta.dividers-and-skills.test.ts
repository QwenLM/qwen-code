/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  SessionConfigOption,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { wrapConnectionWithUpdateMeta } from './update-meta.js';

const ID = '11111111-1111-4111-8111-11111111111a';

class FakeConnection {
  readonly updates: SessionNotification[] = [];

  async sessionUpdate(notification: SessionNotification): Promise<void> {
    this.updates.push(notification);
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
});

function setup() {
  const raw = new FakeConnection();
  const { connection, tracker } = wrapConnectionWithUpdateMeta(
    raw as unknown as AgentSideConnection,
  );
  cleanups.push(() => tracker.dispose());
  return { raw, connection, tracker };
}

function makeConfigOptions(
  modelId: string,
  effort?: string,
): SessionConfigOption[] {
  return [
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: modelId,
      options: [{ value: modelId, name: modelId }],
    },
    ...(effort
      ? [
          {
            type: 'select' as const,
            id: 'reasoning_effort',
            name: 'Reasoning effort',
            category: 'thought_level' as const,
            currentValue: effort,
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ]
      : []),
  ];
}

describe('UpdateMetaTracker dividers and skill invocation metadata', () => {
  it('emits discrete contextCompression metadata on compact_boundary and deduplicates by uuid', () => {
    const { raw, tracker } = setup();

    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-1',
        compact_metadata: {
          trigger: 'auto',
          pre_tokens: 48_000,
          post_tokens: 12_500,
        },
      },
    });
    // Duplicate uuid is ignored.
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-1',
        compact_metadata: {
          trigger: 'auto',
          pre_tokens: 48_000,
          post_tokens: 12_500,
        },
      },
    });
    // Missing post_tokens is ignored.
    tracker.onThreadEvent(ID, {
      kind: 'threadMessage',
      message: {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-2',
        compact_metadata: {
          trigger: 'manual',
          pre_tokens: 10_000,
        },
      },
    });

    expect(raw.updates).toHaveLength(1);
    expect(raw.updates[0]).toEqual({
      sessionId: ID,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'Context compressed (48000 -> 12500).',
        },
        _meta: {
          [META_KEYS.discreteMessage]: true,
          source: 'chat_compression',
          contextCompression: {
            phase: 'done',
            originalTokenCount: 48_000,
            newTokenCount: 12_500,
            originalTokenCountIsEstimated: false,
            newTokenCountIsEstimated: false,
          },
        },
      },
    });
  });

  it('attaches qwenReasoningEffortChange on out-of-band config_option_update for same model only', async () => {
    const { raw, connection, tracker } = setup();

    tracker.rememberAdvertisedConfig(
      ID,
      makeConfigOptions('model-a', 'medium'),
    );

    // Same model, effort changed -> attach qwenReasoningEffortChange.
    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: makeConfigOptions('model-a', 'high'),
      },
    });

    // Model switched -> do NOT attach qwenReasoningEffortChange on the model switch frame.
    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: makeConfigOptions('model-b', 'low'),
      },
    });

    expect(raw.updates).toHaveLength(2);
    expect(raw.updates[0]?.update._meta).toEqual({
      qwenReasoningEffortChange: { previous: 'medium', next: 'high' },
    });
    expect(raw.updates[1]?.update._meta).toBeUndefined();
  });

  it('attaches skillActivation for Skill and deferred tool_call envelopes while skipping discovery queries', async () => {
    const { raw, connection } = setup();

    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        title: 'Skill',
        status: 'pending',
        rawInput: { skill: 'probe', args: 'sample' },
        _meta: { toolName: 'Skill' },
      },
    });

    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'c2',
        title: 'tool_call',
        status: 'pending',
        rawInput: {
          name: 'Skill',
          arguments: { skill: 'probe', args: 'deferred' },
        },
        _meta: { toolName: 'tool_call' },
      },
    });

    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'c3',
        title: 'Skill',
        status: 'pending',
        rawInput: { query: 'probe' },
        _meta: { toolName: 'Skill' },
      },
    });

    await connection.sessionUpdate({
      sessionId: ID,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'c4',
        title: 'Skill',
        status: 'pending',
        rawInput: { skill: 'probe', query: 'probe' },
        _meta: { toolName: 'Skill' },
      },
    });

    expect(raw.updates[0]?.update._meta).toMatchObject({
      toolName: 'Skill',
      skillActivation: { trigger: 'auto' },
    });
    expect(raw.updates[1]?.update._meta).toMatchObject({
      toolName: 'tool_call',
      skillActivation: { trigger: 'auto' },
    });
    expect(raw.updates[2]?.update._meta).not.toHaveProperty('skillActivation');
    expect(raw.updates[3]?.update._meta).not.toHaveProperty('skillActivation');
  });
});
