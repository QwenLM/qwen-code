/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useRef } from 'react';
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { WebShellComposerTag } from '../customization';
import type {
  ComposerReferenceDraft,
  InlineTagPlacement,
} from '../utils/composerTag';
import { PREVIEW_SELECTION_MARKER } from '../utils/preview-selection-tag';
import {
  collectPreviewTexts,
  rememberPreviewSelectionTexts,
  rememberPreviewTexts,
} from './composer-preview-texts';

export function useKnownPreviewTexts() {
  const tableRef = useRef<Set<string>>(new Set());
  const selectionRef = useRef<Set<string>>(new Set());
  return useMemo(
    () => ({
      table: tableRef.current,
      remember(
        annotations?: readonly DaemonInputAnnotation[],
        draft?: ComposerReferenceDraft | null,
      ) {
        rememberPreviewTexts(tableRef.current, annotations, draft);
        rememberPreviewSelectionTexts(selectionRef.current, annotations);
      },
      collect(
        tags: readonly WebShellComposerTag[],
        inlineTags: readonly InlineTagPlacement[],
      ) {
        return collectPreviewTexts(
          tableRef.current,
          tags,
          inlineTags,
          selectionRef.current,
        );
      },
      hasSelection(previews: readonly string[]) {
        return previews.some((preview) =>
          preview.startsWith(PREVIEW_SELECTION_MARKER),
        );
      },
      clear() {
        tableRef.current.clear();
        selectionRef.current.clear();
      },
      clearSelection() {
        selectionRef.current.clear();
      },
    }),
    [],
  );
}
