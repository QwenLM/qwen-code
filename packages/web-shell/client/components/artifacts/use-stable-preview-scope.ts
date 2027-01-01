/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import { previewScope } from '../../utils/preview-selection-tag';

export function useStablePreviewScope(
  workspaceCwd: string | undefined,
  currentSessionId: string | undefined,
): string {
  const rawScope = previewScope(workspaceCwd, currentSessionId);
  const previousRef = useRef<{
    workspaceCwd: string | undefined;
    currentSessionId: string | undefined;
    scope: string;
  } | null>(null);
  if (!previousRef.current) {
    previousRef.current = {
      workspaceCwd,
      currentSessionId,
      scope: rawScope,
    };
  } else {
    const previous = previousRef.current;
    const workspaceChanged = previous.workspaceCwd !== workspaceCwd;
    const sessionChanged =
      previous.currentSessionId !== undefined &&
      previous.currentSessionId !== currentSessionId;
    if (workspaceChanged || sessionChanged) {
      previousRef.current = {
        workspaceCwd,
        currentSessionId,
        scope: rawScope,
      };
    } else if (
      previous.currentSessionId === undefined &&
      currentSessionId !== undefined
    ) {
      previousRef.current = {
        workspaceCwd,
        currentSessionId,
        scope: previous.scope,
      };
    }
  }
  return previousRef.current.scope;
}
