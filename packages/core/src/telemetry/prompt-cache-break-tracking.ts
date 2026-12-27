/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import {
  createDebugLogger,
  isDebugLogFileEnabled,
} from '../utils/debugLogger.js';
import { isInternalPromptId } from '../utils/internalPromptIds.js';
import { isSideRequest } from '../utils/side-request-context.js';
import {
  MAIN_SOURCE,
  subagentIdentityContext,
  subagentNameContext,
} from '../utils/subagentNameContext.js';
import {
  formatPromptCacheBreak,
  PromptCacheBreakTracker,
  reportedCachedTokens,
  type PromptCacheRequest,
} from './prompt-cache-break.js';

const debugLogger = createDebugLogger('PROMPT_CACHE');

// Each tracker keeps one hash per history entry; a cap keeps many short-lived
// sub-agents from growing the map without bound. The oldest entry goes first.
const MAX_TRACKED_CHATS = 10;

interface TrackedChat {
  readonly sessionId: string;
  readonly agentKey: string;
  readonly tracker: PromptCacheBreakTracker;
}

const trackedChats = new Map<string, TrackedChat>();

export type CompletePromptCacheCheck = (
  usage: GenerateContentResponseUsageMetadata | undefined,
) => void;

/**
 * Starts the check for one model request: call it before the request is sent,
 * while the caller's async context is still active, and call the returned
 * function once the response finished successfully. Returns undefined when the
 * request is not a chat's own (an internal prompt id, a side request) or when
 * the debug log is off.
 */
export function beginPromptCacheBreakCheck({
  sessionId,
  promptId,
  request,
  cacheLifetimeMs,
}: {
  sessionId: string;
  promptId: string;
  /** Read only after a successful response that reports a cached count. */
  request: () => PromptCacheRequest;
  cacheLifetimeMs?: number;
}): CompletePromptCacheCheck | undefined {
  if (!isPromptCacheBreakCheckEnabled()) return undefined;
  if (isInternalPromptId(promptId) || isSideRequest()) return undefined;
  const agentKey = currentAgentKey();
  const label = subagentNameContext.getStore() || MAIN_SOURCE;
  const { tracker } = trackedChat(sessionId, agentKey);
  const attempt = tracker.beginAttempt(request, { cacheLifetimeMs });
  return (usage) => {
    const result = tracker.completeAttempt(attempt, {
      cachedTokens: reportedCachedTokens(usage),
      now: Date.now(),
    });
    if (result) debugLogger.debug(formatPromptCacheBreak(result, label));
  };
}

/**
 * Records an intended history rewrite (compaction, microcompaction) that the
 * caller has installed in a chat owned by `chatConfig`, for the agent in the
 * current async context, so the next drop it explains is labelled as
 * expected. The session is `chatConfig.getSessionId()`, the id the wrapper
 * keys its trackers by.
 */
export function notePromptCacheRewrite(
  reason: string,
  chatConfig: Pick<Config, 'getSessionId'>,
): void {
  if (trackedChats.size === 0) return;
  const sessionId = chatConfig.getSessionId();
  const agentKey = currentAgentKey();
  for (const chat of trackedChats.values()) {
    if (chat.agentKey === agentKey && chat.sessionId === sessionId) {
      chat.tracker.noteHistoryRewrite(reason);
    }
  }
}

/**
 * Drops the trackers of a sub-agent invocation whose run has ended, as Claude
 * Code does when an agent run ends, so ended runs do not push live chats out
 * of the registry.
 */
export function forgetPromptCacheBreakAgent(agentId: string): void {
  for (const [key, chat] of trackedChats) {
    if (chat.agentKey === agentId) trackedChats.delete(key);
  }
}

/** Test hook: forget every tracked chat. */
export function resetPromptCacheBreakTracking(): void {
  trackedChats.clear();
}

function isPromptCacheBreakCheckEnabled(): boolean {
  try {
    return isDebugLogFileEnabled() && debugLogger.isEnabled();
  } catch {
    return false;
  }
}

// A sub-agent invocation has its own id; a forked helper may carry only a name.
function currentAgentKey(): string {
  return (
    subagentIdentityContext.getStore()?.id ??
    (subagentNameContext.getStore() || MAIN_SOURCE)
  );
}

function trackedChat(sessionId: string, agentKey: string): TrackedChat {
  const key = `${sessionId}\u0000${agentKey}`;
  const existing = trackedChats.get(key);
  if (existing) return existing;
  while (trackedChats.size >= MAX_TRACKED_CHATS) {
    const oldest = trackedChats.keys().next().value;
    if (oldest === undefined) break;
    trackedChats.delete(oldest);
  }
  const chat = { sessionId, agentKey, tracker: new PromptCacheBreakTracker() };
  trackedChats.set(key, chat);
  return chat;
}
