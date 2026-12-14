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
  mockChat,
  mockChatRecordingService,
  mockClient,
  mockConfig,
  mockSettings,
  setTestSession,
  setupSessionTests,
  session as sharedSession,
} from './__tests__/session-test-fixture.js';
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
});
