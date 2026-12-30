/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for the Write tool.
 *
 * The input carries `file_path`. The judgement is the write-shaped flow shared
 * with Edit and NotebookEdit (`file-check-flow.ts`); each tool keeps its own
 * entry so every checker is a standalone file.
 */

import {
  checkWriteToolInputAsync,
  logCheckedPathsAsync,
} from '../file-check-flow.js';
import type { HostToolChecker } from '../rule-precedence.js';
import { WRITE_FILE_TOOL_NAME } from '../../tool-names.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../../filesystem-permissions/internal-path-deps.js';

export function createWriteToolChecker(
  deps: InternalPathDeps = qwenInternalPathDeps,
  toolName = WRITE_FILE_TOOL_NAME,
): HostToolChecker {
  return {
    check: async (input, context) => {
      const ctx = {
        ...context,
        internalPaths:
          context.internalPaths ??
          (deps.resolveAsync
            ? await deps.resolveAsync({ cwd: context.cwd })
            : deps.resolve({ cwd: context.cwd })),
      };
      const resolved = await logCheckedPathsAsync(
        toolName,
        input,
        ctx,
        ['file_path'],
        'file_path',
      );
      return checkWriteToolInputAsync(input, ctx, resolved);
    },
  };
}
export const writeToolChecker = createWriteToolChecker();
