/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, useSyncExternalStore } from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { useTranscriptStore } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  transcriptBlocksToLocalizedMessages,
  type Translator,
} from '../adapters/localizedMessages';
import { readReportedArtifacts } from '../adapters/reported-artifacts';
import { extractPendingPermission } from '../adapters/transcriptAdapter';
import { assistantBlockRendersAsSystemNotice } from '../adapters/transcriptToMessages';
import type { Message, PermissionRequest } from '../adapters/types';
import { settledAgentRunKey } from '../components/workspace-agents/use-session-agent-runs';
import { isAutomaticTriggerSource } from '../utils/automatic-trigger.js';
import { parseContextCompressionMeta } from '../utils/contextCompression';
import { filterModelSwitchMessages } from '../utils/modelSwitchMessages';
import { getRetryableTurnError } from '../utils/promptAdmission';
import { getLatestUserBlock } from '../utils/userBlocks';
import {
  getBackgroundAgentResolutions,
  subscribeBackgroundAgentResolutions,
} from './background-agent-resolutions.js';
import {
  reconcileBackgroundAgentResolutions,
  type BackgroundAgentResolution,
} from './useMessages.js';

const EMPTY_MESSAGES: readonly Message[] = Object.freeze([]);
const EMPTY_BLOCKS: readonly DaemonTranscriptBlock[] = Object.freeze([]);

export function subscribeTranscriptStore(
  store: { subscribe?: (listener: () => void) => () => void },
  listener: () => void,
): () => void {
  return typeof store.subscribe === 'function'
    ? store.subscribe(listener)
    : () => {};
}

export interface UseAppTranscriptSummaryOptions {
  readonly t: Translator;
  readonly sessionId: string | undefined;
  readonly failedPromptMessageId: string | null;
  readonly failedPromptRetryMatches?: (
    blocks: readonly DaemonTranscriptBlock[],
  ) => boolean;
  readonly failedPromptRetryKey: string;
}

export interface AppTranscriptSummary {
  readonly hasVisibleMessages: boolean;
  /**
   * Whether the raw projection is non-empty, before the model-switch filter.
   * The welcome placeholder gates on this, not on `hasVisibleMessages`.
   */
  readonly hasProjectedMessages: boolean;
  readonly rawPendingApproval: PermissionRequest | null;
  readonly retryableTurnError: DaemonTranscriptBlock | undefined;
  readonly failedPromptRetryIsCurrent: boolean;
  readonly latestUserBlockForFailedPrompt: DaemonTranscriptBlock | undefined;
  readonly settledAgentRunsKey: string;
  readonly attachmentActivityKey: string;
  readonly toolActivityMessages: readonly Message[];
  readonly compressionReconcileBlocks: readonly DaemonTranscriptBlock[];
}

export interface AppTranscriptSummaryResult {
  readonly summary: AppTranscriptSummary;
  readonly getLatestMessages: () => Message[];
}

export function getFallbackUserTurnStartedAt(
  blocks: readonly DaemonTranscriptBlock[],
): number | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block?.kind === 'user' && !block.parentToolCallId) {
      return block.serverTimestamp ?? block.clientReceivedAt ?? block.createdAt;
    }
  }
  return undefined;
}

function findUnresolvedPermissionBlock(
  blocks: readonly DaemonTranscriptBlock[],
): DaemonTranscriptBlock | undefined {
  for (const block of blocks) {
    if (block.kind === 'permission' && !block.resolved) {
      return block;
    }
  }
  return undefined;
}

function computeTranscriptVisibility(
  blocks: readonly DaemonTranscriptBlock[],
  t: Translator,
): { hasProjectedMessages: boolean; hasVisibleMessages: boolean } {
  if (blocks.length === 0) {
    return { hasProjectedMessages: false, hasVisibleMessages: false };
  }
  for (const block of blocks) {
    if (block.kind === 'user' && !block.parentToolCallId) {
      return { hasProjectedMessages: true, hasVisibleMessages: true };
    }
  }
  // No top-level user turn: fall back to the projection the transcript renders.
  // The filtered count drives the empty state, so a session whose only records
  // are filtered notices still counts as empty; the raw count is what the
  // welcome placeholder gates on.
  const projected = transcriptBlocksToLocalizedMessages(blocks, t);
  return {
    hasProjectedMessages: projected.length > 0,
    hasVisibleMessages: filterModelSwitchMessages(projected).length > 0,
  };
}

