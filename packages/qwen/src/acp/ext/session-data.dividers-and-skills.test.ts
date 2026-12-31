/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  projectHarnessTranscript,
  type ProjectedChatRecord,
} from '@qwen-code/acp-protocol/transcript/index.js';
import { describe, expect, it } from 'vitest';
import {
  buildSessionLoadReplayPayload,
  handleSessionTranscript,
  handleSessionTurnIndex,
  LOAD_REPLAY_MAX_UPDATES,
  projectRecordsToSessionUpdates,
  type SessionDataHost,
} from './session-data.js';

function makeInMemoryHost(
  liveMessages: ReadonlyArray<Record<string, unknown>>,
  overrides: Partial<SessionDataHost> = {},
): SessionDataHost {
  return {
    isLive: () => true,
    hasActivePrompt: () => false,
    isTurnRunning: () => false,
    persistSessionCheckpoint: async () => {},
    getLiveMessages: () => liveMessages,
    getSessionWorkspaceCwd: () => '/repo',
    getSessionProjectRoot: () => '/repo',
    getDefaultWorkspaceCwd: () => '/repo',
    getSessionTranscriptPath: () => '/nonexistent-transcript-dir/missing.jsonl',
    getLiveTranscriptPath: () => undefined,
    getFileHistoryManager: () => undefined,
    getSessionRuntimeStats: () => undefined,
    ...overrides,
  };
}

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

  it('preserves plain multiline user prompts mentioning or starting with <command-name> while unwrapping real command envelopes', () => {
    const prosePrompt =
      'Why does `<command-name>/probe</command-name>` appear in logs?\n  Line 2 stays indented.';
    const leadingXmlPrompt =
      '<command-name>/probe</command-name>\nPlease explain this markup.';
    const realEnvelope =
      '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>fast</command-args>';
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
        message: { role: 'user', parts: [{ text: prosePrompt }] },
      },
      {
        uuid: 'u-leading-xml',
        parentUuid: 'u-prose',
        sessionId: SESSION_ID,
        timestamp: '2026-04-01T10:00:02.000Z',
        type: 'user',
        cwd: '/repo',
        version: '1.0.0',
        daemonPromptId: 'prompt-leading-xml',
        message: { role: 'user', parts: [{ text: leadingXmlPrompt }] },
      },
      {
        uuid: 'u-real-envelope',
        parentUuid: 'u-leading-xml',
        sessionId: SESSION_ID,
        timestamp: '2026-04-01T10:00:03.000Z',
        type: 'user',
        cwd: '/repo',
        version: '1.0.0',
        daemonPromptId: 'prompt-real-envelope',
        message: { role: 'user', parts: [{ text: realEnvelope }] },
      },
    ];

    const updates = projectRecordsToSessionUpdates(records, {
      finalizeDangling: false,
    });
    expect(updates).toHaveLength(3);
    expect(updates[0]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: prosePrompt },
    });
    expect(updates[1]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: leadingXmlPrompt },
    });
    expect(updates[2]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '/model fast' },
    });
  });

  it('bounds unpaged bulk load replay by serialized bytes on whole records and rejects an oversized single record', async () => {
    const chunk = 'A'.repeat(2_000);
    const liveMessages: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 10; i += 1) {
      liveMessages.push({
        type: 'user',
        uuid: `u-${i}`,
        parentUuid: i === 0 ? null : `u-${i - 1}`,
        sessionId: SESSION_ID,
        cwd: '/repo',
        timestamp: `2026-04-01T10:00:${String(i).padStart(2, '0')}.000Z`,
        message: {
          role: 'user',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: chunk },
            },
          ],
        },
      });
    }

    const host = makeInMemoryHost(liveMessages);
    const maxBytes = 8_000;
    const replay = await buildSessionLoadReplayPayload(
      { sessionId: SESSION_ID, maxBytes },
      host,
    );
    const serializedBytes = Buffer.byteLength(JSON.stringify(replay), 'utf8');
    expect(serializedBytes).toBeLessThanOrEqual(maxBytes);
    expect(replay.updates.length).toBeGreaterThan(0);
    expect(replay.updates.length).toBeLessThan(10);
    expect(replay.hasMore).toBe(true);
    expect(replay.anchorRecordId).toBe(
      replay.updates[0]?._meta?.[META_KEYS.recordId],
    );

    // A single record exceeding maxBytes must fail with a handled error rather than overflowing the frame.
    await expect(
      buildSessionLoadReplayPayload(
        { sessionId: SESSION_ID, maxBytes: 500 },
        host,
      ),
    ).rejects.toMatchObject({
      code: -32012,
      data: expect.objectContaining({
        errorKind: 'transcript_page_too_large',
        sessionId: SESSION_ID,
      }),
    });
  });

  it('truncates 10,000+ update replays on whole-record boundaries using META_KEYS.recordId without splitting or duplicating records across pages', async () => {
    const liveMessages: Array<Record<string, unknown>> = [];
    // Record 0: 1 update
    liveMessages.push({
      type: 'user',
      uuid: 'u-0',
      parentUuid: null,
      sessionId: SESSION_ID,
      cwd: '/repo',
      timestamp: '2026-04-01T10:00:00.000Z',
      message: { role: 'user', content: 'oldest' },
    });
    // Record 1: 2 updates (thought + text) that straddle the 10,000-update cut (total 10,002 updates).
    liveMessages.push({
      type: 'assistant',
      uuid: 'a-boundary',
      parentUuid: 'u-0',
      sessionId: SESSION_ID,
      cwd: '/repo',
      timestamp: '2026-04-01T10:00:01.000Z',
      message: {
        id: 'msg-boundary',
        role: 'assistant',
        model: 'test-model',
        content: [
          { type: 'thinking', thinking: 'boundary-thought' },
          { type: 'text', text: 'boundary-answer' },
        ],
      },
    });
    // 9,999 single-update user records -> total 1 + 2 + 9,999 = 10,002 updates.
    for (let i = 0; i < LOAD_REPLAY_MAX_UPDATES - 1; i += 1) {
      liveMessages.push({
        type: 'user',
        uuid: `u-tail-${i}`,
        parentUuid: i === 0 ? 'a-boundary' : `u-tail-${i - 1}`,
        sessionId: SESSION_ID,
        cwd: '/repo',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: { role: 'user', content: `m${i}` },
      });
    }

    const host = makeInMemoryHost(liveMessages);
    const replay = await buildSessionLoadReplayPayload(
      { sessionId: SESSION_ID },
      host,
    );

    expect(replay.updates.length).toBeLessThanOrEqual(LOAD_REPLAY_MAX_UPDATES);
    expect(replay.hasMore).toBe(true);
    expect(replay.anchorRecordId).toBe('u-tail-0');
    expect(replay.updates[0]?._meta?.[META_KEYS.recordId]).toBe('u-tail-0');
    // Boundary assistant message must NOT be partially present in the bulk page.
    expect(
      replay.updates.some(
        (u) => u._meta?.[META_KEYS.recordId] === 'a-boundary',
      ),
    ).toBe(false);

    // Fetching the previous page using anchorRecordId yields u-0 and the COMPLETE a-boundary (both thought & answer).
    const olderPage = await handleSessionTranscript(
      {
        sessionId: SESSION_ID,
        beforeRecordId: replay.anchorRecordId,
        limit: 10,
      },
      host,
      randomBytes(32),
    );
    const olderEvents = olderPage['events'] as Array<{
      data: {
        sessionUpdate: string;
        content?: { text?: string };
        _meta?: Record<string, unknown>;
      };
    }>;
    const olderUpdates = olderEvents.map((event) => event.data);
    const boundaryUpdates = olderUpdates.filter(
      (u) => u._meta?.[META_KEYS.recordId] === 'a-boundary',
    );
    expect(
      boundaryUpdates.map((u) => [u.sessionUpdate, u.content?.text]),
    ).toEqual([
      ['agent_thought_chunk', 'boundary-thought'],
      ['agent_message_chunk', 'boundary-answer'],
    ]);

    // Stitched record IDs have zero overlap and zero missing records.
    const olderRecordIds = new Set(
      olderUpdates.map((u) => u._meta?.[META_KEYS.recordId]),
    );
    const replayRecordIds = new Set(
      replay.updates.map((u) => u._meta?.[META_KEYS.recordId]),
    );
    expect(olderRecordIds).toEqual(new Set(['u-0', 'a-boundary']));
    for (const id of olderRecordIds) {
      expect(replayRecordIds.has(id)).toBe(false);
    }
    expect(olderRecordIds.size + replayRecordIds.size).toBe(
      liveMessages.length,
    );
  });

  it('filters inherited forkedFrom records before pagination and anchor calculation when hideInheritedHistory is true', async () => {
    const forkedFrom = {
      sessionId: '22222222-2222-4222-8222-22222222222b',
      messageUuid: 'parent-leaf',
    };
    const liveMessages: Array<Record<string, unknown>> = [
      {
        type: 'user',
        uuid: 'p-u1',
        parentUuid: null,
        sessionId: SESSION_ID,
        cwd: '/repo',
        timestamp: '2026-04-01T10:00:01.000Z',
        forkedFrom,
        message: { role: 'user', content: 'parent question' },
      },
      {
        type: 'assistant',
        uuid: 'p-a1',
        parentUuid: 'p-u1',
        sessionId: SESSION_ID,
        cwd: '/repo',
        timestamp: '2026-04-01T10:00:02.000Z',
        forkedFrom,
        message: {
          id: 'msg-p-a1',
          role: 'assistant',
          model: 'test-model',
          content: [{ type: 'text', text: 'parent answer' }],
        },
      },
      {
        type: 'user',
        uuid: 'c-u1',
        parentUuid: 'p-a1',
        sessionId: SESSION_ID,
        cwd: '/repo',
        timestamp: '2026-04-01T10:00:03.000Z',
        message: { role: 'user', content: 'child question' },
      },
    ];

    const host = makeInMemoryHost(liveMessages);
    const visibleAll = await buildSessionLoadReplayPayload(
      { sessionId: SESSION_ID, hideInheritedHistory: false },
      host,
    );
    expect(
      visibleAll.updates.map((u) => u._meta?.[META_KEYS.recordId]),
    ).toEqual(['p-u1', 'p-a1', 'c-u1']);

    const hiddenUnpaged = await buildSessionLoadReplayPayload(
      { sessionId: SESSION_ID, hideInheritedHistory: true },
      host,
    );
    expect(
      hiddenUnpaged.updates.map((u) => u._meta?.[META_KEYS.recordId]),
    ).toEqual(['c-u1']);
    expect(hiddenUnpaged.anchorRecordId).toBe('c-u1');
    expect(hiddenUnpaged.hasMore).toBeUndefined();

    const hiddenPaged = await buildSessionLoadReplayPayload(
      { sessionId: SESSION_ID, hideInheritedHistory: true, pageSize: 2 },
      host,
    );
    expect(
      hiddenPaged.updates.map((u) => u._meta?.[META_KEYS.recordId]),
    ).toEqual(['c-u1']);
    expect(hiddenPaged.anchorRecordId).toBe('c-u1');
    expect(hiddenPaged.hasMore).toBeUndefined();

    // Paging older records via handleSessionTranscript also honors hideInheritedHistory.
    const hiddenChildMessages: Array<Record<string, unknown>> = [
      ...liveMessages,
      {
        type: 'user',
        uuid: 'c-u2',
        parentUuid: 'c-u1',
        sessionId: SESSION_ID,
        cwd: '/repo',
        timestamp: '2026-04-01T10:00:04.000Z',
        message: { role: 'user', content: 'child question 2' },
      },
    ];
    const hiddenHost = makeInMemoryHost(hiddenChildMessages, {
      shouldHideInheritedHistory: () => true,
    });
    const pagedBulk = await buildSessionLoadReplayPayload(
      { sessionId: SESSION_ID, hideInheritedHistory: true, pageSize: 1 },
      hiddenHost,
    );
    expect(pagedBulk.anchorRecordId).toBe('c-u2');
    expect(pagedBulk.hasMore).toBe(true);

    const older = await handleSessionTranscript(
      {
        sessionId: SESSION_ID,
        beforeRecordId: pagedBulk.anchorRecordId,
        limit: 10,
      },
      hiddenHost,
      randomBytes(32),
    );
    const olderRecordIds = (
      older['events'] as Array<{ data: { _meta?: Record<string, unknown> } }>
    ).map((e) => e.data._meta?.[META_KEYS.recordId]);
    expect(olderRecordIds).toEqual(['c-u1']);
    expect(older['hasMore']).toBe(false);

    // Anchoring on a hidden inherited record remaps cleanly to the visible prefix (0 visible records before p-a1).
    const beforeInherited = await handleSessionTranscript(
      {
        sessionId: SESSION_ID,
        beforeRecordId: 'p-a1',
        limit: 10,
      },
      hiddenHost,
      randomBytes(32),
    );
    expect(beforeInherited['events']).toEqual([]);
    expect(beforeInherited['hasMore']).toBe(false);

    // When a visible record precedes a hidden inherited record, remapping returns that visible prefix only.
    const mixedMessages: Array<Record<string, unknown>> = [
      {
        type: 'user',
        uuid: 'vis-0',
        parentUuid: null,
        sessionId: SESSION_ID,
        cwd: '/repo',
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'visible before inherited' },
      },
      {
        ...liveMessages[0],
        parentUuid: 'vis-0',
      },
      liveMessages[1]!,
      liveMessages[2]!,
    ];
    const mixedHost = makeInMemoryHost(mixedMessages, {
      shouldHideInheritedHistory: () => true,
    });
    const beforeInheritedWithPrefix = await handleSessionTranscript(
      {
        sessionId: SESSION_ID,
        beforeRecordId: 'p-a1',
        limit: 10,
      },
      mixedHost,
      randomBytes(32),
    );
    const prefixIds = (
      beforeInheritedWithPrefix['events'] as Array<{
        data: { _meta?: Record<string, unknown> };
      }>
    ).map((e) => e.data._meta?.[META_KEYS.recordId]);
    expect(prefixIds).toEqual(['vis-0']);
    expect(beforeInheritedWithPrefix['hasMore']).toBe(false);
  });

  const mkUserMsg = (
    uuid: string,
    parentUuid: string | null,
    content: unknown,
    extra?: Record<string, unknown>,
  ) => ({
    type: 'user',
    uuid,
    parentUuid,
    sessionId: SESSION_ID,
    cwd: '/repo',
    timestamp: '2026-04-01T10:00:00.000Z',
    message: { role: 'user', content },
    ...extra,
  });
  const mkToolResMsg = (
    uuid: string,
    parentUuid: string,
    id: string,
    extra?: Record<string, unknown>,
  ) =>
    mkUserMsg(
      uuid,
      parentUuid,
      [{ type: 'tool_result', tool_use_id: id, content: `res-${id}` }],
      extra,
    );
  const mkAsstMsg = (
    uuid: string,
    parentUuid: string,
    content: unknown[],
    extra?: Record<string, unknown>,
  ) => ({
    type: 'assistant',
    uuid,
    parentUuid,
    sessionId: SESSION_ID,
    cwd: '/repo',
    timestamp: '2026-04-01T10:00:01.000Z',
    message: { id: `m-${uuid}`, role: 'assistant', model: 'model-a', content },
    ...extra,
  });

  it('never opens a trimmed bulk replay page with an orphaned tool_call_update', async () => {
    const liveMessages: Array<Record<string, unknown>> = [
      mkUserMsg('u-0', null, 'start'),
      mkAsstMsg('a-1', 'u-0', [
        { type: 'text', text: 'A'.repeat(2_000) },
        {
          type: 'tool_use',
          id: 'call-1',
          name: 'read_file',
          input: { path: '/repo/a.ts' },
        },
      ]),
      mkToolResMsg('u-1', 'a-1', 'call-1'),
      mkUserMsg('u-2', 'u-1', 'follow up'),
    ];

    const host = makeInMemoryHost(liveMessages);
    const replay = await buildSessionLoadReplayPayload(
      { sessionId: SESSION_ID, maxBytes: 1_500 },
      host,
    );
    expect(replay.updates[0]?.sessionUpdate).not.toBe('tool_call_update');
    expect(
      replay.updates.map((u) => [
        u.sessionUpdate,
        u._meta?.[META_KEYS.recordId],
      ]),
    ).toEqual([['user_message_chunk', 'u-2']]);
    expect(replay.anchorRecordId).toBe('u-2');
    expect(replay.hasMore).toBe(true);

    const forkedFrom = {
      sessionId: '22222222-2222-4222-8222-22222222222b',
      messageUuid: 'parent-1',
    };
    const inheritedOwnerHost = makeInMemoryHost(
      [
        { ...liveMessages[0], forkedFrom },
        { ...liveMessages[1], forkedFrom },
        liveMessages[2]!,
        liveMessages[3]!,
      ],
      { shouldHideInheritedHistory: () => true },
    );
    const pagedOlder = await handleSessionTranscript(
      { sessionId: SESSION_ID, beforeRecordId: 'u-2', limit: 10 },
      inheritedOwnerHost,
      randomBytes(32),
    );
    const pagedUpdates = (
      pagedOlder['events'] as Array<{ data: { sessionUpdate: string } }>
    ).map((e) => e.data.sessionUpdate);
    expect(pagedUpdates).toEqual([]);
  });

  it('emits model_change divider when a backward transcript page begins on a session_model record', async () => {
    const liveMessages: Array<Record<string, unknown>> = [
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-a',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:00.000Z'),
      },
      mkUserMsg('u-1', null, 'hello'),
      mkAsstMsg('a-1', 'u-1', [{ type: 'text', text: 'hi' }]),
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'model-b',
        reasoningEffort: 'medium',
        timestamp: Date.parse('2026-04-01T10:00:03.000Z'),
      },
      mkUserMsg('u-2', 'a-1', 'after switch'),
    ];

    const host = makeInMemoryHost(liveMessages);
    const page = await handleSessionTranscript(
      { sessionId: SESSION_ID, direction: 'backward', limit: 2 },
      host,
      randomBytes(32),
    );
    const events = page['events'] as Array<{
      data: { _meta?: Record<string, unknown> };
    }>;
    expect(events[0]?.data._meta?.['source']).toBe('model_change');
  });

  it('preserves anchorRecordId on fully-orphaned bulk replay window, preserves forward tool completions under hide policy, filters turn_index/remaps atRecordId, and preserves backward parallel tool_results beyond pairFloor', async () => {
    const forkedFrom = {
      sessionId: '22222222-2222-4222-8222-22222222222b',
      messageUuid: 'parent-leaf',
    };
    const secret = randomBytes(32);

    // R3-1: visible page window made entirely of orphan tool_results keeps anchorRecordId while hasMore is true.
    const orphanHost = makeInMemoryHost(
      [
        mkUserMsg('p-u1', null, 'parent', { forkedFrom }),
        mkAsstMsg(
          'p-a1',
          'p-u1',
          [
            { type: 'tool_use', id: 'c1', name: 'read_file', input: {} },
            { type: 'tool_use', id: 'c2', name: 'read_file', input: {} },
          ],
          { forkedFrom },
        ),
        mkUserMsg('c-u1', 'p-a1', 'child prompt'),
        mkToolResMsg('tr-1', 'c-u1', 'c1'),
        mkToolResMsg('tr-2', 'tr-1', 'c2'),
      ],
      { shouldHideInheritedHistory: () => true },
    );
    const orphanReplay = await buildSessionLoadReplayPayload(
      { sessionId: SESSION_ID, pageSize: 2, hideInheritedHistory: true },
      orphanHost,
    );
    expect(orphanReplay.hasMore).toBe(true);
    expect(orphanReplay.anchorRecordId).toBe('tr-1');
    expect(orphanReplay.updates).toEqual([]);

    // R2-2: forward pagination under hideInheritedHistory still emits tool_call_update on page 2.
    const forwardHost = makeInMemoryHost(
      [
        mkUserMsg('p-u1', null, 'parent', { forkedFrom }),
        mkUserMsg('c-u1', 'p-u1', 'child'),
        mkAsstMsg('c-a1', 'c-u1', [
          { type: 'tool_use', id: 'c-fwd', name: 'read_file', input: {} },
        ]),
        mkToolResMsg('c-tr1', 'c-a1', 'c-fwd'),
        mkUserMsg('c-u2', 'c-tr1', 'after'),
      ],
      { shouldHideInheritedHistory: () => true },
    );
    const fwdPage1 = await handleSessionTranscript(
      { sessionId: SESSION_ID, limit: 2 },
      forwardHost,
      secret,
    );
    const fwdPage2 = await handleSessionTranscript(
      {
        sessionId: SESSION_ID,
        cursor: fwdPage1['nextCursor'] as string,
        limit: 2,
      },
      forwardHost,
      secret,
    );
    expect(
      (
        fwdPage2['events'] as Array<{
          data: { sessionUpdate: string; status?: string };
        }>
      ).map((e) => [e.data.sessionUpdate, e.data.status]),
    ).toEqual([
      ['tool_call_update', 'completed'],
      ['user_message_chunk', undefined],
    ]);

    // R3-3: turn_index excludes inherited turns and atRecordId on an inherited uuid remaps to the next visible record.
    const turnIndex = await handleSessionTurnIndex(
      { sessionId: SESSION_ID },
      forwardHost,
      secret,
    );
    expect(turnIndex['totalTurns']).toBe(2);
    expect(
      (turnIndex['turns'] as Array<{ turnId: string }>).map((t) => t.turnId),
    ).toEqual(['c-u1', 'c-u2']);
    const atInherited = await handleSessionTranscript(
      {
        sessionId: SESSION_ID,
        atRecordId: 'p-u1',
        snapshot: turnIndex['snapshot'] as string,
        limit: 10,
      },
      forwardHost,
      secret,
    );
    expect(atInherited['targetRecordId']).toBe('c-u1');
    expect(
      (
        atInherited['events'] as Array<{
          data: { _meta?: Record<string, unknown> };
        }>
      ).map((e) => e.data._meta?.[META_KEYS.recordId])[0],
    ).toBe('c-u1');

    // R3-4: backward paging with small limit across parallel tool_results beyond pairFloor never drops any record.
    const parallelHost = makeInMemoryHost([
      mkUserMsg('u-0', null, 'start'),
      mkAsstMsg('a-1', 'u-0', [
        { type: 'tool_use', id: 'p1', name: 'read_file', input: {} },
        { type: 'tool_use', id: 'p2', name: 'read_file', input: {} },
        { type: 'tool_use', id: 'p3', name: 'read_file', input: {} },
        { type: 'tool_use', id: 'p4', name: 'read_file', input: {} },
      ]),
      mkToolResMsg('tr-1', 'a-1', 'p1'),
      mkToolResMsg('tr-2', 'tr-1', 'p2'),
      mkToolResMsg('tr-3', 'tr-2', 'p3'),
      mkToolResMsg('tr-4', 'tr-3', 'p4'),
      mkUserMsg('u-2', 'tr-4', 'done'),
    ]);
    const seenIds: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const resp = await handleSessionTranscript(
        cursor
          ? { sessionId: SESSION_ID, cursor, limit: 2 }
          : { sessionId: SESSION_ID, direction: 'backward', limit: 2 },
        parallelHost,
        secret,
      );
      const ids = Array.from(
        new Set(
          (
            resp['events'] as Array<{
              data: { _meta?: Record<string, unknown> };
            }>
          )
            .map((e) => e.data._meta?.[META_KEYS.recordId])
            .filter((id): id is string => typeof id === 'string'),
        ),
      );
      seenIds.unshift(...ids);
      if (!resp['hasMore']) break;
      cursor = resp['nextCursor'] as string;
    }
    expect(seenIds).toEqual([
      'u-0',
      'a-1',
      'tr-1',
      'tr-2',
      'tr-3',
      'tr-4',
      'u-2',
    ]);
  });
});
