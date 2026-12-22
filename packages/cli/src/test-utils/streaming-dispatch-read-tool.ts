/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { statSync } from 'node:fs';
import { vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { FileReadCache } from '@qwen-code/qwen-code-core/services/fileReadCache.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from '@qwen-code/qwen-code-core/tools/tools.js';

/**
 * Read-only probe shared by the streaming-dispatch gate suites (ACP and Ink) so
 * the two cannot drift apart. Records into the config's FileReadCache the way
 * the real read tool does, after the caller's own bookkeeping.
 */
export class CountingReadTool extends BaseDeclarativeTool<
  { file_path: string },
  ToolResult
> {
  constructor(
    private readonly cfg: Config,
    private readonly onExecute: (
      filePath: string,
      signal: AbortSignal,
    ) => Promise<ToolResult>,
  ) {
    super(ToolNames.READ_FILE, 'ReadFile', 'Counting read tool', Kind.Read, {
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path'],
    });
  }

  protected createInvocation(params: {
    file_path: string;
  }): ToolInvocation<{ file_path: string }, ToolResult> {
    const { cfg, onExecute } = this;
    return new (class extends BaseToolInvocation<
      { file_path: string },
      ToolResult
    > {
      override getDescription(): string {
        return params.file_path;
      }
      override async getDefaultPermission() {
        return 'allow' as const;
      }
      async execute(signal: AbortSignal): Promise<ToolResult> {
        const result = await onExecute(params.file_path, signal);
        if (!signal.aborted && !result.error) {
          cfg
            .getFileReadCache()
            .recordRead(params.file_path, statSync(params.file_path), {
              full: true,
              cacheable: true,
            });
        }
        return result;
      }
    })(params);
  }
}

/** Real Config with streaming dispatch on and the caller's cache installed. */
export function makeStreamingDispatchConfig(
  dir: string,
  cache: FileReadCache,
  sessionId: string,
): Config {
  const cfg = new Config({
    sessionId,
    targetDir: dir,
    cwd: dir,
    debugMode: false,
    approvalMode: ApprovalMode.DEFAULT,
    chatRecording: false,
    streamingToolDispatch: true,
  });
  vi.spyOn(cfg, 'getFileReadCache').mockReturnValue(cache);
  return cfg;
}
