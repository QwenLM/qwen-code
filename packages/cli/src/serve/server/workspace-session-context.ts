/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServeSessionContextStatus } from '@qwen-code/acp-bridge/status';
import type { DaemonWorkspaceSessionContext } from '@qwen-code/sdk';
import {
  SessionNotFoundError,
  SessionConflictError,
} from '../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';

type WorkspaceSessionContext =
  | ({ source: 'live' } & ServeSessionContextStatus)
  | Extract<DaemonWorkspaceSessionContext, { source: 'persisted' }>;

export async function readWorkspaceSessionContext(
  runtime: WorkspaceRuntime,
  sessionId: string,
  live: boolean,
): Promise<WorkspaceSessionContext> {
  if (live) {
    const context = await runtime.bridge.getSessionContextStatus(sessionId);
    return { ...context, source: 'live' };
  }
  const service = createWorkspaceRuntimeSessionService(runtime);
  const persisted = await service.readPersistedSessionContext(sessionId);
  if (persisted === 'conflict') throw new SessionConflictError(sessionId);
  if (!persisted) throw new SessionNotFoundError(sessionId);
  return {
    v: 1,
    source: 'persisted',
    sessionId,
    workspaceCwd: runtime.workspaceCwd,
    persisted,
  };
}
