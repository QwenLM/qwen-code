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

export function rememberPreviewTexts(
  target: string[],
  annotations: readonly DaemonInputAnnotation[] | undefined,
): void {
  for (const annotation of annotations ?? []) {
    if (
      annotation?.reference?.kind === 'table-selection' &&
      annotation.text &&
      !target.includes(annotation.text)
    ) {
      target.push(annotation.text);
    }
  }
}

export function collectPreviewTexts(
  restored: readonly string[],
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
