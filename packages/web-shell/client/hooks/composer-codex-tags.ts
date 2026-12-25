/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InlineTagPlacement } from '../utils/composerTag';
import type { WebShellComposerTag } from '../customization';

export function isCodexTag(tag: WebShellComposerTag): boolean {
  return tag.id === 'builtin:codex';
}

function normalizeStoredCodexTag(
  tag: WebShellComposerTag,
): WebShellComposerTag {
  const metadata =
    tag.metadata &&
    typeof tag.metadata === 'object' &&
    !Array.isArray(tag.metadata)
      ? (tag.metadata as Record<string, unknown>)
      : undefined;
  const sessionId = metadata?.['sessionId'];
  const cwd = metadata?.['cwd'];
  return {
    ...tag,
    metadata:
      typeof sessionId === 'string' && typeof cwd === 'string'
        ? { sessionId, cwd }
        : undefined,
  };
}

export function normalizeDraftTags(saved: {
  inlineTags: InlineTagPlacement[];
  tags: WebShellComposerTag[];
}): { inlineTags: InlineTagPlacement[]; tags: WebShellComposerTag[] } {
  return {
    inlineTags: saved.inlineTags.flatMap((placement) => {
      if (placement.tag.kind === 'file') return [placement];
      if (!isCodexTag(placement.tag)) return [];
      return [{ ...placement, tag: normalizeStoredCodexTag(placement.tag) }];
    }),
    tags: saved.tags.flatMap((tag) => {
      if (tag.kind === 'file') return [tag];
      if (!isCodexTag(tag)) return [];
      return [normalizeStoredCodexTag(tag)];
    }),
  };
}
