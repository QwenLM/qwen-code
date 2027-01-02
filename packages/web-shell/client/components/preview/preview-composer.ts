/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EditorHandle } from '../../hooks/useComposerCore';

export function insertPreviewText(
  editor: EditorHandle | null | undefined,
  text: string,
  source?: 'web',
) {
  if (editor && source === 'web') {
    const draft = editor.getText();
    editor.insertText(draft && !draft.endsWith('\n') ? `\n${text}` : text, {
      position: 'end',
    });
    return;
  }
  editor?.insertText(text);
}
