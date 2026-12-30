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
import { localCommandIdOf } from './local-command.js';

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

export function getLatestPromptId(
  blocks: readonly DaemonTranscriptBlock[],
): string | undefined {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (!isDaemonRewindUserBlock(block)) continue;
    if (localCommandIdOf(block) !== undefined) continue;
    const promptId = block.promptId?.trim();
    if (promptId) {
      return promptId;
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
