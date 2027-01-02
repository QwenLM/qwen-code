/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import type { LoadedSettings } from '../config/settings.js';
import type { runNonInteractive } from '../nonInteractiveCli.js';
import type { ResultOptions } from './io/BaseJsonOutputAdapter.js';
import { JsonOutputAdapter } from './io/JsonOutputAdapter.js';
import { StreamJsonOutputAdapter } from './io/StreamJsonOutputAdapter.js';
import { subscribeToHeadlessChatRecordingFailures } from './chat-recording-failure.js';
import { OneShotTasks } from './one-shot-tasks.js';
import type { CLIMessage, CLISystemMessage } from './types.js';

/** The id of the turn after `promptId`, in the `<session>########<turn>` form. */
export function nextPromptId(promptId: string): string {
  const separator = promptId.lastIndexOf('#') + 1;
  return `${promptId.slice(0, separator)}${Number(promptId.slice(separator)) + 1}`;
}

// Text and JSON print the last turn's answer; an earlier turn shows only a failure.
class EarlierTurnOutputAdapter extends JsonOutputAdapter {
  readonly modLogs: CLISystemMessage[] = [];

  protected override emitMessageImpl(message: CLIMessage): void {
    super.emitMessageImpl(message);
    if (message.type === 'system' && message.subtype === 'ui_log')
      this.modLogs.push(message);
  }

  override emitResult(options: ResultOptions): void {
    if (options.isError) super.emitResult(options);
  }
}

/**
 * Runs the first message a SessionStart hook gave a headless run, then the
 * prompt, if any, as the next turn. A failed hook turn ends the run.
 */
export async function runWithSessionStartMessage(
  run: typeof runNonInteractive,
  config: Config,
  settings: LoadedSettings,
  message: string,
  input: string,
  promptId: string,
): Promise<number> {
  if (!input) return run(config, settings, message, promptId);

  const adapter =
    config.getOutputFormat() === OutputFormat.STREAM_JSON
      ? new StreamJsonOutputAdapter(config, config.getIncludePartialMessages())
      : new EarlierTurnOutputAdapter(config);
  const reported = new Map<string, Set<string>>();
  const oneShotTasks = new OneShotTasks(
    config.getBackgroundShellRegistry(),
    config.getMonitorRegistry(),
  );
  const unsubscribe = subscribeToHeadlessChatRecordingFailures(config, adapter);
  try {
    const exitCode = await run(config, settings, message, promptId, {
      adapter,
      promptFollows: true,
      oneShotTasks,
      modDiagnostics: { reported },
    }).finally(unsubscribe);
    if (exitCode !== 0) return exitCode;
    return await run(config, settings, input, nextPromptId(promptId), {
      oneShotTasks,
      modDiagnostics: {
        reported,
        earlierLogs:
          adapter instanceof EarlierTurnOutputAdapter
            ? adapter.modLogs
            : undefined,
      },
    });
  } finally {
    oneShotTasks.close();
  }
}