function computeAttachmentAndToolSignatures(
  blocks: readonly DaemonTranscriptBlock[],
): {
  toolSignature: string;
  attachmentSignature: string;
} {
  const toolParts: string[] = [];
  const attachmentParts: string[] = [];
  let hasPlanOrTodoCandidate = false;
  let userAfterPlanOrTodo = false;

  for (const block of blocks) {
    switch (block.kind) {
      case 'tool': {
        hasPlanOrTodoCandidate = true;
        userAfterPlanOrTodo = false;
        const entry = `t:${block.id}:${block.updatedAt}:${block.status}:${block.subagentSessionReady ? 1 : 0}`;
        toolParts.push(entry);
        attachmentParts.push(entry);
        break;
      }
      case 'status': {
        hasPlanOrTodoCandidate = true;
        userAfterPlanOrTodo = false;
        toolParts.push(`s:${block.id}:${block.updatedAt}`);
        break;
      }
      case 'user': {
        const source =
          block.meta && typeof block.meta['source'] === 'string'
            ? block.meta['source']
            : undefined;
        if (source && isAutomaticTriggerSource(source)) {
          toolParts.push(`a:${block.id}:${source}`);
        }
        if (
          (block.images && block.images.length > 0) ||
          (block.files && block.files.length > 0) ||
          (block.resourceLinks && block.resourceLinks.length > 0)
        ) {
          attachmentParts.push(
            `u:${block.id}:${block.images?.length ?? 0}:${block.files?.length ?? 0}:${block.resourceLinks?.length ?? 0}`,
          );
        }
        if (hasPlanOrTodoCandidate && !block.parentToolCallId) {
          userAfterPlanOrTodo = true;
        }
        break;
      }
      case 'user_shell': {
        if (hasPlanOrTodoCandidate) {
          userAfterPlanOrTodo = true;
        }
        break;
      }
      case 'assistant': {
        if (assistantBlockRendersAsSystemNotice(block)) {
          toolParts.push(`n:${block.id}:${block.updatedAt}`);
        }
        const reported = readReportedArtifacts(block.meta);
        if (reported.length > 0) {
          toolParts.push(`r:${block.id}:${reported.length}`);
        }
        break;
      }
      default:
        break;
    }
  }

  const toolSignature =
    toolParts.length === 0
      ? ''
      : `${toolParts.join('|')}|ua:${userAfterPlanOrTodo ? 1 : 0}`;
  const attachmentSignature = attachmentParts.join('|');
  return { toolSignature, attachmentSignature };
}

function computeCompressionReconcileSlice(
  blocks: readonly DaemonTranscriptBlock[],
): {
  signature: string;
  slice: readonly DaemonTranscriptBlock[];
} {
  let newestCompressionIndex = -1;
  let newestCompressionBlock: DaemonTranscriptBlock | undefined;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block?.kind !== 'assistant') continue;
    const meta = parseContextCompressionMeta(
      block.meta?.['contextCompression'],
    );
    if (meta?.phase === 'done') {
      newestCompressionIndex = i;
      newestCompressionBlock = block;
      break;
    }
  }
  if (!newestCompressionBlock) {
    return { signature: '', slice: EMPTY_BLOCKS };
  }
  let postUsageBlock: DaemonTranscriptBlock | undefined;
  for (let i = newestCompressionIndex + 1; i < blocks.length; i++) {
    const block = blocks[i];
    if (
      block?.kind === 'assistant' &&
      block.usage !== undefined &&
      block.parentToolCallId === undefined
    ) {
      postUsageBlock = block;
      break;
    }
  }
  if (postUsageBlock) {
    return {
      signature: `${newestCompressionBlock.id}:u:${postUsageBlock.id}`,
      slice: [newestCompressionBlock, postUsageBlock],
    };
  }
  return {
    signature: newestCompressionBlock.id,
    slice: [newestCompressionBlock],
  };
}

