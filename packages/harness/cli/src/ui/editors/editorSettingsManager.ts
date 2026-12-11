/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  hasValidEditorCommandAsync,
  type EditorType,
  EDITOR_DISPLAY_NAMES,
} from '@qwen-code/core';

export interface EditorDisplay {
  name: string;
  type: EditorType | 'not_set';
  disabled: boolean;
}

class EditorSettingsManager {
  private availableEditors: Promise<EditorDisplay[]> | undefined;

  getAvailableEditorDisplays(): Promise<EditorDisplay[]> {
    if (this.availableEditors) {
      return this.availableEditors;
    }

    // Share the first asynchronous probe across renders and dialog reopenings.
    this.availableEditors = Promise.resolve()
      .then(async (): Promise<EditorDisplay[]> => {
        const editorTypes = Object.keys(
          EDITOR_DISPLAY_NAMES,
        ).sort() as EditorType[];
        const editors = await Promise.all(
          editorTypes.map(async (type) => {
            const hasEditor = await hasValidEditorCommandAsync(type);
            const labelSuffix = !hasEditor ? ' (Not installed)' : '';

            return {
              name: EDITOR_DISPLAY_NAMES[type] + labelSuffix,
              type,
              disabled: !hasEditor,
            };
          }),
        );
        return [{ name: 'None', type: 'not_set', disabled: false }, ...editors];
      })
      .catch((error: unknown) => {
        this.availableEditors = undefined;
        throw error;
      });
    return this.availableEditors;
  }
}

export const editorSettingsManager = new EditorSettingsManager();
