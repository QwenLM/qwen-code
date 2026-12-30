/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import { BackgroundShellRegistry } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import type { LoadedSettings } from '../config/settings.js';
import type { runNonInteractive } from '../nonInteractiveCli.js';
import type { JsonOutputAdapterInterface } from './io/BaseJsonOutputAdapter.js';
import {
  nextPromptId,
  runWithSessionStartMessage,
} from './session-start-message.js';

let shells: BackgroundShellRegistry;
const config = {
  getSessionId: () => 'session',
  getModel: () => 'model',
  getOutputFormat: () => 'text',
  getIncludePartialMessages: () => false,
  getBackgroundShellRegistry: () => shells,
} as unknown as Config;
const settings = {} as LoadedSettings;

describe('nextPromptId', () => {
  it('counts up the turn number', () => {
    expect(nextPromptId('session########9')).toBe('session########10');
  });
});

describe('runWithSessionStartMessage', () => {
  const run = vi.fn<typeof runNonInteractive>();
  const start = (input: string) =>
    runWithSessionStartMessage(
      run,
      config,
      settings,
      'Hook message',
      input,
      'session########0',
    );
  const emitFromFirstTurn = (isError: boolean) =>
    run.mockImplementationOnce(
      async (_config, _settings, _input, _id, opts) => {
        (opts?.adapter as JsonOutputAdapterInterface).emitResult({
          isError,
          errorMessage: 'hook turn failed',
          durationMs: 0,
          apiDurationMs: 0,
          numTurns: 1,
        });
        return isError ? 1 : 0;
      },
    );

  beforeEach(() => {
    shells = new BackgroundShellRegistry();
    run.mockReset();
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runs the message as the only turn when there is no prompt', async () => {
    run.mockResolvedValueOnce(3);

    await expect(start('')).resolves.toBe(3);

    expect(run).toHaveBeenCalledExactlyOnceWith(
      config,
      settings,
      'Hook message',
      'session########0',
    );
  });

  it('runs the prompt as the next turn and prints only its answer', async () => {
    emitFromFirstTurn(false);
    run.mockResolvedValueOnce(0);

    await expect(start('Prompt')).resolves.toBe(0);

    expect(run.mock.calls.map((call) => call.slice(2, 4))).toEqual([
      ['Hook message', 'session########0'],
      ['Prompt', 'session########1'],
    ]);
    const abortController = run.mock.calls[0][4]?.shellHandoff?.abortController;
    expect(abortController).toBeInstanceOf(AbortController);
    expect(run.mock.calls[1][4]?.shellHandoff).toEqual({
      phase: 'prompt',
      abortController,
      events: [],
      notifications: [],
    });
    expect(run.mock.calls[1][4]?.adapter).toBeUndefined();
    expect(process.stdout.write).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'streams the hook result as one object (isError=%s)',
    async (isError) => {
      vi.spyOn(config, 'getOutputFormat').mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      emitFromFirstTurn(isError);
      run.mockResolvedValueOnce(0);

      await start('Prompt');

      expect(run).toHaveBeenCalledTimes(isError ? 1 : 2);
      expect(process.stdout.write).toHaveBeenCalledOnce();
      const [frame] = vi.mocked(process.stdout.write).mock.calls[0];
      expect(JSON.parse(frame.toString())).toMatchObject({
        type: 'result',
        is_error: isError,
      });
    },
  );

  it('ends the run with the error of a failed hook turn', async () => {
    emitFromFirstTurn(true);

    await expect(start('Prompt')).resolves.toBe(1);

    expect(run).toHaveBeenCalledOnce();
    expect(process.stderr.write).toHaveBeenCalledWith('hook turn failed\n');
  });
});
