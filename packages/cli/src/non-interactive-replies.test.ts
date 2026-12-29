/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Keep this import first so its mocks are registered before importing core.
import {
  createNonInteractiveCliTestFixture,
  createStreamFromEvents,
  setupMetricsMock,
} from './non-interactive-cli.test-support.js';

import {
  LlmEventType,
  LoopType,
  type ServerLlmStreamEvent,
} from '@qwen-code/qwen-code-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonOutputAdapter } from './nonInteractive/io/JsonOutputAdapter.js';
import { runNonInteractive } from './nonInteractiveCli.js';

describe('replies in text output', () => {
  let fixture: Awaited<ReturnType<typeof createNonInteractiveCliTestFixture>>;

  beforeEach(async () => {
    fixture = await createNonInteractiveCliTestFixture();
    setupMetricsMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A run whose answer is followed by a turn for a Monitor event. */
  const answerThenEvent = (...later: ServerLlmStreamEvent[]) => {
    const { mockConfig, mockSettings, mockLlmClient, mockMonitorRegistry } =
      fixture;
    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      cb?.('Monitor update', 'Monitor event', {
        monitorId: 'mon_1',
        status: 'running',
        eventCount: 1,
      });
    });
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'The answer.' },
        ]),
      )
      .mockReturnValueOnce(createStreamFromEvents(later));
    return runNonInteractive(mockConfig, mockSettings, 'Prompt', 'prompt-id');
  };

  it('keeps the answer when a later turn fails', async () => {
    await expect(
      answerThenEvent({
        type: LlmEventType.Error,
        value: { error: { message: 'upstream is down' } },
      }),
    ).rejects.toThrow();

    expect(fixture.processStdoutSpy.mock.calls).toEqual([['The answer.\n']]);
  });

  it('does not print the reply of a later turn that loops', async () => {
    await expect(
      answerThenEvent(
        { type: LlmEventType.Content, value: 'Again.' },
        {
          type: LlmEventType.LoopDetected,
          value: { loopType: LoopType.TURN_TOOL_CALL_CAP },
        },
      ),
    ).resolves.toBe(1);

    expect(fixture.processStdoutSpy.mock.calls).toEqual([['The answer.\n']]);
  });

  it('leaves the reply of a turn before the prompt to its adapter', async () => {
    const { mockConfig, mockSettings, mockLlmClient } = fixture;
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'Hello, hook.' },
      ]),
    );
    const adapter = new JsonOutputAdapter(mockConfig);
    const emitResult = vi.spyOn(adapter, 'emitResult').mockReturnValue();

    await expect(
      runNonInteractive(mockConfig, mockSettings, 'Hook', 'prompt-id', {
        adapter,
      }),
    ).resolves.toBe(0);

    expect(emitResult).toHaveBeenCalledOnce();
    expect(fixture.processStdoutSpy).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'reports a run without text, but not a turn before the prompt (whole run: %s)',
    async (wholeRun) => {
      const { mockConfig, mockSettings, mockLlmClient } = fixture;
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );

      await expect(
        runNonInteractive(
          mockConfig,
          mockSettings,
          'Prompt',
          'prompt-id',
          wholeRun ? {} : { adapter: new JsonOutputAdapter(mockConfig) },
        ),
      ).resolves.toBe(0);

      const notice = ['The model returned no text.\n'];
      if (wholeRun) {
        expect(fixture.processStderrSpy.mock.calls).toContainEqual(notice);
      } else {
        expect(fixture.processStderrSpy.mock.calls).not.toContainEqual(notice);
      }
    },
  );
});
