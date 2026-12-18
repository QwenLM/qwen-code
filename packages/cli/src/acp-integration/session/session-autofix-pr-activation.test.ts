/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createEmptyStream,
  mockChat,
  mockConfig,
  pinLegacyLoop,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session autofix_pr prompt auto-activation (legacy ACP loop)', () => {
  setupSessionTests();

  it('activates autofix_pr before sending a /autofix-pr user prompt to the model', async () => {
    pinLegacyLoop();
    const enableSpy = vi.fn().mockResolvedValue(undefined);
    mockConfig.enableAutofixPrToolForPrompt = enableSpy;
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [
        { type: 'text', text: 'Run /autofix-pr after-fix o/r#9 --task t1' },
      ],
    });

    expect(enableSpy).toHaveBeenCalledWith(
      expect.stringContaining('Run /autofix-pr after-fix o/r#9 --task t1'),
    );
    expect(enableSpy.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(mockChat.sendMessageStream).mock.invocationCallOrder[0]!,
    );
  });

  it('activates autofix_pr before sending a scheduled /autofix-pr tick prompt to the model', async () => {
    pinLegacyLoop();
    const enableSpy = vi.fn().mockResolvedValue(undefined);
    mockConfig.enableAutofixPrToolForPrompt = enableSpy;
    let triggerCron:
      | ((job: {
          id: string;
          prompt: string;
          cronExpr: string;
          lastFiredAt: number;
        }) => void)
      | undefined;
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue({
      hasPendingWork: true,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn((cb) => {
        triggerCron = cb;
      }),
      stop: vi.fn(),
      list: vi.fn().mockReturnValue([]),
      getExitSummary: vi.fn().mockReturnValue(undefined),
    });
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(createEmptyStream())
      .mockResolvedValueOnce(createEmptyStream());

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start scheduler' }],
    });
    await vi.waitFor(() => expect(triggerCron).toBeDefined());
    enableSpy.mockClear();
    vi.mocked(mockChat.sendMessageStream).mockClear();

    triggerCron!({
      id: 'watch-1',
      prompt: 'Run /autofix-pr tick o/r#7 --task abc123',
      cronExpr: '*/2 * * * *',
      lastFiredAt: 1_750_000_000_000,
    });

    await vi.waitFor(() => {
      expect(enableSpy).toHaveBeenCalledWith(
        expect.stringContaining('Run /autofix-pr tick o/r#7 --task abc123'),
      );
    });
    expect(enableSpy.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(mockChat.sendMessageStream).mock.invocationCallOrder[0]!,
    );
  });
});
