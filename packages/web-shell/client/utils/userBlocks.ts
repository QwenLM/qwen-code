/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isDaemonRewindUserBlock,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { isTurnCallsPrompt } from '../turnCallsContext.js';

export function getLatestUserBlockId(
  blocks: readonly DaemonTranscriptBlock[],
): string | undefined {
  return getLatestUserBlock(blocks)?.id;
}

export function getLatestUserBlock(
  blocks: readonly DaemonTranscriptBlock[],
): DaemonTranscriptBlock | undefined {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (isDaemonRewindUserBlock(block)) {
      return block;
    }
  }
  return undefined;
}

export function getLatestHookPromptBlockId(
  blocks: readonly DaemonTranscriptBlock[],
): string | undefined {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (
      block.kind === 'user' &&
      isDaemonRewindUserBlock(block) &&
      isTurnCallsPrompt(block.meta?.['source'], block.text)
    ) {
      return block.id;
    }
  }
  return undefined;
}

/**
 * Conversational user turns, i.e. the blocks a rewind indexes against.
 * Background notifications are injected as user blocks but are not turns.
 */
export function countUserTurns(
  blocks: readonly DaemonTranscriptBlock[],
): number {
  let count = 0;
  for (const block of blocks) {
    if (isDaemonRewindUserBlock(block)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Ids of the user rows the rewind dialog can target: a row whose prompt
 * identity resolves back to that row alone, the rule `findDaemonRewindUserBlock`
 * applies. Built in one pass so a transcript render can test every row.
 */
export function rewindableUserBlockIds(
  blocks: readonly DaemonTranscriptBlock[],
): ReadonlySet<string> {
  const idsByPrompt = new Map<string, string[]>();
  for (const block of blocks) {
    if (block.kind !== 'user' || !block.promptId) continue;
    if (!isDaemonRewindUserBlock(block)) continue;
    const ids = idsByPrompt.get(block.promptId);
    if (ids) ids.push(block.id);
    else idsByPrompt.set(block.promptId, [block.id]);
  }
  const rewindable = new Set<string>();
  for (const ids of idsByPrompt.values()) {
    if (ids.length === 1) rewindable.add(ids[0]!);
  }
  return rewindable;
}

/** The prompt identity a rewind of this row targets, if the row is rewindable. */
export function rewindPromptIdForMessage(
  blocks: readonly DaemonTranscriptBlock[],
  messageId: string,
): string | undefined {
  if (!rewindableUserBlockIds(blocks).has(messageId)) return undefined;
  return blocks.find((block) => block.id === messageId)?.promptId;
}
