/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Lives here rather than beside acp-bridge's transcript-replay.ts because it
// pins the emitted `_meta.qwenAgentMessage` against sdk-protocol's parser, and
// sdk-protocol already depends on acp-bridge — so acp-bridge cannot import it
// back without creating a package cycle.
import { describe, expect, it } from 'vitest';
import { parseQwenAgentMessageMeta } from '@qwen-code/sdk-protocol/session-agents';
import type { TranscriptRecordInput } from '@qwen-code/qwen-code-core';
import {
  createAgentRecordTranscriptUpdate,
  createTranscriptReplayMachine,
} from '@qwen-code/acp-bridge/transcriptReplay';

function makeRecord(
  uuid: string,
  overrides: Partial<TranscriptRecordInput>,
): TranscriptRecordInput {
  return {
    uuid,
    parentUuid: null,
    sessionId: 'sess-1',
    timestamp: '2026-12-15T10:00:00.000Z',
    type: 'user',
    ...overrides,
  };
}

describe('external records transcript projection parity', () => {
  it('projects agent_mention remoteTarget, recordKey, recordId, and includeInModelContext identically in live and replay', () => {
    const payload = {
      displayText: '@RemoteReviewer inspect the diff',
      mentionedAgentIds: ['tenant-b:reviewer'],
      remoteTarget: {
        targetKey: 'tenant-b:reviewer',
        displayName: 'Remote Reviewer',
        remoteSessionId: 'rem-sess-42',
        remotePromptId: 'rem-prompt-7',
        workspaceCwd: '/srv/remote-repo',
        instanceLabel: 'tenant-b-prod',
      },
      includeInModelContext: false,
    };
    const machine = createTranscriptReplayMachine();
    const replayed = [
      ...machine.project(
        makeRecord('mention-uuid-1', {
          subtype: 'agent_mention',
          externalRecordKey: 'ext:mention:1',
          message: {
            role: 'user',
            parts: [
              { text: '<agent_mention to="Remote Reviewer">…</agent_mention>' },
            ],
          },
          systemPayload: payload,
        }),
      ),
    ].map((e) => e.update);

    const live = createAgentRecordTranscriptUpdate({
      recordId: 'mention-uuid-1',
      recordKey: 'ext:mention:1',
      subtype: 'agent_mention',
      payload,
      timestamp: '2026-12-15T10:00:00.000Z',
    });

    expect(replayed).toHaveLength(1);
    expect(live).toEqual(replayed[0]);

    const meta = (live?._meta as Record<string, unknown>)['qwenAgentMessage'];
    expect(parseQwenAgentMessageMeta(meta)).toEqual({
      kind: 'agent_mention',
      recordId: 'mention-uuid-1',
      recordKey: 'ext:mention:1',
      mentionedAgentIds: ['tenant-b:reviewer'],
      remoteTarget: {
        targetKey: 'tenant-b:reviewer',
        displayName: 'Remote Reviewer',
        remoteSessionId: 'rem-sess-42',
        remotePromptId: 'rem-prompt-7',
        workspaceCwd: '/srv/remote-repo',
        instanceLabel: 'tenant-b-prod',
      },
      includeInModelContext: false,
    });
  });

  it('projects agent_message indeterminate status, timing, usage, nativeSessionId, triggerRecordId, and recordKey identically in live and replay', () => {
    const payload = {
      displayText: '',
      author: {
        agentId: 'tenant-b:reviewer',
        name: 'Remote Reviewer',
        program: 'qwen' as const,
      },
      runId: 'run-remote-9',
      status: 'indeterminate' as const,
      error: 'gateway disconnected before completion',
      nativeSessionId: 'rem-sess-42',
      triggerRecordId: 'mention-uuid-1',
      totalTokens: 165,
      startedAt: '2026-12-15T10:00:00.000Z',
      endedAt: '2026-12-15T10:00:05.000Z',
      durationMs: 5000,
      usage: {
        inputTokens: 120,
        outputTokens: 45,
        totalTokens: 165,
        thoughtTokens: 10,
        cachedReadTokens: 30,
      },
    };
    const machine = createTranscriptReplayMachine();
    const replayed = [
      ...machine.project(
        makeRecord('msg-uuid-1', {
          subtype: 'agent_message',
          externalRecordKey: 'ext:msg:run-remote-9',
          message: {
            role: 'user',
            parts: [
              {
                text: '<agent_message from="Remote Reviewer">…</agent_message>',
              },
            ],
          },
          systemPayload: payload,
        }),
      ),
    ].map((e) => e.update);

    const live = createAgentRecordTranscriptUpdate({
      recordId: 'msg-uuid-1',
      recordKey: 'ext:msg:run-remote-9',
      subtype: 'agent_message',
      payload,
      timestamp: '2026-12-15T10:00:00.000Z',
    });

    expect(replayed).toHaveLength(1);
    expect(live).toEqual(replayed[0]);
    expect(live).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'gateway disconnected before completion' },
      _meta: {
        qwenTranscript: {
          segmentId: 'agent:run-remote-9',
          sourceRecordIds: ['msg-uuid-1'],
        },
      },
    });

    const meta = (live?._meta as Record<string, unknown>)['qwenAgentMessage'];
    expect(parseQwenAgentMessageMeta(meta)).toEqual({
      kind: 'agent_message',
      recordId: 'msg-uuid-1',
      recordKey: 'ext:msg:run-remote-9',
      author: {
        agentId: 'tenant-b:reviewer',
        name: 'Remote Reviewer',
        program: 'qwen',
      },
      runId: 'run-remote-9',
      status: 'indeterminate',
      error: 'gateway disconnected before completion',
      nativeSessionId: 'rem-sess-42',
      triggerRecordId: 'mention-uuid-1',
      totalTokens: 165,
      startedAt: '2026-12-15T10:00:00.000Z',
      endedAt: '2026-12-15T10:00:05.000Z',
      durationMs: 5000,
      usage: {
        inputTokens: 120,
        outputTokens: 45,
        totalTokens: 165,
        thoughtTokens: 10,
        cachedReadTokens: 30,
      },
    });
  });

  it('drops malformed remoteTarget and usage fields without dropping the record', () => {
    const live = createAgentRecordTranscriptUpdate({
      recordId: 'mention-bad-1',
      subtype: 'agent_mention',
      payload: {
        displayText: 'hello',
        mentionedAgentIds: [],
        remoteTarget: { targetKey: 'only-key' },
      },
    });
    expect(
      (live?._meta as { qwenAgentMessage?: Record<string, unknown> })
        ?.qwenAgentMessage,
    ).toEqual({
      kind: 'agent_mention',
      mentionedAgentIds: [],
    });
  });
});
