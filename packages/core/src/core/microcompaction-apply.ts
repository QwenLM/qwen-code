/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reclamation side effects shared by pre-send microcompaction, /compress-fast
 * and the model-initiated prune tool: record the transcript edit, replace chat
 * history, disarm evicted FileReadCache entries, mark evicted memory bodies.
 */

import fsPromises from 'node:fs/promises';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { isManagedMemoryPath } from '../memory/paths.js';
import {
  formatMicrocompactionLog,
  microcompactHistory,
  type MicrocompactMeta,
  type ModelPruneRejection,
} from '../services/microcompaction/microcompact.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { LlmChat } from './llm-chat.js';

const debugLogger = createDebugLogger('MICROCOMPACTION_APPLY');

export interface ModelPruneOutcome {
  pruned: boolean;
  callId: string;
  replacementText?: string;
  tokensSaved?: number;
  rejection?: ModelPruneRejection;
}

/**
 * Surgically disarm FileReadCache entries for files evicted by
 * microcompaction. Falls back to a blanket clear() when a blanked read has
 * no path or worker invalidation fails. Local path-resolution failures target
 * only that path so one ghost file does not wipe unrelated cache entries.
 *
 * Shared by pre-send microcompaction, /compress-fast and the prune tool.
 */
export async function disarmFileReadCacheAfterEviction(
  config: Config,
  meta: MicrocompactMeta,
  logTag: string,
): Promise<void> {
  const fileReadCache = config.getFileReadCache();
  if (meta.unresolvedEvictedReads > 0) {
    debugLogger.debug(
      `[FILE_READ_CACHE] clear after ${logTag} ` +
        `(${meta.unresolvedEvictedReads} unresolved blanked read(s))`,
    );
    fileReadCache.clear();
    return;
  }
  if (meta.evictedReadPaths.length === 0) {
    return;
  }
  const executionEnvironment = config.getExecutionEnvironment();
  if (executionEnvironment) {
    try {
      await executionEnvironment.invalidateReadCache(meta.evictedReadPaths);
    } catch (error) {
      fileReadCache.clear();
      debugLogger.warn(
        'Execution cache invalidation after compression failed',
        error,
      );
    }
    return;
  }
  const statResults = await Promise.all(
    meta.evictedReadPaths.map((p) => fsPromises.stat(p).catch(() => undefined)),
  );
  let usedPathFallback = false;
  for (let i = 0; i < meta.evictedReadPaths.length; i++) {
    const stats = statResults[i];
    if (stats && fileReadCache.markReadEvictedFromHistory(stats)) {
      continue;
    }
    const evictedPath = meta.evictedReadPaths[i];
    if (evictedPath) {
      fileReadCache.invalidateByPath(evictedPath);
      usedPathFallback = true;
    }
  }
  if (usedPathFallback) {
    debugLogger.debug(
      `[FILE_READ_CACHE] disarmed fast-path by path for ` +
        `${meta.evictedReadPaths.length} file(s) after ${logTag}`,
    );
  } else {
    debugLogger.debug(
      `[FILE_READ_CACHE] disarmed fast-path for ` +
        `${meta.evictedReadPaths.length} file(s) after ${logTag}`,
    );
  }
}

export async function applyMicrocompactionResult(
  config: Config,
  targetChat: LlmChat,
  historyBefore: Content[],
  historyAfter: Content[],
  meta: MicrocompactMeta,
  logTag: string,
  recordToTranscript: boolean,
): Promise<void> {
  if (recordToTranscript) {
    config
      .getChatRecordingService()
      ?.recordMicrocompaction(historyBefore, historyAfter);
  }
  // setHistory conservatively clears loaded-skill tracking.
  targetChat.setHistory(historyAfter, targetChat.getCompletedToolCallIds(), {
    microcompactionBefore: historyBefore,
  });
  await disarmFileReadCacheAfterEviction(config, meta, logTag);
  const memoryManager = config.getMemoryManager();
  if (meta.unresolvedEvictedMemoryBodies > 0) {
    memoryManager.markAllMemoryBodiesEvictedFromHistory();
  } else {
    memoryManager.markMemoryBodiesEvictedFromHistory(
      meta.evictedMemoryBodies ?? [],
    );
  }
}

/**
 * Model-initiated single-call microcompaction: replaces one current-turn
 * tool result with a concise one-line summary via the shared reclamation
 * path so transcript recording, file-read cache disarming, and memory-body
 * eviction tracking stay consistent with automatic microcompaction.
 */
export async function pruneModelToolResult(
  config: Config,
  getMainChat: () => LlmChat | undefined,
  callId: string,
  summary: string,
  opts?: { chat?: LlmChat },
): Promise<ModelPruneOutcome> {
  const trimmedCallId = callId.trim();
  const mainChat = getMainChat();
  const targetChat = opts?.chat ?? mainChat;
  if (!targetChat) {
    return {
      pruned: false,
      callId: trimmedCallId,
      rejection: {
        reason: 'not_found',
        message: 'No active conversation history is available to prune.',
      },
    };
  }

  const projectRoot = config.getProjectRoot();
  const targetDir = config.getTargetDir?.() ?? projectRoot;
  const owner = config.getProjectMemoryOwner?.();
  const history = targetChat.getHistoryShallow?.() ?? targetChat.getHistory();
  const mcResult = microcompactHistory(
    history,
    null,
    config.getClearContextOnIdle(),
    {
      modelPrune: {
        callId: trimmedCallId,
        summary,
      },
      preserveReadFileResult: (filePath) =>
        isManagedMemoryPath(filePath, projectRoot, targetDir, owner),
    },
  );
  // `meta` is absent only when the plan rejected the target; a prune that
  // applied but estimated zero savings is still a prune.
  if (!mcResult.meta) {
    return {
      pruned: false,
      callId: trimmedCallId,
      rejection: mcResult.pruneRejection ?? {
        reason: 'not_found',
        message: `Tool result "${trimmedCallId}" could not be pruned.`,
      },
    };
  }

  const isMainChat = mainChat !== undefined && targetChat === mainChat;
  await applyMicrocompactionResult(
    config,
    targetChat,
    history,
    mcResult.history,
    mcResult.meta,
    'model-prune',
    isMainChat,
  );
  debugLogger.info(formatMicrocompactionLog(mcResult.meta));
  return {
    pruned: true,
    callId: mcResult.meta.prunedCallId ?? trimmedCallId,
    replacementText: mcResult.meta.replacementText,
    tokensSaved: mcResult.meta.tokensSaved,
  };
}
