/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConfig,
  mockClient,
  mockSettings,
  setTestSession,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import type { VideoTaskHost } from '@qwen-code/qwen-code-core/services/video-task-manager.js';
import { Session } from './Session.js';

describe('ACP video delivery', () => {
  setupSessionTests();

  it.each([false, true])(
    'binds a host only with video artifact support (%s)',
    async (enabled) => {
      const setHost = vi.fn((_host: VideoTaskHost) => vi.fn());
      Object.assign(mockConfig, {
        getVideoTaskManager: () => ({ setHost, list: () => [] }),
      });
      const session = new Session(
        'owner',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        undefined,
        [],
        undefined,
        undefined,
        [],
        undefined,
        { _meta: enabled ? { 'qwen.videoArtifacts': true } : {} },
      );
      setTestSession(session);
      expect(setHost).toHaveBeenCalledTimes(enabled ? 1 : 0);
      if (!enabled) return;
      const host = setHost.mock.calls[0]![0];
      const input = {
        sessionId: 'owner',
        turnId: 'turn',
        toolCallId: 'call',
        workspacePath: 'generated-videos/demo.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 100,
        metadata: { taskId: 'vid_1', role: 'video' },
      } as const;
      await expect(
        host.publish({ ...input, sessionId: 'other' }),
      ).rejects.toThrow('unavailable');
      const publish = vi.mocked(mockClient.extMethod);
      publish.mockResolvedValueOnce({ accepted: true, artifactId: 'artifact' });
      await expect(host.publish(input)).resolves.toBe('artifact');
      expect(publish).toHaveBeenCalledWith(
        '_qwencode/publish_video_artifact',
        input,
      );
      const enqueue = vi
        .spyOn(session, 'enqueueBackgroundNotification')
        .mockResolvedValue({ accepted: true });
      const task = {
        taskId: 'vid_1',
        sessionId: 'owner',
        toolCallId: 'call',
        operation: 'text',
        phase: 'completed',
        active: false,
        canRetry: false,
        outputs: [],
        createdAt: 1,
      } satisfies Parameters<VideoTaskHost['notify']>[0];
      const deliveryId = 'vid_1:completed:1';
      await host.notify(task, 'completed', 'Saved', deliveryId);
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'video',
          taskId: deliveryId,
          toolUseId: 'call',
          modelText: 'Saved',
        }),
      );
      enqueue.mockResolvedValue({ accepted: false });
      await expect(
        host.notify(task, 'completed', 'Saved', deliveryId),
      ).rejects.toThrow('deferred');
    },
  );
});
