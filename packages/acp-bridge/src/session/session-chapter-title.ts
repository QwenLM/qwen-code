/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionChapterTitleParams } from '@qwen-code/acp-protocol/child/families/generation.js';
import { SessionNotFoundError } from '../bridgeErrors.js';
import type { AcpSessionBridge } from '../bridgeTypes.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';

type ChapterTitleState = {
  cached: Map<string, { title: string | null; expiresAt: number }>;
  pending?: { key: string; result: Promise<string | null> };
};

export function createSessionChapterTitleHandler<
  Entry extends { closing: boolean },
>(deps: {
  sessions: ReadonlyMap<string, Entry>;
  resolveTrustedClientId: (entry: Entry, clientId?: string) => void;
  assertSessionResetNotPending: (sessionId: string) => void;
  beginSideRequest: (entry: Entry) => () => void;
  requestSessionStatus: (
    sessionId: string,
    method: typeof SERVE_CONTROL_EXT_METHODS.sessionChapterTitle,
    params: Omit<SessionChapterTitleParams, 'sessionId'>,
    timeoutMs: number,
  ) => Promise<{ title: string | null }>;
}): NonNullable<AcpSessionBridge['generateSessionChapterTitle']> {
  const chapterTitles = new WeakMap<Entry, ChapterTitleState>();
  return async (sessionId, { cacheKey, dialogue }, context) => {
    const entry = deps.sessions.get(sessionId);
    if (!entry || entry.closing) throw new SessionNotFoundError(sessionId);
    deps.resolveTrustedClientId(entry, context?.clientId);
    deps.assertSessionResetNotPending(sessionId);
    let state = chapterTitles.get(entry);
    if (!state) {
      state = { cached: new Map() };
      chapterTitles.set(entry, state);
    }
    const { cached, pending } = state;
    const hit = cached.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) return hit.title;
    if (pending) return pending.key === cacheKey ? pending.result : null;

    const endSideRequest = deps.beginSideRequest(entry);
    const result = deps
      .requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionChapterTitle,
        { dialogue },
        10_000,
      )
      .then(({ title }) => {
        cached.delete(cacheKey);
        cached.set(cacheKey, {
          title,
          expiresAt: Date.now() + (title === null ? 30_000 : 600_000),
        });
        if (cached.size > 64) cached.delete(cached.keys().next().value!);
        return title;
      })
      .finally(() => {
        state.pending = undefined;
        endSideRequest();
      });
    state.pending = { key: cacheKey, result };
    return result;
  };
}