function sameRetryableError(
  a: DaemonTranscriptBlock | undefined,
  b: DaemonTranscriptBlock | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== 'error' || b.kind !== 'error') return false;
  return (
    a.id === b.id &&
    a.text === b.text &&
    a.errorKind === b.errorKind &&
    a.source === b.source
  );
}

/**
 * Sparse transcript subscription for the top-level `App` shell.
 *
 * Ordinary text prompts, assistant deltas, and thought blocks leave every
 * field in `AppTranscriptSummary` unchanged, so `useSyncExternalStore` returns
 * the exact previous reference and React skips re-rendering `App`.
 */
export function useAppTranscriptSummary(
  options: UseAppTranscriptSummaryOptions,
): AppTranscriptSummaryResult {
  const store = useTranscriptStore();
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const projectedCacheRef = useRef<{
    blocks: readonly DaemonTranscriptBlock[] | undefined;
    t: Translator | undefined;
    resolutions: ReadonlyMap<string, BackgroundAgentResolution> | undefined;
    messages: Message[];
  }>({ blocks: undefined, t: undefined, resolutions: undefined, messages: [] });

  const projectBlocks = useCallback(
    (blocks: readonly DaemonTranscriptBlock[], t: Translator): Message[] => {
      // The reconciliation probe runs only in the transcript leaves; apply the
      // overlay it publishes so root task-activity surfaces see resolved agents
      // even when the underlying tool block never flips terminal.
      const resolutions = getBackgroundAgentResolutions(
        optionsRef.current.sessionId,
      );
      const cache = projectedCacheRef.current;
      if (
        cache.blocks === blocks &&
        cache.t === t &&
        cache.resolutions === resolutions
      ) {
        return cache.messages;
      }
      const projected = transcriptBlocksToLocalizedMessages(blocks, t);
      const messages = resolutions
        ? reconcileBackgroundAgentResolutions(projected, resolutions)
        : projected;
      cache.blocks = blocks;
      cache.t = t;
      cache.resolutions = resolutions;
      cache.messages = messages;
      return messages;
    },
    [],
  );

  const getLatestMessages = useCallback((): Message[] => {
    return projectBlocks(store.getSnapshot().blocks, optionsRef.current.t);
  }, [projectBlocks, store]);

  const memoRef = useRef<{
    blocks: readonly DaemonTranscriptBlock[] | undefined;
    optionsKey: string;
    t: Translator | undefined;
    resolutions: ReadonlyMap<string, BackgroundAgentResolution> | undefined;
    permissionBlock: DaemonTranscriptBlock | undefined;
    permissionUpdatedAt: number | undefined;
    toolSignature: string;
    toolMessages: readonly Message[];
    compressionSignature: string;
    compressionBlocks: readonly DaemonTranscriptBlock[];
    summary: AppTranscriptSummary | undefined;
  }>({
    blocks: undefined,
    optionsKey: '',
    t: undefined,
    resolutions: undefined,
    permissionBlock: undefined,
    permissionUpdatedAt: undefined,
    toolSignature: '',
    toolMessages: EMPTY_MESSAGES,
    compressionSignature: '',
    compressionBlocks: EMPTY_BLOCKS,
    summary: undefined,
  });

  const getSnapshot = useCallback((): AppTranscriptSummary => {
    const opts = optionsRef.current;
    const blocks = store.getSnapshot().blocks;
    const optionsKey = `${opts.sessionId ?? ''}\0${opts.failedPromptMessageId ?? ''}\0${opts.failedPromptRetryKey}`;

    const resolutions = getBackgroundAgentResolutions(opts.sessionId);
    const memo = memoRef.current;
    if (
      memo.summary !== undefined &&
      memo.blocks === blocks &&
      memo.optionsKey === optionsKey &&
      memo.t === opts.t &&
      memo.resolutions === resolutions
    ) {
      return memo.summary;
    }

    const prev = memo.summary;

    const { hasProjectedMessages, hasVisibleMessages } =
      computeTranscriptVisibility(blocks, opts.t);

    const permissionBlock = findUnresolvedPermissionBlock(blocks);
    const rawPendingApproval =
      prev !== undefined &&
      permissionBlock === memo.permissionBlock &&
      permissionBlock?.updatedAt === memo.permissionUpdatedAt
        ? prev.rawPendingApproval
        : permissionBlock
          ? extractPendingPermission(blocks)
          : null;

    const retryableTurnError = getRetryableTurnError(blocks);
    const stableRetryableTurnError =
      prev && sameRetryableError(prev.retryableTurnError, retryableTurnError)
        ? prev.retryableTurnError
        : retryableTurnError;

    const failedPromptRetryIsCurrent = Boolean(
      opts.failedPromptRetryMatches?.(blocks),
    );

    const latestUserBlockForFailedPrompt =
      opts.failedPromptMessageId !== null
        ? getLatestUserBlock(blocks)
        : undefined;

    const settledAgentRunsKey = settledAgentRunKey(blocks);

    const { toolSignature, attachmentSignature } =
      computeAttachmentAndToolSignatures(blocks);

    let toolActivityMessages = memo.toolMessages;
    if (toolSignature === '') {
      toolActivityMessages = EMPTY_MESSAGES;
    } else if (
      toolSignature !== memo.toolSignature ||
      opts.t !== memo.t ||
      resolutions !== memo.resolutions
    ) {
      toolActivityMessages = projectBlocks(blocks, opts.t);
    }

    const compression = computeCompressionReconcileSlice(blocks);
    const compressionReconcileBlocks =
      compression.signature === memo.compressionSignature
        ? memo.compressionBlocks
        : compression.slice;

    memo.blocks = blocks;
    memo.optionsKey = optionsKey;
    memo.t = opts.t;
    memo.resolutions = resolutions;
    memo.permissionBlock = permissionBlock;
    memo.permissionUpdatedAt = permissionBlock?.updatedAt;
    memo.toolSignature = toolSignature;
    memo.toolMessages = toolActivityMessages;
    memo.compressionSignature = compression.signature;
    memo.compressionBlocks = compressionReconcileBlocks;

    if (
      prev !== undefined &&
      prev.hasVisibleMessages === hasVisibleMessages &&
      prev.hasProjectedMessages === hasProjectedMessages &&
      prev.rawPendingApproval === rawPendingApproval &&
      prev.retryableTurnError === stableRetryableTurnError &&
      prev.failedPromptRetryIsCurrent === failedPromptRetryIsCurrent &&
      prev.latestUserBlockForFailedPrompt === latestUserBlockForFailedPrompt &&
      prev.settledAgentRunsKey === settledAgentRunsKey &&
      prev.attachmentActivityKey === attachmentSignature &&
      prev.toolActivityMessages === toolActivityMessages &&
      prev.compressionReconcileBlocks === compressionReconcileBlocks
    ) {
      return prev;
    }

    const next: AppTranscriptSummary = {
      hasVisibleMessages,
      hasProjectedMessages,
      rawPendingApproval,
      retryableTurnError: stableRetryableTurnError,
      failedPromptRetryIsCurrent,
      latestUserBlockForFailedPrompt,
      settledAgentRunsKey,
      attachmentActivityKey: attachmentSignature,
      toolActivityMessages,
      compressionReconcileBlocks,
    };
    memo.summary = next;
    return next;
  }, [projectBlocks, store]);

  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribeStore = subscribeTranscriptStore(store, listener);
      const unsubscribeResolutions =
        subscribeBackgroundAgentResolutions(listener);
      return () => {
        unsubscribeStore();
        unsubscribeResolutions();
      };
    },
    [store],
  );
  const summary = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  return { summary, getLatestMessages };
}
