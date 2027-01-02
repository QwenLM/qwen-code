/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createNonInteractiveCliTestFixture,
  createStreamFromEvents,
  setupMetricsMock,
} from './non-interactive-cli.test-support.js';
import { LlmEventType } from '@qwen-code/qwen-code-core';
import { runNonInteractive } from './nonInteractiveCli.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('runNonInteractive SIGHUP shutdown', () => {
  let fixture: Awaited<ReturnType<typeof createNonInteractiveCliTestFixture>>;

  beforeEach(async () => {
    fixture = await createNonInteractiveCliTestFixture();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('routes SIGHUP to the same shutdown handler as SIGINT and SIGTERM', async () => {
    // A hangup (terminal closed, ssh dropped) must abort the run like Ctrl+C,
    // so in-flight shell tools are stopped instead of being orphaned.
    const { mockConfig, mockSettings, mockLlmClient } = fixture;
    setupMetricsMock();
    const onSpy = vi.spyOn(process, 'on');
    const offSpy = vi.spyOn(process, 'removeListener');
    mockLlmClient.sendMessageStream.mockImplementation(() =>
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
        },
      ]),
    );

    try {
      await runNonInteractive(
        mockConfig,
        mockSettings,
        'hello',
        'sighup-handler',
      );

      const handlerFor = (
        spy: typeof onSpy | typeof offSpy,
        signal: string,
      ): unknown => spy.mock.calls.find(([name]) => name === signal)?.[1];
      const shutdown = handlerFor(onSpy, 'SIGTERM');
      expect(shutdown).toBeTypeOf('function');
      expect(handlerFor(onSpy, 'SIGHUP')).toBe(shutdown);
      expect(handlerFor(offSpy, 'SIGHUP')).toBe(shutdown);
    } finally {
      onSpy.mockRestore();
      offSpy.mockRestore();
    }
  });

  it.each([
    ['SIGHUP', 129],
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'aborts the in-flight turn when %s arrives and exits with code %i',
    async (signal, expectedExitCode) => {
      const { mockConfig, mockSettings, mockLlmClient } = fixture;
      setupMetricsMock();
      const baseline = process.listenerCount(signal);
      let turnSignal: AbortSignal | undefined;
      mockLlmClient.sendMessageStream.mockImplementation(
        (_parts: unknown, abortSignal: AbortSignal) => {
          turnSignal = abortSignal;
          return (async function* () {
            // The model stream stays open until the run is aborted.
            await new Promise<void>((resolve) => {
              abortSignal.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
            yield {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 0 },
              },
            };
          })();
        },
      );

      const settled = runNonInteractive(
        mockConfig,
        mockSettings,
        'hello',
        `signal-effect-${signal}`,
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.waitFor(() => {
        expect(turnSignal).toBeDefined();
      });
      process.emit(signal, signal);
      const error = await settled;

      expect(turnSignal?.aborted).toBe(true);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        `process.exit(${expectedExitCode}) called`,
      );
      expect(process.exit).toHaveBeenCalledWith(expectedExitCode);
      expect(process.listenerCount(signal)).toBe(baseline);
    },
  );

  it.each([
    ['SIGHUP', 129],
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ] as const)(
    'preserves %s exit code %i on an active sessionTurn after Session aborts the turn controller first',
    async (signal, expectedExitCode) => {
      const { mockConfig, mockSettings, mockLlmClient } = fixture;
      setupMetricsMock();
      const baseline = process.listenerCount(signal);
      const turnController = new AbortController();
      let turnSignal: AbortSignal | undefined;

      // Mirror Session.setupSignalHandlers(), which registers before the turn
      // starts and aborts the turn controller before runNonInteractive's own
      // signal listener runs.
      const sessionListener = () => {
        turnController.abort();
      };
      process.on(signal, sessionListener);

      mockLlmClient.sendMessageStream.mockImplementation(
        (_parts: unknown, abortSignal: AbortSignal) => {
          turnSignal = abortSignal;
          return (async function* () {
            await new Promise<void>((resolve) => {
              abortSignal.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
            yield {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 0 },
              },
            };
          })();
        },
      );

      try {
        const settled = runNonInteractive(
          mockConfig,
          mockSettings,
          'hello',
          `session-turn-signal-${signal}`,
          {
            sessionTurn: true,
            abortController: turnController,
            recoverableCancellation: true,
          },
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        await vi.waitFor(() => {
          expect(turnSignal).toBeDefined();
        });
        expect(turnSignal).toBe(turnController.signal);
        process.emit(signal, signal);
        const error = await settled;

        expect(turnSignal?.aborted).toBe(true);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe(
          `process.exit(${expectedExitCode}) called`,
        );
        expect(process.exit).toHaveBeenCalledWith(expectedExitCode);
      } finally {
        process.removeListener(signal, sessionListener);
      }
      expect(process.listenerCount(signal)).toBe(baseline);
    },
  );
});
