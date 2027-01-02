/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionIdCaseConflictError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { SessionConflictError } from '../../acp-session-bridge.js';
import type { createWorkspaceRuntimeSessionService } from '../../workspace-runtime-storage.js';

export async function sessionMatchesAnyState(
  service: ReturnType<typeof createWorkspaceRuntimeSessionService>,
  sessionId: string,
  ignoreCase = false,
): Promise<string | undefined> {
  if (await service.sessionExistsInAnyState(sessionId)) return sessionId;
  if (!ignoreCase) return undefined;
  try {
    return await service.findSessionIdIgnoringCase(sessionId);
  } catch (error) {
    if (error instanceof SessionIdCaseConflictError)
      throw new SessionConflictError(sessionId);
    throw error;
  }
}
