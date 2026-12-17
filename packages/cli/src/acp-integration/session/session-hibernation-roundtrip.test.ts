/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  boundGoalHost,
  createEmptyStream,
  mockChat,
  mockChatRecordingService,
  mockClient,
  mockConfig,
  mockSettings,
  setTestSession,
  setupSessionTests,
  session as sharedSession,
} from './__tests__/session-test-fixture.js';
import type { Content } from '@google/genai';
import { Session } from './Session.js';

setupSessionTests();

describe('real Session hibernate -> wake round trip', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    tempDirs.length = 0;
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hibernates a real session and transparently restores history before the next turn is admitted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-hibernate-rt-'));
    tempDirs.push(dir);
    const transcript = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, '{"type":"user"}\n', 'utf8');

    const sid = '77777777-7777-4777-8777-777777777777';
    const session = new Session(sid, mockConfig, mockClient, mockSettings);
    setTestSession(session);

    const prelude = {
      role: 'user' as const,
      parts: [
        {
          text: '<system-reminder>\nStartup environment context\n</system-reminder>',
        },
      ],
    };
    const liveHistory = [
      prelude,
      { role: 'user' as const, parts: [{ text: 'first' }] },
      { role: 'model' as const, parts: [{ text: 'reply' }] },
    ];
    vi.mocked(mockChat.getHistoryShallow).mockReturnValue(liveHistory);

    const recording = mockChatRecordingService as unknown as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    recording['flush'] = vi.fn().mockResolvedValue(undefined);
    recording['getIdleHibernationInfo'] = vi.fn().mockReturnValue({
      canHibernate: true,
      activeBranchRecordCount: 1,
      conversationFilePath: transcript,
      lastRecordUuid: 'anchor-1',
    });
    recording['releaseIdleBranchRecords'] = vi.fn().mockReturnValue(1);
    vi.mocked(
      mockChatRecordingService.readActiveTranscriptChain,
    ).mockResolvedValue([
      {
        uuid: 'anchor-1',
        parentUuid: null,
        type: 'user',
        sessionId: sid,
        timestamp: new Date().toISOString(),
        message: { role: 'user', parts: [{ text: 'first' }] },
      } as never,
    ]);

    const frozen = await session.hibernation.tryHibernate(0);
    expect(frozen.hibernated).toBe(true);
    expect(session.hibernation.isHibernated).toBe(true);
    expect(mockChat.setHistory).toHaveBeenCalledWith([]);

    vi.mocked(mockChat.setHistory).mockClear();
    await session.assertCanStartTurn();

    expect(session.hibernation.isHibernated).toBe(false);
    expect(mockChat.setHistory).toHaveBeenCalledOnce();
    const restored = vi.mocked(mockChat.setHistory).mock.calls[0]![0] as Array<{
      role: string;
      parts?: Array<{ text?: string }>;
    }>;
    expect(restored.length).toBeGreaterThan(1);
    expect(
      restored.some((entry) =>
        (entry.parts ?? []).some((p) => p.text === 'first'),
      ),
    ).toBe(true);
    expect(sharedSession).toBeDefined();
  });

  it('keeps the queued goal turn and permit intact when hydration fails before dequeue', async () => {
    const sid = '88888888-8888-4888-8888-888888888888';
    const session = new Session(sid, mockConfig, mockClient, mockSettings);
    setTestSession(session);
    expect(boundGoalHost).toBeDefined();

    const ensure = vi
      .spyOn(session.hibernation, 'ensureHydrated')
      .mockRejectedValueOnce(new Error('transcript unreadable'));
    const permit = {
      goalId: 'goal-hydration',
      revision: 1,
      turnId: 'turn-hydration-failure',
    };
    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'continue the goal',
    });
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const goalQueue = (
      session as unknown as { goalQueue: Array<{ permit: unknown }> }
    ).goalQueue;
    expect(goalQueue).toHaveLength(1);
    expect(goalQueue[0]!.permit).toEqual(permit);
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
  });

  it('wakes before persisting an external agent record so the next prompt injects it once', async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'session-hibernate-ext-'),
    );
    tempDirs.push(dir);
    const transcript = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, '{"type":"user"}\n', 'utf8');

    const sid = '99999999-9999-4999-8999-999999999999';
    const session = new Session(sid, mockConfig, mockClient, mockSettings);
    setTestSession(session);
    const request = {
      kind: 'agent_message' as const,
      recordKey: 'run-1:result',
      modelText:
        '<agent_message from="claude-B">EXTERNAL_AGENT_MARKER</agent_message>',
      payload: {
        displayText: 'EXTERNAL_AGENT_MARKER',
        author: { agentId: 'agent-1', name: 'claude-B' },
        runId: 'run-1',
        status: 'completed' as const,
      },
    };

    let conversation: Content[] = [
      {
        role: 'user',
        parts: [
          {
            text: '<system-reminder>\nStartup environment context\n</system-reminder>',
          },
        ],
      },
      { role: 'user', parts: [{ text: 'first' }] },
      { role: 'model', parts: [{ text: 'reply' }] },
    ];
    vi.mocked(mockChat.getHistory).mockImplementation(() => conversation);
    vi.mocked(mockChat.getHistoryShallow).mockImplementation(() => [
      ...conversation,
    ]);
    vi.mocked(mockChat.getHistoryTail).mockImplementation(() => conversation);
    vi.mocked(mockChat.getHistoryTailShallow).mockImplementation(
      () => conversation,
    );
    vi.mocked(mockChat.setHistory).mockImplementation((next: Content[]) => {
      conversation = [...next];
    });

    const recording = mockChatRecordingService as unknown as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    recording['flush'] = vi.fn().mockResolvedValue(undefined);
    recording['getIdleHibernationInfo'] = vi.fn().mockReturnValue({
      canHibernate: true,
      activeBranchRecordCount: 1,
      conversationFilePath: transcript,
      lastRecordUuid: 'anchor-1',
    });
    recording['releaseIdleBranchRecords'] = vi.fn().mockReturnValue(1);

    let externalWritten = false;
    const baseChain = [
      {
        uuid: 'anchor-1',
        parentUuid: null,
        type: 'user',
        sessionId: sid,
        timestamp: new Date().toISOString(),
        message: { role: 'user', parts: [{ text: 'first' }] },
      } as never,
    ];
    vi.mocked(
      mockChatRecordingService.readActiveTranscriptChain,
    ).mockImplementation(async () =>
      externalWritten
        ? [
            ...baseChain,
            {
              uuid: 'record-1',
              parentUuid: 'anchor-1',
              type: 'user',
              subtype: 'agent_message',
              sessionId: sid,
              timestamp: new Date().toISOString(),
              message: {
                role: 'user',
                parts: [{ text: request.modelText }],
              },
            } as never,
          ]
        : baseChain,
    );
    vi.mocked(
      mockChatRecordingService.findExternalAgentRecord,
    ).mockResolvedValue(undefined);
    vi.mocked(
      mockChatRecordingService.recordExternalAgentRecordStrict,
    ).mockImplementation(async () => {
      externalWritten = true;
      return {
        uuid: 'record-1',
        timestamp: new Date().toISOString(),
        created: true,
      };
    });

    const frozen = await session.hibernation.tryHibernate(0);
    expect(frozen.hibernated).toBe(true);
    expect(session.hibernation.isHibernated).toBe(true);

    vi.mocked(mockChat.setHistory).mockClear();
    await expect(session.appendExternalRecord(request)).resolves.toEqual({
      recordId: 'record-1',
      created: true,
    });
    expect(session.hibernation.isHibernated).toBe(false);
    expect(session.pendingExternalAgentContext.get(request.recordKey)).toBe(
      request.modelText,
    );
    const restoredAfterWake = vi.mocked(mockChat.setHistory).mock
      .calls[0]![0] as Content[];
    expect(JSON.stringify(restoredAfterWake)).not.toContain(request.modelText);

    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());
    await session.prompt({
      sessionId: sid,
      prompt: [{ type: 'text', text: 'next question' }],
    });
    const sentParts = vi
      .mocked(mockChat.sendMessageStream)
      .mock.calls.flatMap(
        (call) =>
          (call[1] as { message?: Array<{ text?: string }> } | undefined)
            ?.message ?? [],
      );
    const texts = [
      ...conversation.flatMap((entry) =>
        (entry.parts ?? []).flatMap((part) =>
          typeof part.text === 'string' ? [part.text] : [],
        ),
      ),
      ...sentParts.flatMap((part) =>
        typeof part.text === 'string' ? [part.text] : [],
      ),
    ].join('\n');
    expect(texts.split(request.modelText).length - 1).toBe(1);
  });

  it('blocks hibernation while an external record write is in flight', async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'session-hibernate-ext-flight-'),
    );
    tempDirs.push(dir);
    const transcript = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, '{"type":"user"}\n', 'utf8');

    const sid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const session = new Session(sid, mockConfig, mockClient, mockSettings);
    setTestSession(session);
    const request = {
      kind: 'agent_message' as const,
      recordKey: 'run-1:result',
      modelText:
        '<agent_message from="claude-B">IN_FLIGHT_MARKER</agent_message>',
      payload: {
        displayText: 'IN_FLIGHT_MARKER',
        author: { agentId: 'agent-1', name: 'claude-B' },
        runId: 'run-1',
        status: 'completed' as const,
      },
    };

    let conversation: Content[] = [
      {
        role: 'user',
        parts: [
          {
            text: '<system-reminder>\nStartup environment context\n</system-reminder>',
          },
        ],
      },
      { role: 'user', parts: [{ text: 'first' }] },
      { role: 'model', parts: [{ text: 'reply' }] },
    ];
    vi.mocked(mockChat.getHistory).mockImplementation(() => conversation);
    vi.mocked(mockChat.getHistoryShallow).mockImplementation(() => [
      ...conversation,
    ]);
    vi.mocked(mockChat.getHistoryTail).mockImplementation(() => conversation);
    vi.mocked(mockChat.getHistoryTailShallow).mockImplementation(
      () => conversation,
    );
    vi.mocked(mockChat.setHistory).mockImplementation((next: Content[]) => {
      conversation = [...next];
    });

    const recording = mockChatRecordingService as unknown as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    recording['flush'] = vi.fn().mockResolvedValue(undefined);
    recording['getIdleHibernationInfo'] = vi.fn().mockReturnValue({
      canHibernate: true,
      activeBranchRecordCount: 1,
      conversationFilePath: transcript,
      lastRecordUuid: 'anchor-1',
    });
    recording['releaseIdleBranchRecords'] = vi.fn().mockReturnValue(1);

    let externalWritten = false;
    const baseChain = [
      {
        uuid: 'anchor-1',
        parentUuid: null,
        type: 'user',
        sessionId: sid,
        timestamp: new Date().toISOString(),
        message: { role: 'user', parts: [{ text: 'first' }] },
      } as never,
      {
        uuid: 'anchor-2',
        parentUuid: 'anchor-1',
        type: 'assistant',
        sessionId: sid,
        timestamp: new Date().toISOString(),
        message: { role: 'model', parts: [{ text: 'reply' }] },
      } as never,
    ];
    vi.mocked(
      mockChatRecordingService.readActiveTranscriptChain,
    ).mockImplementation(async () =>
      externalWritten
        ? [
            ...baseChain,
            {
              uuid: 'record-1',
              parentUuid: 'anchor-2',
              type: 'user',
              subtype: 'agent_message',
              sessionId: sid,
              timestamp: new Date().toISOString(),
              message: {
                role: 'user',
                parts: [{ text: request.modelText }],
              },
            } as never,
          ]
        : baseChain,
    );
    vi.mocked(
      mockChatRecordingService.findExternalAgentRecord,
    ).mockResolvedValue(undefined);

    let releasePersist!: () => void;
    const persistGate = new Promise<void>((resolve) => {
      releasePersist = resolve;
    });
    let markPersistEntered!: () => void;
    const persistEntered = new Promise<void>((resolve) => {
      markPersistEntered = resolve;
    });
    vi.mocked(
      mockChatRecordingService.recordExternalAgentRecordStrict,
    ).mockImplementation(async () => {
      externalWritten = true;
      markPersistEntered();
      await persistGate;
      return {
        uuid: 'record-1',
        timestamp: new Date().toISOString(),
        created: true,
      };
    });

    const frozen = await session.hibernation.tryHibernate(0);
    expect(frozen.hibernated).toBe(true);

    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let markSendEntered!: () => void;
    const sendEntered = new Promise<void>((resolve) => {
      markSendEntered = resolve;
    });
    vi.mocked(mockClient.sessionUpdate).mockImplementationOnce(async () => {
      markSendEntered();
      await sendGate;
    });

    const append = session.appendExternalRecord(request);
    await persistEntered;
    // An idle sweep runs while the record is persisted but before the pending
    // context is registered; it must not hibernate the session.
    const duringPersist = await session.hibernation.tryHibernate(0);
    releasePersist();
    await sendEntered;
    // The live update can stall too; the write still owns its pending context.
    const duringUpdate = await session.hibernation.tryHibernate(0);
    releaseSend();
    await expect(append).resolves.toEqual({
      recordId: 'record-1',
      created: true,
    });

    expect(duringPersist).toEqual({
      hibernated: false,
      reason: 'pending_external_agent_context',
    });
    expect(duringUpdate).toEqual({
      hibernated: false,
      reason: 'pending_external_agent_context',
    });
    expect(session.hibernation.isHibernated).toBe(false);
    expect(session.pendingExternalAgentContext.get(request.recordKey)).toBe(
      request.modelText,
    );

    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());
    await session.prompt({
      sessionId: sid,
      prompt: [{ type: 'text', text: 'next question' }],
    });
    const sentParts = vi
      .mocked(mockChat.sendMessageStream)
      .mock.calls.flatMap(
        (call) =>
          (call[1] as { message?: Array<{ text?: string }> } | undefined)
            ?.message ?? [],
      );
    const texts = [
      ...conversation.flatMap((entry) =>
        (entry.parts ?? []).flatMap((part) =>
          typeof part.text === 'string' ? [part.text] : [],
        ),
      ),
      ...sentParts.flatMap((part) =>
        typeof part.text === 'string' ? [part.text] : [],
      ),
    ].join('\n');
    expect(texts.split(request.modelText).length - 1).toBe(1);
  });
});
