/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { SESSION_TITLE_MAX_LENGTH } from '../services/sessionService.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { stripTerminalControlSequences } from '../utils/terminalSafe.js';
import { SessionStartSource, type HookOutput } from './types.js';

const debugLogger = createDebugLogger('SESSION_START_OUTPUTS');

// A title names a session when it is opened, not on the resets a running
// session goes through (`/clear`, compaction).
const TITLE_SOURCES: ReadonlySet<SessionStartSource> = new Set([
  SessionStartSource.Startup,
  SessionStartSource.Resume,
  SessionStartSource.Branch,
]);

/** The title a person or a hook gave the session; generated titles do not count. */
export function getCustomSessionTitle(config: Config): string | undefined {
  const recording = config.getChatRecordingService?.();
  if (recording?.getCurrentTitleSource() === 'auto') return undefined;
  return recording?.getCurrentCustomTitle();
}

/** Applies `sessionTitle` and `reloadSkills` from the SessionStart hooks, in hook order. */
export async function applySessionStartOutputs(
  config: Config,
  outputs: readonly HookOutput[],
  source: SessionStartSource,
): Promise<void> {
  let title: string | undefined;
  let reloadSkills = false;
  for (const { hookSpecificOutput: output } of outputs) {
    const raw = output?.['sessionTitle'];
    if (typeof raw === 'string') {
      const clean = stripTerminalControlSequences(raw)
        .replace(/\s+/g, ' ')
        .trim();
      if (clean.length > SESSION_TITLE_MAX_LENGTH) {
        debugLogger.warn(
          `Ignoring a SessionStart sessionTitle over ${SESSION_TITLE_MAX_LENGTH} characters`,
        );
      } else if (clean) {
        title = clean;
      }
    }
    if (output?.['reloadSkills'] === true) reloadSkills = true;
  }
  if (title && TITLE_SOURCES.has(source)) {
    await config
      .getChatRecordingService?.()
      ?.recordCustomTitle(title, 'manual');
  }
  if (reloadSkills) {
    try {
      await config.getSkillManager?.()?.refreshCache();
    } catch (error) {
      debugLogger.warn(`SessionStart reloadSkills failed: ${error}`);
    }
  }
}
