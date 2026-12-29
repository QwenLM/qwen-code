/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, GenerateContentConfig, Part } from '@google/genai';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('FORKED_AGENT');

// ---------------------------------------------------------------------------
// CacheSafeParams — shared prompt-cache slot
// ---------------------------------------------------------------------------

/**
 * Snapshot of the main conversation's cache-critical parameters.
 * Captured after each successful main turn so forked queries share the same
 * prompt prefix (systemInstruction + history) for cache hits.
 */
export interface CacheSafeParams {
  /** Full generation config including systemInstruction and tools */
  generationConfig: GenerateContentConfig;
  /**
   * The whole curated conversation history with copied Content, parts arrays,
   * and Part objects. Nested functionResponse parts are copied too; leaf
   * payloads remain shared and must not be mutated.
   */
  history: Content[];
  /** Model identifier */
  model: string;
  /** Version number — increments when systemInstruction or tools change */
  version: number;
  /**
   * The session that saved these params. The slot is a process-global, so
   * in a multi-session daemon it can hold another session's params; readers
   * must match this against their own session id before trusting it, or a
   * forked query could be built from a different session's transcript
   * (cross-session content leak) (#9233).
   */
  sessionId?: string;
}

// Module-level slot written after each successful main turn.
let currentCacheSafeParams: CacheSafeParams | null = null;
let currentVersion = 0;

function clonePart(part: Part): Part {
  const fr = part.functionResponse as { parts?: unknown } | undefined;
  const nested = Array.isArray(fr?.parts) ? (fr.parts as Part[]) : undefined;
  if (!nested) return { ...part };
  return {
    ...part,
    functionResponse: {
      ...part.functionResponse,
      parts: nested.map((inner) => ({ ...inner })),
    },
  };
}

function copyHistoryContainers(history: Content[]): Content[] {
  return history.map((content) => ({
    ...content,
    ...(content.parts ? { parts: content.parts.map(clonePart) } : {}),
  }));
}

/**
 * Save cache-safe params after a successful main conversation turn.
 * Called from LlmClient.sendMessageStream() on successful completion.
 */
export function saveCacheSafeParams(
  generationConfig: GenerateContentConfig,
  history: Content[],
  model: string,
  sessionId?: string,
): void {
  const prevConfig = currentCacheSafeParams?.generationConfig;
  const sysChanged =
    !prevConfig ||
    JSON.stringify(prevConfig.systemInstruction) !==
      JSON.stringify(generationConfig.systemInstruction);
  const toolsChanged =
    !prevConfig ||
    JSON.stringify(prevConfig.tools) !== JSON.stringify(generationConfig.tools);

  if (sysChanged || toolsChanged) {
    currentVersion++;
  }

  currentCacheSafeParams = {
    generationConfig: structuredClone(generationConfig),
    history: copyHistoryContainers(history),
    model,
    version: currentVersion,
    sessionId,
  };
}

/**
 * Get the current cache-safe params, or null if not yet captured, owned by
 * another session, or saved for a different model. Production readers must pass
 * their session id; omitting it is retained for tests and callers that inspect
 * the raw process-global slot.
 */
export function getCacheSafeParams(
  expectedSessionId?: string,
  expectedModel?: string,
): CacheSafeParams | null {
  if (!currentCacheSafeParams) return null;
  if (
    expectedSessionId !== undefined &&
    currentCacheSafeParams.sessionId !== expectedSessionId
  ) {
    debugLogger.debug(
      `CacheSafeParams session_mismatch: requested=${expectedSessionId}, cached=${currentCacheSafeParams.sessionId ?? '(none)'}`,
    );
    return null;
  }
  if (
    expectedModel !== undefined &&
    currentCacheSafeParams.model !== expectedModel
  ) {
    return null;
  }
  return {
    generationConfig: structuredClone(currentCacheSafeParams.generationConfig),
    history: copyHistoryContainers(currentCacheSafeParams.history),
    model: currentCacheSafeParams.model,
    version: currentCacheSafeParams.version,
    sessionId: currentCacheSafeParams.sessionId,
  };
}

export function getCacheSafeParamsSessionId(): string | undefined {
  return currentCacheSafeParams?.sessionId;
}

/**
 * Clear cache-safe params (e.g., on session reset).
 */
export function clearCacheSafeParams(): void {
  currentCacheSafeParams = null;
}
