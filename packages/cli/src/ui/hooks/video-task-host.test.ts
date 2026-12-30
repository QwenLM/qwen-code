/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { buildApiHistoryFromConversation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { createCliVideoHost, publishCliArtifacts } from './video-task-host.js';

it('restores the video notification into model history exactly once across resume', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'video-notice-'));
  try {
    const messages: ChatRecord[] = [];
    const sessionId = 'video-session';
    const config = {
      getTargetDir: () => dir,
      getProjectRoot: () => dir,
      getSessionId: () => sessionId,
      getCliVersion: () => '1.0.0',
      isTrustedFolder: () => true,
      getResumedSessionData: () => undefined,
      getSessionService: () => ({
        loadSession: async () => ({ conversation: { messages } }),
      }),
      getChatRecordingService: () => recorder,
      storage: {
        getRuntimeBaseDir: () => dir,
        getProjectRoot: () => dir,
        getProjectDir: () => dir,
        getProjectTempDir: () => dir,
      },
    } as unknown as Config;
    const recorder = new ChatRecordingService(config);
    recorder.activate({
      sessionId,
      ownerId: 'owner',
      appendJsonLine: async (record: ChatRecord) => {
        messages.push(record);
      },
    } as unknown as SessionWriterLease);
    const show = vi.fn();
    const task = {
      sessionId,
      taskId: 'vid_' + 'a'.repeat(32),
      toolCallId: 'call',
      operation: 'text_to_video',
      createdAt: Date.now(),
      phase: 'completed' as const,
      outputs: [
        {
          role: 'video' as const,
          state: 'registered' as const,
          workspacePath: 'generated-videos/a.mp4',
        },
      ],
      active: false,
      canRetry: false,
    };
    const message = 'Video saved at generated-videos/' + task.taskId + '.mp4';
    const id = task.taskId + ':completed';
    const notify = () =>
      createCliVideoHost(config, show).notify(task, 'completed', message, id);
    await notify();
    const notice = `${message}\nBrowse files with /artifacts.`;
    expect(show).toHaveBeenCalledWith(id, notice);
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'user',
        subtype: 'notification',
        notificationAwaitingDelivery: true,
        systemPayload: expect.objectContaining({
          backgroundTask: {
            kind: 'video',
            status: 'completed',
            taskId: id,
            toolUseId: 'call',
          },
        }),
      }),
    );
    recorder.recordBackgroundNotificationDelivery(id, true);
    await recorder.flush();
    await notify();
    expect(show).toHaveBeenCalledTimes(1);
    expect(buildApiHistoryFromConversation({ messages })).toMatchObject([
      { role: 'user', parts: [{ text: notice }] },
    ]);
    for (const suffix of ['', ':1', ':1']) {
      await createCliVideoHost(config, show).notify(
        { ...task, phase: 'download_failed', outputs: [] },
        'failed',
        'Download failed',
        task.taskId + ':failed' + suffix,
      );
    }
    expect(show).toHaveBeenCalledTimes(3);
    expect(show).toHaveBeenLastCalledWith(
      task.taskId + ':failed:1',
      'Download failed',
    );
    await expect(
      createCliVideoHost(config, show).notify(
        { ...task, sessionId: 'other' },
        'completed',
        message,
        id,
      ),
    ).rejects.toThrow('session unavailable');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('journals successful local tool outputs in the same session as video outputs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cli-artifacts-'));
  try {
    await writeFile(path.join(dir, 'picture.png'), 'test');
    const recorder = {
      flush: vi.fn(),
      recordSessionArtifactEvent: vi.fn(),
      recordSessionArtifactSnapshot: vi.fn(),
    };
    const config = {
      getTargetDir: () => dir,
      storage: { getProjectRoot: () => dir },
      getSessionId: () => 'session',
      isTrustedFolder: () => true,
      canUseLocalArtifacts: () => true,
      getChatRecordingService: () => recorder,
      getSessionService: () => ({
        loadSession: async () => ({ conversation: { messages: [] } }),
      }),
    } as unknown as Config;
    createCliVideoHost(config, vi.fn());
    const response = {
      artifacts: [
        {
          title: 'image',
          kind: 'image' as const,
          workspacePath: 'picture.png',
        },
        { title: 'external', url: 'https://example.org' },
      ],
    };
    await publishCliArtifacts(
      config,
      ['success', 'error'].map((status) => ({
        status,
        request: { name: 'image_gen', callId: status, prompt_id: 'turn' },
        response,
      })),
    );
    expect(recorder.recordSessionArtifactEvent).toHaveBeenCalledOnce();
    expect(recorder.recordSessionArtifactEvent.mock.calls[0][0]).toMatchObject({
      changes: [
        {
          artifact: {
            workspacePath: 'picture.png',
            toolCallId: 'success',
            toolName: 'image_gen',
          },
        },
      ],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
