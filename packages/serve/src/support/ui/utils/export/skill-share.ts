/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { ExportTranscriptBlockV2 } from './export-transcript-document.js';

type Block = DaemonTranscriptBlock | ExportTranscriptBlockV2;

export function skillCallIds(blocks: readonly Block[]): Set<string> {
  const ids = new Set<string>();
  for (const block of blocks) {
    if (
      (block.kind === 'tool' || block.kind === 'permission') &&
      block.toolCallId &&
      block.toolName?.trim().toLowerCase() === 'skill'
    ) {
      ids.add(block.toolCallId);
    }
  }
  return ids;
}

export function minimizeSkillBlock(
  block: DaemonTranscriptBlock,
  ids: ReadonlySet<string>,
): DaemonTranscriptBlock;
export function minimizeSkillBlock(
  block: ExportTranscriptBlockV2,
  ids: ReadonlySet<string>,
): ExportTranscriptBlockV2;
export function minimizeSkillBlock(
  block: Block,
  ids: ReadonlySet<string>,
): Block {
  if (
    (block.kind !== 'tool' && block.kind !== 'permission') ||
    (!(block.toolCallId && ids.has(block.toolCallId)) &&
      block.toolName?.trim().toLowerCase() !== 'skill')
  ) {
    return block;
  }
  const safe = {
    toolName: 'skill',
    toolKind: 'other',
    title: 'Skill',
    preview: { kind: 'generic' },
  } as const;
  if (block.kind === 'permission') return { ...block, ...safe, options: [] };
  return {
    ...block,
    ...safe,
    subagentType: undefined,
    resultPreview: { kind: 'text', text: '[Skill details omitted]' },
  };
}
