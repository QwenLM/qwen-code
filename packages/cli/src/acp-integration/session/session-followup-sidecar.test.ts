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
  setupSessionTests,
  createEmptyStream,
  mockChat,
  mockChatRecordingService,
  mockClient,
  mockConfig,
  mockFileHistoryService,
  mockSettings,
  session,
} from './__tests__/session-test-fixture.js';
import * as core from '@qwen-code/qwen-code-core';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';

describe('Session follow-up sidecar persistence', () => {
  setupSessionTests();

  const dirs: string[] = [];

  beforeEach(() => {
    vi.mocked(core.generatePromptSuggestion).mockReset();
    (mockSettings as unknown as { merged: { ui?: unknown } }).merged.ui = {
      enableFollowupSuggestions: true,
    };
    vi.mocked(mockChat.getHistory).mockReturnValue([
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'hi back' }] },
    ]);
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());
  });

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function installTranscriptPath(recordingSessionId: string): string {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-followup-sidecar-'),
    );
    dirs.push(dir);
    const transcriptPath = path.join(dir, `${recordingSessionId}.jsonl`);
    (
      mockChatRecordingService as unknown as {
        getActiveTranscriptPath: ReturnType<typeof vi.fn>;
      }
    ).getActiveTranscriptPath = vi.fn(() => transcriptPath);
    return transcriptPath;
  }

  it('keys the sidecar to the rotated recording session id after /clear while keeping the transport id on the live event', async () => {
    const rotatedId = 'rotated-recording-id';
    const transcriptPath = installTranscriptPath(rotatedId);
    vi.mocked(mockConfig.getSessionId).mockReturnValue(rotatedId);
    vi.mocked(core.generatePromptSuggestion).mockResolvedValue({
      suggestion: 'Next step',
    });

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text' as const, text: 'hello' }],
    });

    const sidecarPath = path.join(
      path.dirname(transcriptPath),
      `${rotatedId}.followup.json`,
    );
    await vi.waitFor(() => expect(fs.existsSync(sidecarPath)).toBe(true));
    expect(JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))).toMatchObject({
      version: 1,
      sessionId: rotatedId,
      promptId: `${rotatedId}########1`,
      suggestion: 'Next step',
    });

    await vi.waitFor(() =>
      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/prompt-suggestion',
        expect.objectContaining({
          sessionId: 'test-session-id',
          promptId: `${rotatedId}########1`,
          suggestion: 'Next step',
        }),
      ),
    );
  });

  it('removes an existing sidecar when a new prompt starts', async () => {
    const recordingId = 'test-session-id';
    const transcriptPath = installTranscriptPath(recordingId);
    const sidecarPath = path.join(
      path.dirname(transcriptPath),
      `${recordingId}.followup.json`,
    );
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        version: 1,
        sessionId: recordingId,
        promptId: `${recordingId}########0`,
        suggestion: 'Stale suggestion',
        suggestions: [],
        updatedAt: 1,
      }),
    );
    let finish!: (result: { suggestion: null }) => void;
    vi.mocked(core.generatePromptSuggestion).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );

    const promptPromise = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text' as const, text: 'hello' }],
    });
    await vi.waitFor(() =>
      expect(core.generatePromptSuggestion).toHaveBeenCalledOnce(),
    );
    expect(fs.existsSync(sidecarPath)).toBe(false);

    finish({ suggestion: null });
    await promptPromise;
  });

  it('removes the follow-up sidecar on rewind', () => {
    const recordingId = 'test-session-id';
    const transcriptPath = installTranscriptPath(recordingId);
    const sidecarPath = path.join(
      path.dirname(transcriptPath),
      `${recordingId}.followup.json`,
    );
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        version: 1,
        sessionId: recordingId,
        promptId: `${recordingId}########1`,
        suggestion: 'Stale suggestion',
        suggestions: [],
        updatedAt: 1,
      }),
    );
    const history = [
      { role: 'user', parts: [{ text: 'A' }] },
      { role: 'model', parts: [{ text: 'reply' }] },
    ];
    markApiHistoryPrompt(history[0]!, 'p1');
    vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
    vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue([
      {
        promptId: 'p1',
        timestamp: new Date('2026-12-18T00:00:00.000Z'),
        trackedFileBackups: {},
      },
    ]);
    mockChatRecordingService.getRewindTurnIndex.mockReturnValue(0);

    expect(session.rewindToTurn(0, { rewindFiles: false })).toMatchObject({
      targetTurnIndex: 0,
    });
    expect(fs.existsSync(sidecarPath)).toBe(false);
  });

  it('removes the follow-up sidecar after deleting message groups', async () => {
    const recordingId = 'test-session-id';
    const transcriptPath = installTranscriptPath(recordingId);
    const sidecarPath = path.join(
      path.dirname(transcriptPath),
      `${recordingId}.followup.json`,
    );
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        version: 1,
        sessionId: recordingId,
        promptId: `${recordingId}########1`,
        suggestion: 'Stale suggestion',
        suggestions: [],
        updatedAt: 1,
      }),
    );
    vi.mocked(mockChat.getHistoryShallow).mockReturnValue([]);
    mockChatRecordingService.deleteMessageGroups.mockResolvedValue({
      deletedGroupIds: ['group-1'],
      deletedPromptIds: ['daemon-1'],
      removedApiPromptIds: [],
    });
    mockChatRecordingService.readActiveTranscriptChain.mockResolvedValue([]);

    await expect(
      session.deleteMessageGroups({
        snapshot: 'snapshot',
        groupIds: ['group-1'],
      }),
    ).resolves.toEqual({
      deletedGroupIds: ['group-1'],
      deletedPromptIds: ['daemon-1'],
    });
    expect(fs.existsSync(sidecarPath)).toBe(false);
  });
});
