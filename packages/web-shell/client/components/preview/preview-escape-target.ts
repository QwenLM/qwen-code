/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function isPreviewDraftEscapeTarget(
  target: EventTarget | null,
): boolean {
  return (
    (target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement) &&
    target.dataset.webPreviewDraft === 'true'
  );
}
