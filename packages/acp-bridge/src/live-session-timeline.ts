/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';

export interface PreloadedSessionTimeline {
  recencyAt?: string;
  lastUserPromptAt?: string;
}

export async function preloadRestoredSessionTimeline(
  workspaceCwd: string,
  sessionId: string,
  runtimeBaseDir: string | undefined,
): Promise<PreloadedSessionTimeline> {
  const service = new SessionService(workspaceCwd, { runtimeBaseDir });
  const [recencyAt, lastUserPromptAt] = await Promise.all([
    service.getSessionRecencyAt(sessionId).catch(() => undefined),
    service
      .getLastUserPromptAt(sessionId, 'active', { preferCache: true })
      .catch(() => undefined),
  ]);
  return {
    ...(recencyAt !== undefined ? { recencyAt } : {}),
    ...(lastUserPromptAt !== undefined ? { lastUserPromptAt } : {}),
  };
}

export async function clearLiveSessionPromptTime(
  entry: { sessionId: string; workspaceCwd: string; lastUserPromptAt?: string },
  runtimeBaseDir: string | undefined,
): Promise<void> {
  entry.lastUserPromptAt = undefined;
  await new SessionService(entry.workspaceCwd, { runtimeBaseDir })
    .setLastUserPromptAt(entry.sessionId, undefined)
    .catch(() => undefined);
}
