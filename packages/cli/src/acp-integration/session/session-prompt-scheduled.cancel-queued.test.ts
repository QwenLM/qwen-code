/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEmptyStream,
  mockChat,
  mockChatRecordingService,
  mockConfig,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { CronScheduler } from '@qwen-code/qwen-code-core/services/cronScheduler.js';

describe('Session queued cron cancellation', () => {
  setupSessionTests();

  it('drops queued fires of a deleted recurring job while still delivering one-shot and expired final fires with identical prompts', async () => {
    const scheduler = new CronScheduler(null);
    vi.spyOn(scheduler, 'enableDurable').mockResolvedValue(undefined);
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

    try {
      const sharedPrompt = 'shared cron prompt 21825';
      const recurring = scheduler.create('* * * * *', sharedPrompt, true);
      const oneShot = scheduler.create('* * * * *', sharedPrompt, false);
      const expiring = scheduler.create('* * * * *', sharedPrompt, true);
      recurring.jitterMs = 0;
      oneShot.jitterMs = 0;
      expiring.jitterMs = 0;

      const fireAtMs = Math.floor(Date.now() / 60_000) * 60_000 + 2 * 60_000;
      expiring.expiresAt = fireAtMs;

      let releaseUserPrompt!: () => void;
      const userPromptStarted = new Promise<void>((resolve) => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(async () => {
            resolve();
            await new Promise<void>((done) => {
              releaseUserPrompt = done;
            });
            return createEmptyStream();
          })
          .mockImplementation(async () => createEmptyStream());
      });

      session.startCronScheduler();
      await vi.waitFor(() => expect(scheduler.running).toBe(true));

      const promptPromise = session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hold session busy' }],
      });
      await userPromptStarted;

      scheduler.tick(new Date(fireAtMs + 1_000));
      expect(await scheduler.delete(recurring.id)).toBe(true);

      releaseUserPrompt();
      await promptPromise;

      await vi.waitFor(() =>
        expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalledTimes(
          2,
        ),
      );
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
    } finally {
      scheduler.destroy();
    }
  });
});
