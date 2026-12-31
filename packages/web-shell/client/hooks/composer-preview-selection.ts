/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellComposerTag } from '../customization';
import { isPreviewSelectionTag } from './composer-codex-tags';

export function hasPreviewTag(tags: readonly WebShellComposerTag[]): boolean {
  return tags.some(isPreviewSelectionTag);
}

export function keepPreviewSelectionTags(
  tags: readonly WebShellComposerTag[],
): WebShellComposerTag[] {
  return tags.filter(isPreviewSelectionTag);
}
