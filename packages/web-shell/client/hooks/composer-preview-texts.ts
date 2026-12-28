/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { WebShellComposerTag } from '../customization';
import {
  getComposerTagSerialized,
  type InlineTagPlacement,
} from '../utils/composerTag';

const MAX_KNOWN_PREVIEW_TEXTS = 64;

export function rememberPreviewTexts(
  target: Set<string>,
  annotations: readonly DaemonInputAnnotation[] | undefined,
): void {
  for (const annotation of annotations ?? []) {
    if (annotation?.reference?.kind === 'table-selection' && annotation.text) {
      target.add(annotation.text);
    }
  }
  while (target.size > MAX_KNOWN_PREVIEW_TEXTS) {
    const oldest = target.values().next().value;
    if (oldest === undefined) break;
    target.delete(oldest);
  }
}

export function collectPreviewTexts(
  restored: ReadonlySet<string>,
  tags: readonly WebShellComposerTag[],
  inlineTags: readonly InlineTagPlacement[],
): string[] {
  const texts = new Set(restored);
  for (const tag of tags) {
    if (tag.kind === 'table-selection') {
      texts.add(getComposerTagSerialized(tag));
    }
  }
  for (const { tag } of inlineTags) {
    if (tag.kind === 'table-selection') {
      texts.add(getComposerTagSerialized(tag));
    }
  }
  return [...texts];
}
