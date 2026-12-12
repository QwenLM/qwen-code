/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import { generateSessionRecap } from '@qwen-code/qwen-code-core/services/sessionRecap.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const debugLogger = createDebugLogger('ACP_AGENT');

export interface SessionRecapHost {
  sessionOrThrow(sessionId: string): {
    assertHistoryContextAvailable(): void;
    getConfig(): Config;
  };
}

export async function handleSessionRecap(
  host: SessionRecapHost,
  params: Record<string, unknown>,
): Promise<{ sessionId: string; recap: string | null }> {
  // Generate a one-sentence "where did I leave off" summary.
  // Best-effort: returns `null` on short history or model failure.
  const sessionId = params['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  debugLogger.debug(`recap ext-method received for session=${sessionId}`);
  const session = host.sessionOrThrow(sessionId);
  session.assertHistoryContextAvailable();
  const config = session.getConfig();
  // v1: no cross-process abort plumbing. The bridge does not listen
  // for HTTP client disconnect and no AbortSignal is threaded through
  // the ext-method, so the LLM call in this child always runs to
  // completion. The only ceilings are the bridge's 60s
  // `SESSION_RECAP_TIMEOUT_MS` backstop and the transport-closed race
  // against ACP channel death. Acceptable because recap is short
  // (single-attempt side-query, `maxOutputTokens: 300`). A future
  // request-id-based cancel ext-method can plumb a real signal
  // end-to-end if the bandwidth cost ever becomes an issue.
  const recap = await generateSessionRecap(
    config,
    new AbortController().signal,
  );
  debugLogger.debug(
    `recap ext-method completed for session=${sessionId} result=${recap ? `len=${recap.length}` : 'null'}`,
  );
  return { sessionId, recap };
}
