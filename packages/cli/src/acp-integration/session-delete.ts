/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type DeleteSessionRequest,
  type DeleteSessionResponse,
} from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { sessionIdContext } from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { normalizeSessionIdForLookup } from '../config/session-id.js';
import type { LoadedSettings } from '../config/settings.js';
import { fireSessionDeleteHook } from '../hooks/session-delete-hook.js';

const SESSION_ID_RE = /^[0-9a-fA-F-]{32,36}$/;

const debugLogger = createDebugLogger('ACP_AGENT');

/**
 * The agent state a delete needs — the live-session registry, the per-request
 * runtime pin, and the case-insensitive persisted-id lookup shared with
 * resume. All three are private to `QwenAgent`, so the handler reaches them
 * through this seam instead of moving them out of the agent.
 */
export interface SessionDeleteHost {
  config: Config;
  findLiveSession(sessionId: string): { getConfig(): Config } | undefined;
  closeLiveSession(sessionId: string): Promise<unknown>;
  runForRequest<T>(cwd: string, operation: (settings: LoadedSettings) => T): T;
  resolvePersistedSessionId(
    sessionService: SessionService,
    sessionId: string,
  ): Promise<string | undefined>;
}

export async function deleteSession(
  host: SessionDeleteHost,
  params: DeleteSessionRequest,
): Promise<DeleteSessionResponse> {
  if (
    typeof params.sessionId !== 'string' ||
    !SESSION_ID_RE.test(params.sessionId)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }

  const sessionId = normalizeSessionIdForLookup(params.sessionId);
  const liveSession = host.findLiveSession(sessionId);
  const metaCwd =
    typeof params._meta?.['cwd'] === 'string' &&
    params._meta['cwd'].trim().length > 0
      ? params._meta['cwd']
      : undefined;
  const cwd =
    liveSession?.getConfig().storage.getProjectRoot() ??
    metaCwd ??
    host.config.getTargetDir?.() ??
    process.cwd();

  if (liveSession) {
    await sessionIdContext.run(sessionId, () =>
      host.closeLiveSession(sessionId),
    );
  }

  const deletedId = await sessionIdContext.run(sessionId, () =>
    host.runForRequest(cwd, async (requestSettings) => {
      const worktreeRoot = requestSettings?.merged?.worktree?.root;
      const sessionService =
        worktreeRoot !== undefined
          ? new SessionService(cwd, { worktreeRoot })
          : new SessionService(cwd);
      const persistedSessionId = await host.resolvePersistedSessionId(
        sessionService,
        sessionId,
      );
      const targetId = persistedSessionId ?? sessionId;
      const removed = await sessionService.removeSession(targetId);
      return removed ? targetId : undefined;
    }),
  );

  if (deletedId) {
    fireSessionDeleteHook(host.config, deletedId, debugLogger);
  }
  return {};
}
