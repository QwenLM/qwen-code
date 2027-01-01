/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { isSubAgentToolCall } from '../../adapters/toolClassification';
import { isAgentCancelled, isShellToolName } from './toolFormatting';

export function fileAction(toolName: string) {
  const name = toolName.toLowerCase();
  if (name === 'read' || name === 'read_file' || name === 'readfile')
    return 'readFiles';
  if (['edit', 'editfile', 'write', 'write_file', 'writefile'].includes(name))
    return 'editedFiles';
  return undefined;
}

export function summarizeToolOutcomes(
  tools: readonly ACPToolCall[],
  shell: { failed: number; cancelled: number },
  expanded: boolean,
) {
  const paths = {
    readFiles: new Set<string>(),
    editedFiles: new Set<string>(),
  };
  const partial = { readFiles: false, editedFiles: false };
  let commands = 0;
  let failed = 0;
  let cancelled = 0;
  for (const tool of tools) {
    const name = tool.toolName.toLowerCase();
    if (isShellToolName(name)) {
      commands++;
    } else if (
      tool.wasCancelled ||
      (isSubAgentToolCall(tool) && isAgentCancelled(tool))
    ) {
      cancelled++;
    } else if (tool.status === 'failed') {
      failed++;
    } else if (tool.status === 'completed') {
      const kind = fileAction(name);
      if (!kind) continue;
      const path = tool.args?.file_path ?? tool.args?.path;
      if (typeof path === 'string' && path.trim()) paths[kind].add(path);
      else partial[kind] = true;
    }
  }
  // ShellHistory owns failures for two or more commands, but shows
  // cancellations only when expanded.
  if (commands < 2) failed += shell.failed;
  if (commands < 2 || !expanded) cancelled += shell.cancelled;
  if (!paths.readFiles.size && !paths.editedFiles.size && !failed && !cancelled)
    return undefined;
  return {
    paths,
    partial,
    failed,
    cancelled,
    separateShellFailures: commands >= 2 && shell.failed > 0,
  };
}
