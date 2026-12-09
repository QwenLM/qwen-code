/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolErrorType } from './tool-error.js';
import type { ToolResult } from './tools.js';

export function getWorkspaceSearchDirectoriesForExecution(
  checkedDirectories: readonly string[] | undefined,
  currentDirectories: readonly string[],
): readonly string[] {
  if (checkedDirectories === undefined) return currentDirectories;

  // The workspace can change while PreToolUse or approval is pending.
  const current = new Set(currentDirectories);
  return checkedDirectories.filter((directory) => current.has(directory));
}

export function noWorkspaceSearchDirectoriesError(): ToolResult {
  const message =
    'No checked directories remain in the workspace. Retry the search.';
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message, type: ToolErrorType.PATH_NOT_IN_WORKSPACE },
  };
}
