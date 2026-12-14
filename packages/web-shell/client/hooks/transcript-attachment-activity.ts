/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { readReportedArtifacts } from '../adapters/reported-artifacts';
import { assistantBlockRendersAsSystemNotice } from '../adapters/transcriptToMessages';
import { isAutomaticTriggerSource } from '../utils/automatic-trigger.js';

export const EMPTY_REFS: readonly unknown[] = Object.freeze([]);

export function sameReferenceList(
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
export function collectAttachmentAndToolDeps(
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

export function createAttachmentActivityTracker(): (
  blocks: readonly DaemonTranscriptBlock[],
) => string {
  let previousDeps: readonly unknown[] = EMPTY_REFS;
  let version = 0;
  return (blocks) => {
    const { attachmentDeps } = collectAttachmentAndToolDeps(blocks);
    if (!sameReferenceList(attachmentDeps, previousDeps)) version++;
    previousDeps = attachmentDeps;
    return attachmentDeps.length === 0 ? '' : String(version);
  };
}
