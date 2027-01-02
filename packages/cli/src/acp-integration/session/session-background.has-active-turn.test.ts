/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  mockChat,
  session,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

describe('Session hasActiveTurn', () => {
  setupSessionTests();

  it('reports no active turn while the close gate is held', () => {
    expect(session.hasActiveTurn()).toBe(false);
    expect(session.isTurnIdle()).toBe(true);
    const releaseClose = session.beginClose();
    expect(session.hasActiveTurn()).toBe(false);
    expect(session.isTurnIdle()).toBe(false);
    releaseClose();
    expect(session.isTurnIdle()).toBe(true);
  });

  it('reports an active turn while a prompt is in flight', async () => {
    let resolveStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      resolveStream = resolve;
    });
    mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
      await streamGate;
      return createEmptyStream();
    });

    const prompt = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'hello' }],
    });
    await vi.waitFor(() => expect(session.hasActiveTurn()).toBe(true));
    expect(session.isTurnIdle()).toBe(false);

    resolveStream();
    await prompt;
    expect(session.hasActiveTurn()).toBe(false);
    expect(session.isTurnIdle()).toBe(true);
  });

  it('reports an active turn from a non-prompt source under the close gate', async () => {
    const internals = session as unknown as {
      notificationProcessing: boolean;
      notificationCompletion: Promise<void> | null;
    };
    let resolveNotification!: () => void;
    internals.notificationProcessing = true;
    internals.notificationCompletion = new Promise<void>((resolve) => {
      resolveNotification = resolve;
    });

    expect(session.hasActiveTurn()).toBe(true);
    const releaseClose = session.beginClose();
    expect(session.hasActiveTurn()).toBe(true);
    expect(session.isTurnIdle()).toBe(false);

    releaseClose();
    resolveNotification();
    internals.notificationProcessing = false;
    internals.notificationCompletion = null;

    expect(session.hasActiveTurn()).toBe(false);
    expect(session.isTurnIdle()).toBe(true);
  });
});
