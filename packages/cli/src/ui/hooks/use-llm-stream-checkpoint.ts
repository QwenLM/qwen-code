/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, type RefObject } from 'react';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config, LlmClient, Storage } from '@qwen-code/qwen-code-core';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import {
  getErrorMessage,
  isNodeError,
} from '@qwen-code/qwen-code-core/utils/errors.js';
import type { HistoryItem } from '../types.js';
import { prepareHistoryForCheckpoint } from './useHistoryManager.js';
import type { TrackedToolCall } from './useReactToolScheduler.js';

export interface UseRestorableToolCallCheckpointsOptions {
  toolCalls: TrackedToolCall[];
  config: Config;
  storage: Storage;
  llmClient: LlmClient | undefined;
  historyRef: RefObject<HistoryItem[]>;
  editToolNames: ReadonlySet<string>;
  onDebugMessage: (message: string) => void;
}

/**
 * Persists a single compacted checkpoint JSON per awaiting-approval edit tool
 * call. Reads UI history through `historyRef` rather than subscribing to
 * `history` directly so unrelated history appends while a tool awaits approval
 * do not rewrite duplicate checkpoints.
 */
export function useRestorableToolCallCheckpoints({
  toolCalls,
  config,
  storage,
  llmClient,
  historyRef,
  editToolNames,
  onDebugMessage,
}: UseRestorableToolCallCheckpointsOptions): void {
  const checkpointedCallIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const saveRestorableToolCalls = async () => {
      if (!config.getFileCheckpointingEnabled()) {
        return;
      }
      const awaitingCallIds = new Set<string>();
      const restorableToolCalls = toolCalls.filter((toolCall) => {
        if (
          editToolNames.has(toolCall.request.name) &&
          toolCall.status === 'awaiting_approval' &&
          !toolCall.request.isClientInitiated
        ) {
          awaitingCallIds.add(toolCall.request.callId);
          return !checkpointedCallIdsRef.current.has(toolCall.request.callId);
        }
        return false;
      });

      // Prune completed/cancelled call IDs so the tracking set stays bounded.
      for (const id of checkpointedCallIdsRef.current) {
        if (!awaitingCallIds.has(id)) {
          checkpointedCallIdsRef.current.delete(id);
        }
      }

      if (restorableToolCalls.length === 0) {
        return;
      }

      const checkpointDir = storage.getProjectTempCheckpointsDir();
      if (!checkpointDir) {
        return;
      }

      const pendingCheckpoints: Array<{
        toolCall: (typeof restorableToolCalls)[number];
        filePath: string;
      }> = [];
      for (const toolCall of restorableToolCalls) {
        const filePath = (toolCall.request.args['file_path'] ??
          toolCall.request.args['notebook_path']) as string;
        if (!filePath) {
          onDebugMessage(
            `Skipping restorable tool call due to missing file_path: ${toolCall.request.name}`,
          );
          continue;
        }
        checkpointedCallIdsRef.current.add(toolCall.request.callId);
        pendingCheckpoints.push({ toolCall, filePath });
      }

      if (pendingCheckpoints.length === 0) {
        return;
      }

      // Snapshot before any await: `historyRef.current` can advance while
      // mkdir is in flight (an approval completing, a session switch), and a
      // checkpoint must pair this call with the history it was raised against.
      const checkpointHistory = prepareHistoryForCheckpoint(historyRef.current);

      try {
        await fs.mkdir(checkpointDir, { recursive: true });
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'EEXIST') {
          for (const { toolCall } of pendingCheckpoints) {
            checkpointedCallIdsRef.current.delete(toolCall.request.callId);
          }
          onDebugMessage(
            `Failed to create checkpoint directory: ${getErrorMessage(error)}`,
          );
          return;
        }
      }

      for (const { toolCall, filePath } of pendingCheckpoints) {
        const callId = toolCall.request.callId;
        try {
          const promptId = toolCall.request.prompt_id;
          const timestamp = new Date()
            .toISOString()
            .replace(/:/g, '-')
            .replace(/\./g, '_');
          const toolName = toolCall.request.name;
          const fileName = path.basename(filePath);
          const toolCallWithSnapshotFileName = `${timestamp}-${fileName}-${toolName}.json`;
          const clientHistory = llmClient?.getHistoryShallow();
          // JSON.stringify drops the Symbol-keyed prompt identity, so
          // persist it as a parallel array for /restore to re-mark against.
          const promptIds = clientHistory?.map(
            (content) => getApiHistoryPromptId(content) ?? null,
          );
          const toolCallWithSnapshotFilePath = path.join(
            checkpointDir,
            toolCallWithSnapshotFileName,
          );

          await atomicWriteJSON(
            toolCallWithSnapshotFilePath,
            {
              history: checkpointHistory,
              clientHistory,
              ...(promptIds?.some(Boolean) ? { promptIds } : {}),
              toolCall: {
                callId,
                name: toolCall.request.name,
                args: toolCall.request.args,
              },
              promptId,
              filePath,
            },
            { flush: false },
          );
        } catch (error) {
          checkpointedCallIdsRef.current.delete(callId);
          onDebugMessage(
            `Failed to create checkpoint for ${filePath}: ${getErrorMessage(
              error,
            )}. This may indicate a problem with file system permissions.`,
          );
        }
      }
    };
    void saveRestorableToolCalls();
  }, [
    toolCalls,
    config,
    onDebugMessage,
    llmClient,
    storage,
    historyRef,
    editToolNames,
  ]);
}
