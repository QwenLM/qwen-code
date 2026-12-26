/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import type { Config } from '../config/config.js';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  authorizedMemoryCatalog,
  getProjectedMemoryCatalogSnapshot,
  withoutAutoMemorySnapshots,
  type CatalogConfig,
} from '../memory/request-context.js';
import { getLiveContextSnapshot } from './live-conversation-context.js';
import {
  appendPermissionContext,
  getPermissionContextSnapshot,
} from './permission-context.js';
import type { ChatCompressionInfo } from './turn.js';

/**
 * Counts for a compression record whose snapshot appends the pending message
 * to the compacted history. Resume replays that snapshot and seeds its count
 * from the record, so the record counts the message; the live counts leave
 * it out because the next send adds it (#15486).
 */
export function withPendingMessageCounted(
  info: ChatCompressionInfo,
  pendingMessageTokens: number,
): ChatCompressionInfo {
  return {
    ...info,
    originalTokenCount: info.originalTokenCount + pendingMessageTokens,
    newTokenCount: info.newTokenCount + pendingMessageTokens,
  };
}

/**
 * The pending turn as a request sent on top of `history` carries it: with
 * the memory snapshot `LlmChat.getRequestHistoryForRoute` attaches when
 * `history` does not hold the current catalog, with the permission snapshot
 * it attaches when `history` does not hold the current approval mode, with
 * the live conversation context it attaches when `history` does not hold
 * `livePrompt`, and without replayed memory snapshots when there is no
 * catalog, since the request strips them. Estimates of what a send adds read
 * this so they match the request (#15486). Compression records pass no
 * `livePrompt`: the transcript does not store what a send attaches for it, so
 * a resumed session does not hold it and its next send adds it again.
 */
export function pendingContentAsSent(
  pending: Content,
  history: Content[],
  config: CatalogConfig & Pick<Config, 'getApprovalMode'>,
  permissionContextEnabled: boolean,
  livePrompt?: string,
): Content {
  const catalog = authorizedMemoryCatalog(config);
  const pendingHistory = [...history, pending];
  const snapshot = getProjectedMemoryCatalogSnapshot(
    config,
    pendingHistory,
    catalog,
  );
  const withSnapshot = snapshot
    ? { ...pending, parts: [...(pending.parts ?? []), snapshot] }
    : pending;
  const permissionSnapshot = permissionContextEnabled
    ? getPermissionContextSnapshot(pendingHistory, config.getApprovalMode())
    : undefined;
  const liveSnapshot = getLiveContextSnapshot(pendingHistory, livePrompt);
  const preview = [withSnapshot];
  for (const part of [permissionSnapshot, liveSnapshot]) {
    if (part) appendPermissionContext(preview, part);
  }
  const withContext = preview[0];
  if (catalog) return withContext;
  return (
    withoutAutoMemorySnapshots([withContext])[0] ?? {
      ...withContext,
      parts: [],
    }
  );
}

/**
 * The parts of `history` in `unaccountedParts` that the request carries: a
 * memory snapshot is stripped from it while the memory catalog is hidden.
 */
export function unaccountedPartsSent(
  history: Content[],
  unaccountedParts: WeakSet<Part>,
  config: CatalogConfig,
): Part[] {
  const catalogVisible = Boolean(authorizedMemoryCatalog(config));
  return history.flatMap((entry) =>
    (entry.parts ?? []).filter(
      (part) =>
        unaccountedParts.has(part) &&
        (catalogVisible ||
          part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] !== true),
    ),
  );
}
