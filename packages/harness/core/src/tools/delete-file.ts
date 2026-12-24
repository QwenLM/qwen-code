/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, type Stats } from 'node:fs';
import { resolve } from 'node:path';
import type { Config } from '../config/config.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  isSameRegularFileVersion,
  resolveFileDeletionPath,
  withFileWriteLock,
} from '../utils/fileWriteTarget.js';
import { ToolErrorType } from './tool-error.js';
import { DELETE_TOOL_NAME } from './tool-names.js';
import type { ToolUseContext } from './tool-types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolResult,
} from './tools.js';

interface DeleteFileParams {
  file_path: string;
}

class DeleteFileInvocation extends BaseToolInvocation<
  DeleteFileParams,
  ToolResult
> {
  private readonly cwd: string;
  private readonly filePath: string;
  private readonly ioPath: string;
  private readonly original: Stats;

  constructor(
    params: DeleteFileParams,
    private readonly config: Config,
  ) {
    super(params, DELETE_TOOL_NAME, DELETE_TOOL_NAME);
    this.cwd = config.getWorkingDir();
    this.filePath = resolve(this.cwd, params.file_path);
    this.ioPath = resolveFileDeletionPath(this.cwd, this.filePath);
    this.original = lstatSync(this.ioPath);
    if (!this.original.isFile()) {
      throw new Error('Delete requires an existing regular file.');
    }
  }

  getDescription(): string {
    return `Delete ${this.params.file_path}`;
  }

  override toolLocations() {
    return [{ path: this.filePath }];
  }

  async execute(): Promise<ToolResult> {
    return this.failure('Delete requires a persisted session checkpoint.');
  }

  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    const { fileHistory, messageId, signal } = ctx;
    if (!this.config.isDeleteToolEnabled() || !fileHistory || !messageId) {
      return this.failure(
        'Delete requires explicit opt-in and a persisted session checkpoint.',
      );
    }
    const checkTarget = () => {
      signal.throwIfAborted();
      if (
        this.config.getWorkingDir() !== this.cwd ||
        resolveFileDeletionPath(this.cwd, this.filePath) !== this.ioPath
      ) {
        throw new Error('The checkout changed before deletion.');
      }
      if (!isSameRegularFileVersion(this.original, lstatSync(this.ioPath))) {
        throw new Error('The file changed before deletion.');
      }
    };
    try {
      await withFileWriteLock(this.filePath, signal, () =>
        fileHistory.deleteWithCheckpoint(this.filePath, messageId, checkTarget),
      );
    } catch (error) {
      if (signal.aborted) throw error;
      return this.failure(getErrorMessage(error));
    }

    (ctx.fileReadState ?? this.config.fileReadState).delete(this.filePath);
    const message = `Deleted ${this.filePath}. The file checkpoint can be used to rewind this turn.`;
    return {
      llmContent: message,
      returnDisplay: message,
      toolUseResult: { filePath: this.filePath },
    };
  }

  private failure(message: string): ToolResult {
    return {
      llmContent: message,
      returnDisplay: message,
      error: { message, type: ToolErrorType.EXECUTION_FAILED },
    };
  }
}

export class DeleteFileTool extends BaseDeclarativeTool<
  DeleteFileParams,
  ToolResult
> {
  constructor(private readonly config: Config) {
    super(
      DELETE_TOOL_NAME,
      DELETE_TOOL_NAME,
      'Delete one existing regular file in the current checkout. Its file checkpoint lets the user rewind this turn.',
      Kind.Delete,
      {
        type: 'object',
        properties: {
          file_path: {
            type: 'string',
            description:
              'Absolute path or path relative to the current checkout.',
            minLength: 1,
          },
        },
        required: ['file_path'],
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(params: DeleteFileParams): DeleteFileInvocation {
    return new DeleteFileInvocation(params, this.config);
  }
}
