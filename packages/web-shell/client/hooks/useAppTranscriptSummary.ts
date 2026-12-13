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
const EMPTY_REFS: readonly unknown[] = Object.freeze([]);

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
  readonly getLatestBlocks: () => readonly DaemonTranscriptBlock[];
}

export function getFallbackUserTurnStartedAt(
  blocks: readonly DaemonTranscriptBlock[],
): number | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block?.kind !== 'user' || block.parentToolCallId) continue;
    // These sources project as `role: 'system'`, so they are not turn starts.
    // Treating one as the anchor would reset the elapsed clock on a mid-turn
    // steering message or a background notification.
    const source = block.meta?.['source'];
    if (
      source === 'mid_turn_message_injected' ||
      source === 'background_notification' ||
      source === 'background_notification_turn_started' ||
      source === 'background_task_completed'
    ) {
      continue;
    }
    return block.serverTimestamp ?? block.clientReceivedAt ?? block.createdAt;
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
    if (block.kind !== 'user' || block.parentToolCallId) continue;
    const source = block.meta?.['source'];
    if (
      source === 'background_notification' ||
      source === 'background_notification_turn_started' ||
      source === 'background_task_completed'
    ) {
      continue;
    }
    return { hasProjectedMessages: true, hasVisibleMessages: true };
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

function sameReferenceList(
  a: readonly unknown[],
  b: readonly unknown[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Collects copy-on-write references for blocks that affect root tool/todo/
 * attachment surfaces. Comparing block references rather than `updatedAt`
 * catches same-millisecond updates (e.g. `rawOutput`/`content` mutations during
 * burst replay) without re-projecting on unrelated streaming text chunks, which
 * leave earlier tool and status block references untouched.
 */
function collectAttachmentAndToolDeps(
  blocks: readonly DaemonTranscriptBlock[],
): {
  toolDeps: readonly unknown[];
  userAfterPlanOrTodo: boolean;
  attachmentDeps: readonly unknown[];
} {
  const toolDeps: unknown[] = [];
  const attachmentDeps: unknown[] = [];
  let hasPlanOrTodoCandidate = false;
  let userAfterPlanOrTodo = false;

  for (const block of blocks) {
    switch (block.kind) {
      case 'tool': {
        hasPlanOrTodoCandidate = true;
        userAfterPlanOrTodo = false;
        toolDeps.push(block);
        attachmentDeps.push(block);
        break;
      }
      case 'status': {
        hasPlanOrTodoCandidate = true;
        userAfterPlanOrTodo = false;
        toolDeps.push(block);
        break;
      }
      case 'user': {
        const source =
          block.meta && typeof block.meta['source'] === 'string'
            ? block.meta['source']
            : undefined;
        if (source && isAutomaticTriggerSource(source)) {
          toolDeps.push(block);
        }
        if (
          (block.images && block.images.length > 0) ||
          (block.files && block.files.length > 0) ||
          (block.resourceLinks && block.resourceLinks.length > 0)
        ) {
          attachmentDeps.push(block);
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
          toolDeps.push(block);
        }
        if (readReportedArtifacts(block.meta).length > 0) {
          // Track `block.meta` rather than `block` so plain text deltas on an
          // assistant block carrying reported artifacts do not re-trigger.
          toolDeps.push(block.id, block.meta);
        }
        break;
      }
      default:
        break;
    }
  }

  return {
    toolDeps: toolDeps.length === 0 ? EMPTY_REFS : toolDeps,
    userAfterPlanOrTodo,
    attachmentDeps: attachmentDeps.length === 0 ? EMPTY_REFS : attachmentDeps,
  };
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

  const getLatestBlocks = useCallback(
    (): readonly DaemonTranscriptBlock[] => store.getSnapshot().blocks,
    [store],
  );

  const memoRef = useRef<{
    blocks: readonly DaemonTranscriptBlock[] | undefined;
    optionsKey: string;
    t: Translator | undefined;
    resolutions: ReadonlyMap<string, BackgroundAgentResolution> | undefined;
    permissionBlock: DaemonTranscriptBlock | undefined;
    permissionUpdatedAt: number | undefined;
    toolDeps: readonly unknown[];
    userAfterPlanOrTodo: boolean;
    toolMessages: readonly Message[];
    attachmentDeps: readonly unknown[];
    attachmentVersion: number;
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
    toolDeps: EMPTY_REFS,
    userAfterPlanOrTodo: false,
    toolMessages: EMPTY_MESSAGES,
    attachmentDeps: EMPTY_REFS,
    attachmentVersion: 0,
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

    const { toolDeps, userAfterPlanOrTodo, attachmentDeps } =
      collectAttachmentAndToolDeps(blocks);

    const toolChanged =
      !sameReferenceList(toolDeps, memo.toolDeps) ||
      userAfterPlanOrTodo !== memo.userAfterPlanOrTodo;
    let toolActivityMessages = memo.toolMessages;
    if (toolDeps.length === 0) {
      toolActivityMessages = EMPTY_MESSAGES;
    } else if (
      toolChanged ||
      opts.t !== memo.t ||
      resolutions !== memo.resolutions
    ) {
      toolActivityMessages = projectBlocks(blocks, opts.t);
    }

    if (!sameReferenceList(attachmentDeps, memo.attachmentDeps)) {
      memo.attachmentVersion += 1;
    }
    const attachmentActivityKey =
      attachmentDeps.length === 0 ? '' : String(memo.attachmentVersion);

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
    memo.toolDeps = toolDeps;
    memo.userAfterPlanOrTodo = userAfterPlanOrTodo;
    memo.toolMessages = toolActivityMessages;
    memo.attachmentDeps = attachmentDeps;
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
      prev.attachmentActivityKey === attachmentActivityKey &&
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
      attachmentActivityKey,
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

  return { summary, getLatestMessages, getLatestBlocks };
}
