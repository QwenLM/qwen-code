/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  mockChat,
  mockChatRecordingService,
  mockClient,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session.appendExternalRecord extended contract', () => {
  setupSessionTests();

  it('emits recordKey and recordId in live SSE update and skips pendingExternalAgentContext when includeInModelContext is false', async () => {
    mockChatRecordingService.recordExternalAgentRecordStrict.mockResolvedValueOnce(
      {
        uuid: 'rec-excluded-1',
        timestamp: '2026-12-15T10:00:00.000Z',
        created: true,
      },
    );

    const result = await session.appendExternalRecord({
      kind: 'agent_message',
      recordKey: 'ext:msg:excluded',
      modelText: '<agent_message from="Remote">secret</agent_message>',
      payload: {
        displayText: 'secret',
        author: { agentId: 'rem-1', name: 'Remote' },
        runId: 'run-excluded',
        status: 'completed',
        includeInModelContext: false,
      },
    });

    expect(result).toEqual({ recordId: 'rec-excluded-1', created: true });
    expect(session.pendingExternalAgentContext.size).toBe(0);
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();

    const agentUpdates = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.map(([notification]) => notification.update)
      .filter((update) => update._meta?.['qwenAgentMessage'] !== undefined);
    expect(agentUpdates).toHaveLength(1);
    expect(agentUpdates[0]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'secret' },
      _meta: {
        qwenAgentMessage: {
          kind: 'agent_message',
          recordId: 'rec-excluded-1',
          recordKey: 'ext:msg:excluded',
          runId: 'run-excluded',
          status: 'completed',
          includeInModelContext: false,
        },
        qwenTranscript: {
          segmentId: 'agent:run-excluded',
          sourceRecordIds: ['rec-excluded-1'],
        },
      },
    });
  });

  it('notifies via SSE with recordKey and recordId when a deferred mid-turn record flushes after the turn settles', async () => {
    vi.useFakeTimers();
    try {
      let turnIdle = false;
      const idleSpy = vi
        .spyOn(session, 'isTurnIdle')
        .mockImplementation(() => turnIdle);

      mockChatRecordingService.recordExternalAgentRecordStrict.mockResolvedValueOnce(
        {
          uuid: 'rec-deferred-1',
          timestamp: '2026-12-15T10:05:00.000Z',
          created: true,
        },
      );

      const request = {
        kind: 'agent_mention' as const,
        recordKey: 'ext:mention:deferred-1',
        modelText:
          '<agent_mention to="Remote" from="user">\ncheck\n</agent_mention>',
        payload: {
          displayText: '@Remote check',
          mentionedAgentIds: ['rem-1'],
          remoteTarget: {
            targetKey: 'rem-1',
            displayName: 'Remote',
            remoteSessionId: 'rem-sess-9',
          },
        },
      };

      const deferred = await session.appendExternalRecord(request);
      expect(deferred).toEqual({
        recordId: '',
        created: true,
        deferred: true,
      });
      // Idempotent retry while deferred does not queue twice.
      expect(await session.appendExternalRecord(request)).toEqual({
        recordId: '',
        created: true,
        deferred: true,
      });
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).not.toHaveBeenCalled();

      // Main-model turn finishes; deferred timer flushes the record and emits SSE.
      turnIdle = true;
      await vi.advanceTimersByTimeAsync(600);
      idleSpy.mockRestore();

      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).toHaveBeenCalledOnce();
      const agentUpdates = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([notification]) => notification.update)
        .filter((update) => update._meta?.['qwenAgentMessage'] !== undefined);
      expect(agentUpdates).toHaveLength(1);
      expect(agentUpdates[0]).toMatchObject({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '@Remote check' },
        _meta: {
          qwenAgentMessage: {
            kind: 'agent_mention',
            recordId: 'rec-deferred-1',
            recordKey: 'ext:mention:deferred-1',
            remoteTarget: {
              targetKey: 'rem-1',
              displayName: 'Remote',
              remoteSessionId: 'rem-sess-9',
            },
          },
          qwenTranscript: {
            segmentId: 'mention:rec-deferred-1',
            sourceRecordIds: ['rec-deferred-1'],
          },
        },
      });
      expect(session.pendingExternalAgentContext.get(request.recordKey)).toBe(
        request.modelText,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
