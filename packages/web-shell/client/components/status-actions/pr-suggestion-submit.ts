/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EditorHandle } from '../../hooks/useComposerCore';

export function createPrSubmit<
  T extends Pick<EditorHandle, 'selectFollowupChip'>,
>(
  deferredRef: { current: boolean },
  editorRef: { readonly current: T | null },
): (prompt: string, commit: () => void) => boolean | 'deferred' {
  return (prompt, commit) => {
    deferredRef.current = false;
    const committed =
      editorRef.current?.selectFollowupChip(prompt, commit) ?? false;
    if (committed) return true;
    return deferredRef.current ? 'deferred' : false;
  };
}
