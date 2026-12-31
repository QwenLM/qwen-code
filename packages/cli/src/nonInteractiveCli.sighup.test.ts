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

  it('aborts the in-flight turn when a SIGHUP arrives', async () => {
    const { mockConfig, mockSettings, mockLlmClient } = fixture;
    setupMetricsMock();
    const baseline = process.listenerCount('SIGHUP');
    let turnSignal: AbortSignal | undefined;
    mockLlmClient.sendMessageStream.mockImplementation(
      (_parts: unknown, signal: AbortSignal) => {
        turnSignal = signal;
        return (async function* () {
          // The model stream stays open until the run is aborted.
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          yield {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
          };
        })();
      },
    );

    const run = runNonInteractive(
      mockConfig,
      mockSettings,
      'hello',
      'sighup-effect',
    ).catch(() => undefined);
    await vi.waitFor(() => {
      expect(turnSignal).toBeDefined();
    });
    process.emit('SIGHUP', 'SIGHUP');
    await run;

    expect(turnSignal?.aborted).toBe(true);
    expect(process.listenerCount('SIGHUP')).toBe(baseline);
  });
});
