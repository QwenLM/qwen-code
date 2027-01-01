/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { projectHarnessTranscript } from './index.js';

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

function makeUser(
  uuid: string,
  parentUuid: string | null,
  content: string,
  timestamp: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'user',
    uuid,
    parentUuid,
    isSidechain: false,
    userType: 'external',
    cwd: '/repo',
    sessionId: SESSION_ID,
    version: '1.0.0',
    timestamp,
    message: { role: 'user', content },
    ...extra,
  };
}

function makeAssistant(
  uuid: string,
  parentUuid: string,
  text: string,
  model: string,
  timestamp: string,
): Record<string, unknown> {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    isSidechain: false,
    userType: 'external',
    cwd: '/repo',
    sessionId: SESSION_ID,
    version: '1.0.0',
    timestamp,
    message: {
      id: `msg_${uuid}`,
      role: 'assistant',
      model,
      content: [{ type: 'text', text }],
    },
  };
}

describe('projectHarnessTranscript dividers and skill metadata', () => {
  it('projects chronological runtime-config transitions as session_model records while skipping initial snapshots and duplicates', () => {
    const entries: Array<Record<string, unknown>> = [
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:00.000Z'),
      },
      makeUser('u-1', null, 'hello', '2026-04-01T10:00:01.000Z'),
      makeAssistant('a-1', 'u-1', 'hi', 'model-a', '2026-04-01T10:00:02.000Z'),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'high',
        timestamp: Date.parse('2026-04-01T10:00:03.000Z'),
      },
      // Duplicate snapshot should be ignored.
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'high',
        timestamp: Date.parse('2026-04-01T10:00:04.000Z'),
      },
      makeUser('u-2', 'a-1', 'next', '2026-04-01T10:00:05.000Z'),
      makeAssistant('a-2', 'u-2', 'ok', 'model-a', '2026-04-01T10:00:06.000Z'),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-b',
        reasoningEffort: 'low',
        timestamp: 1e20,
      },
      // Duplicate emitted right after ModelChanged + ReasoningEffortChanged.
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-b',
        reasoningEffort: 'low',
        timestamp: Date.parse('2026-04-01T10:00:08.000Z'),
      },
    ];

    const projected = projectHarnessTranscript(entries);
    expect(
      projected.records.map((r) => ({
        type: r.type,
        subtype: r.subtype,
        uuid: r.uuid,
      })),
    ).toEqual([
      { type: 'user', subtype: undefined, uuid: 'u-1' },
      { type: 'assistant', subtype: undefined, uuid: 'a-1' },
      { type: 'system', subtype: 'session_model', uuid: 'runtime-config:3' },
      { type: 'user', subtype: undefined, uuid: 'u-2' },
      { type: 'assistant', subtype: undefined, uuid: 'a-2' },
      { type: 'system', subtype: 'session_model', uuid: 'runtime-config:7' },
    ]);

    expect(projected.records[2]?.systemPayload).toEqual({
      modelId: 'model-a',
      reasoningEffort: 'high',
      previousReasoningEffort: 'medium',
      nextReasoningEffort: 'high',
    });
    expect(projected.records[5]?.systemPayload).toEqual({
      modelId: 'model-b',
      previousModelId: 'model-a',
      reasoningEffort: 'low',
    });
    expect(Number.isFinite(Date.parse(projected.records[5]!.timestamp))).toBe(
      true,
    );
  });

  it('suppresses emission of runtime-config inside a rewound branch while keeping its model state tracked', () => {
    const entries: Array<Record<string, unknown>> = [
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:00.000Z'),
      },
      makeUser('u-1', null, 'turn 1', '2026-04-01T10:00:01.000Z'),
      makeAssistant(
        'a-1',
        'u-1',
        'reply 1',
        'model-a',
        '2026-04-01T10:00:02.000Z',
      ),
      makeUser('u-2', 'a-1', 'abandoned', '2026-04-01T10:00:03.000Z'),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-abandoned',
        reasoningEffort: 'max',
        timestamp: Date.parse('2026-04-01T10:00:04.000Z'),
      },
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: true,
        rewound: true,
        timestamp: Date.parse('2026-04-01T10:00:05.000Z'),
      },
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:06.000Z'),
      },
      makeUser('u-3', 'a-1', 'continued', '2026-04-01T10:00:07.000Z'),
    ];

    const projected = projectHarnessTranscript(entries);
    expect(projected.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'runtime-config:6',
      'u-3',
    ]);
    expect(
      projected.records
        .filter((r) => r.subtype === 'session_model')
        .map((r) => r.systemPayload),
    ).toEqual([
      {
        modelId: 'model-a',
        previousModelId: 'model-abandoned',
        reasoningEffort: 'medium',
      },
    ]);

    // When the session stays on the in-interval model after rewind, a later
    // switch carries the real previousModelId (model-b, not model-a).
    const stayOnSwitched: Array<Record<string, unknown>> = [
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        timestamp: Date.parse('2026-04-01T10:00:00.000Z'),
      },
      makeUser('u-1', null, 'turn 1', '2026-04-01T10:00:01.000Z'),
      makeAssistant(
        'a-1',
        'u-1',
        'reply 1',
        'model-a',
        '2026-04-01T10:00:02.000Z',
      ),
      makeUser('u-2', 'a-1', 'abandoned', '2026-04-01T10:00:03.000Z'),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-b',
        timestamp: Date.parse('2026-04-01T10:00:04.000Z'),
      },
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: true,
        rewound: true,
        timestamp: Date.parse('2026-04-01T10:00:05.000Z'),
      },
      makeUser('u-3', 'a-1', 'continued on b', '2026-04-01T10:00:06.000Z'),
      makeAssistant(
        'a-3',
        'u-3',
        'reply 3',
        'model-b',
        '2026-04-01T10:00:07.000Z',
      ),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-c',
        timestamp: Date.parse('2026-04-01T10:00:08.000Z'),
      },
    ];
    const stayProjected = projectHarnessTranscript(stayOnSwitched);
    expect(stayProjected.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'u-3',
      'a-3',
      'runtime-config:8',
    ]);
    expect(
      stayProjected.records
        .filter((r) => r.subtype === 'session_model')
        .map((r) => r.systemPayload),
    ).toEqual([{ modelId: 'model-c', previousModelId: 'model-b' }]);
  });

  it('does not let sidechain entries before a pre-abandonment config hide that config', () => {
    const entries: Array<Record<string, unknown>> = [
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        timestamp: Date.parse('2026-04-01T10:00:00.000Z'),
      },
      makeUser('u-1', null, 'turn 1', '2026-04-01T10:00:01.000Z'),
      makeAssistant(
        'a-1',
        'u-1',
        'reply 1',
        'model-a',
        '2026-04-01T10:00:02.000Z',
      ),
      makeUser('side-1', 'a-1', 'subagent', '2026-04-01T10:00:02.500Z', {
        isSidechain: true,
      }),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-b',
        timestamp: Date.parse('2026-04-01T10:00:03.000Z'),
      },
      makeUser('u-2', 'a-1', 'abandoned', '2026-04-01T10:00:04.000Z'),
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: true,
        rewound: true,
        timestamp: Date.parse('2026-04-01T10:00:05.000Z'),
      },
      makeUser('u-3', 'a-1', 'continued', '2026-04-01T10:00:06.000Z'),
    ];
    const projected = projectHarnessTranscript(entries);
    expect(projected.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'runtime-config:4',
      'u-3',
    ]);
  });

  it('keeps runtime-config written before an abandoned rewound prompt in effect', () => {
    const entries: Array<Record<string, unknown>> = [
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:00.000Z'),
      },
      makeUser('u-1', null, 'turn 1', '2026-04-01T10:00:01.000Z'),
      makeAssistant(
        'a-1',
        'u-1',
        'reply 1',
        'model-a',
        '2026-04-01T10:00:02.000Z',
      ),
      // Model switched before sending u-2, which is later rewound back to a-1.
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-b',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:03.000Z'),
      },
      makeUser('u-2', 'a-1', 'abandoned', '2026-04-01T10:00:04.000Z'),
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: true,
        rewound: true,
        timestamp: Date.parse('2026-04-01T10:00:05.000Z'),
      },
      makeUser(
        'u-3',
        'a-1',
        'continued on model-b',
        '2026-04-01T10:00:06.000Z',
      ),
      makeAssistant(
        'a-3',
        'u-3',
        'reply 3',
        'model-b',
        '2026-04-01T10:00:07.000Z',
      ),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:08.000Z'),
      },
    ];

    const projected = projectHarnessTranscript(entries);
    expect(projected.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'runtime-config:3',
      'u-3',
      'a-3',
      'runtime-config:8',
    ]);
    const modelRecords = projected.records.filter(
      (r) => r.subtype === 'session_model',
    );
    expect(modelRecords.map((r) => r.systemPayload)).toEqual([
      {
        modelId: 'model-b',
        previousModelId: 'model-a',
        reasoningEffort: 'medium',
      },
      {
        modelId: 'model-a',
        previousModelId: 'model-b',
        reasoningEffort: 'medium',
      },
    ]);
  });

  it('uses per-rewind intervals so a runtime-config between two rewinds stays in effect', () => {
    const entries: Array<Record<string, unknown>> = [
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:00.000Z'),
      },
      makeUser('u-1', null, 'turn 1', '2026-04-01T10:00:01.000Z'),
      makeAssistant(
        'a-1',
        'u-1',
        'reply 1',
        'model-a',
        '2026-04-01T10:00:02.000Z',
      ),
      makeUser('u-2', 'a-1', 'abandoned 1', '2026-04-01T10:00:03.000Z'),
      makeAssistant(
        'a-2',
        'u-2',
        'abandoned reply 1',
        'model-a',
        '2026-04-01T10:00:04.000Z',
      ),
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: true,
        rewound: true,
        timestamp: Date.parse('2026-04-01T10:00:05.000Z'),
      },
      // Model switch written between the first rewind and a second abandoned prompt.
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-b',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:06.000Z'),
      },
      makeUser('u-3', 'a-1', 'abandoned 2', '2026-04-01T10:00:07.000Z'),
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: true,
        rewound: true,
        timestamp: Date.parse('2026-04-01T10:00:08.000Z'),
      },
      makeUser('u-4', 'a-1', 'kept turn', '2026-04-01T10:00:09.000Z'),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-c',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:10.000Z'),
      },
    ];

    const projected = projectHarnessTranscript(entries);
    expect(projected.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'runtime-config:6',
      'u-4',
      'runtime-config:10',
    ]);
    expect(
      projected.records
        .filter((r) => r.subtype === 'session_model')
        .map((r) => r.systemPayload),
    ).toEqual([
      {
        modelId: 'model-b',
        previousModelId: 'model-a',
        reasoningEffort: 'medium',
      },
      {
        modelId: 'model-c',
        previousModelId: 'model-b',
        reasoningEffort: 'medium',
      },
    ]);
  });

  it('infers default effort transition only when effort is reset on the same model', () => {
    const entries: Array<Record<string, unknown>> = [
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'high',
        timestamp: Date.parse('2026-04-01T10:00:00.000Z'),
      },
      makeUser('u-1', null, 'hello', '2026-04-01T10:00:01.000Z'),
      makeAssistant('a-1', 'u-1', 'hi', 'model-a', '2026-04-01T10:00:02.000Z'),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: null,
        timestamp: Date.parse('2026-04-01T10:00:03.000Z'),
      },
      makeUser('u-2', 'a-1', 'hello 2', '2026-04-01T10:00:04.000Z'),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'low',
        timestamp: Date.parse('2026-04-01T10:00:05.000Z'),
      },
      // Switching to a model with reasoningEffort: null should emit model switch only.
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-non-reasoning',
        reasoningEffort: null,
        timestamp: Date.parse('2026-04-01T10:00:06.000Z'),
      },
    ];

    const projected = projectHarnessTranscript(entries);
    const modelRecords = projected.records.filter(
      (r) => r.subtype === 'session_model',
    );
    expect(modelRecords.map((r) => r.systemPayload)).toEqual([
      {
        modelId: 'model-a',
        previousReasoningEffort: 'high',
        nextReasoningEffort: 'default',
      },
      {
        modelId: 'model-a',
        reasoningEffort: 'low',
        nextReasoningEffort: 'low',
      },
      {
        modelId: 'model-non-reasoning',
        previousModelId: 'model-a',
      },
    ]);
  });

  it('attaches sanitized manual skillActivation from linked isMeta invokedSkill and strips private fields', () => {
    const entries: Array<Record<string, unknown>> = [
      makeUser(
        'u-1',
        null,
        '<command-name>/probe</command-name><command-args>sample</command-args>',
        '2026-04-01T10:00:01.000Z',
      ),
      {
        type: 'attachment',
        uuid: 'att-hook-1',
        parentUuid: 'u-1',
        isSidechain: false,
        userType: 'external',
        cwd: '/repo',
        sessionId: SESSION_ID,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:01.250Z',
        attachment: { type: 'system_context' },
      },
      makeUser(
        'u-1-meta',
        'att-hook-1',
        'Expanded skill body',
        '2026-04-01T10:00:01.500Z',
        {
          isMeta: true,
          invokedSkill: {
            name: 'probe',
            path: '/Users/alice/.qwen/skills/probe/SKILL.md',
          },
        },
      ),
      makeUser('u-2', 'u-1-meta', '/other arg', '2026-04-01T10:00:02.000Z', {
        systemPayload: {
          displayText: '/other arg',
          skillActivation: {
            trigger: 'manual',
            source: 'project',
            path: '/private/path',
          },
        },
      }),
      makeUser('u-3', 'u-2', 'plain prompt', '2026-04-01T10:00:03.000Z', {
        systemPayload: {
          skillActivation: { trigger: 'auto' },
        },
      }),
    ];

    const projected = projectHarnessTranscript(entries);
    expect(projected.records).toHaveLength(3);
    expect(projected.records[0]?.systemPayload).toEqual({
      skillActivation: { trigger: 'manual' },
    });
    expect(projected.records[1]?.systemPayload).toEqual({
      displayText: '/other arg',
      skillActivation: { trigger: 'manual', source: 'project' },
    });
    expect(projected.records[2]?.systemPayload).toBeUndefined();
  });

  it('preserves runtime-config transitions across routine active-leaf checkpoints and projects preservedSegment compact_boundary', () => {
    const entries: Array<Record<string, unknown>> = [
      makeUser('u-1', null, 'hello', '2026-04-01T10:00:01.000Z'),
      makeAssistant(
        'a-1',
        'u-1',
        'hi',
        'deepseek-v4.1-flash-1017',
        '2026-04-01T10:00:02.000Z',
      ),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
        reasoningEffort: null,
        timestamp: Date.parse('2026-04-01T10:00:03.000Z'),
      },
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: false,
        timestamp: Date.parse('2026-04-01T10:00:03.500Z'),
      },
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'qwencloud-token-plan/qwen3.8-flash',
        reasoningEffort: null,
        timestamp: Date.parse('2026-04-01T10:00:04.000Z'),
      },
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'qwencloud-token-plan/qwen3.8-flash',
        reasoningEffort: 'xhigh',
        timestamp: Date.parse('2026-04-01T10:00:05.000Z'),
      },
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: true,
        timestamp: Date.parse('2026-04-01T10:00:05.500Z'),
      },
      makeUser('u-2', 'a-1', 'after switch', '2026-04-01T10:00:06.000Z'),
      makeAssistant(
        'a-2',
        'u-2',
        'reply 2',
        'qwen3.8-flash',
        '2026-04-01T10:00:07.000Z',
      ),
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-preserved',
        parentUuid: null,
        logicalParentUuid: 'a-2',
        isSidechain: false,
        userType: 'external',
        cwd: '/repo',
        sessionId: SESSION_ID,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:08.000Z',
        compactMetadata: {
          trigger: 'manual',
          preTokens: 24_360,
          postTokens: 1_197,
        },
      },
      {
        type: 'attachment',
        uuid: 'att-tail',
        parentUuid: 'a-2',
        isSidechain: false,
        userType: 'external',
        cwd: '/repo',
        sessionId: SESSION_ID,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:09.000Z',
        attachment: { type: 'system_context' },
      },
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'att-tail',
        explicit: true,
        timestamp: Date.parse('2026-04-01T10:00:09.500Z'),
      },
    ];

    const projected = projectHarnessTranscript(entries);
    expect(projected.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'runtime-config:4',
      'runtime-config:5',
      'u-2',
      'a-2',
      'cb-preserved',
    ]);
    const systemSubtypes = projected.records
      .filter((r) => r.type === 'system')
      .map((r) => ({ subtype: r.subtype, payload: r.systemPayload }));

    expect(systemSubtypes).toEqual([
      {
        subtype: 'session_model',
        payload: {
          modelId: 'qwencloud-token-plan/qwen3.8-flash',
          previousModelId: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
        },
      },
      {
        subtype: 'session_model',
        payload: {
          modelId: 'qwencloud-token-plan/qwen3.8-flash',
          reasoningEffort: 'xhigh',
          nextReasoningEffort: 'xhigh',
        },
      },
      {
        subtype: 'chat_compression',
        payload: {
          info: {
            originalTokenCount: 24_360,
            newTokenCount: 1_197,
            compressionStatus: 1,
            triggerReason: 'manual',
          },
          compressedHistory: [],
        },
      },
    ]);
  });

  it('skips off-chain compact_boundary rolled back by a later rewind marker', () => {
    const entries: Array<Record<string, unknown>> = [
      makeUser('u-1', null, 'turn 1', '2026-04-01T10:00:01.000Z'),
      makeAssistant(
        'a-1',
        'u-1',
        'reply 1',
        'model-a',
        '2026-04-01T10:00:02.000Z',
      ),
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-rewound',
        parentUuid: null,
        logicalParentUuid: 'a-1',
        isSidechain: false,
        userType: 'external',
        cwd: '/repo',
        sessionId: SESSION_ID,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:03.000Z',
        compactMetadata: {
          trigger: 'auto',
          preTokens: 10_000,
          postTokens: 800,
        },
      },
      makeUser('u-2', 'cb-rewound', 'abandoned', '2026-04-01T10:00:04.000Z'),
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: true,
        rewound: true,
        timestamp: Date.parse('2026-04-01T10:00:05.000Z'),
      },
      makeUser('u-3', 'a-1', 'continued', '2026-04-01T10:00:06.000Z'),
    ];

    const projected = projectHarnessTranscript(entries);
    expect(projected.records.map((r) => r.uuid)).toEqual(['u-1', 'a-1', 'u-3']);
    expect(
      projected.records.filter((r) => r.subtype === 'chat_compression'),
    ).toEqual([]);
  });

  it('does not seed model tracking from the file-end runtimeModel when the leading assistant lacks message.model', () => {
    const entries: Array<Record<string, unknown>> = [
      makeUser('u-1', null, 'turn 1', '2026-04-01T10:00:01.000Z'),
      makeAssistant('a-1', 'u-1', 'reply 1', '', '2026-04-01T10:00:02.000Z'),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        timestamp: Date.parse('2026-04-01T10:00:03.000Z'),
      },
      makeUser('u-2', 'a-1', 'turn 2', '2026-04-01T10:00:04.000Z'),
      makeAssistant(
        'a-2',
        'u-2',
        'reply 2',
        'model-a',
        '2026-04-01T10:00:05.000Z',
      ),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-b',
        timestamp: Date.parse('2026-04-01T10:00:06.000Z'),
      },
    ];

    const projected = projectHarnessTranscript(entries);
    expect(projected.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'u-2',
      'a-2',
      'runtime-config:5',
    ]);
    expect(
      projected.records
        .filter((r) => r.subtype === 'session_model')
        .map((r) => r.systemPayload),
    ).toEqual([{ modelId: 'model-b', previousModelId: 'model-a' }]);
    // Pre-existing fallback for record.model / lastAssistantModel remains intact.
    expect(projected.records[1]?.model).toBe('model-b');
  });
});
