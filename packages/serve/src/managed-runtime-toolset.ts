/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import { GlobTool } from '@qwen-code/qwen-code-core/tools/glob.js';
import { ReadFileTool } from '@qwen-code/qwen-code-core/tools/read-file.js';
import { RecordArtifactTool } from '@qwen-code/qwen-code-core/tools/record-artifact.js';
import { RipGrepTool } from '@qwen-code/qwen-code-core/tools/ripGrep.js';
import { ShellTool } from '@qwen-code/qwen-code-core/tools/shell.js';
import { TodoWriteTool } from '@qwen-code/qwen-code-core/tools/todoWrite.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import { WebFetchTool } from '@qwen-code/qwen-code-core/tools/web-fetch.js';
import { WriteFileTool } from '@qwen-code/qwen-code-core/tools/write-file.js';
import { registerSessionProjectDir } from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import type { WorkspaceContext } from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import { ManagedAutomationGateTool } from './managed-automation-gate-tool.js';
import type { ManagedToolSet } from './managed-runtime-tool-executor.js';
import {
  MANAGED_RIPGREP_BASE_OPTIONS,
  MANAGED_WORKER_MODEL,
  ManagedWorkerToolConfig,
  createManagedAdmitsDirectory,
} from './managed-worker-tool-config.js';

export { ManagedWorkerToolConfig } from './managed-worker-tool-config.js';

/**
 * The admitted tools over a configuration whose working directory and
 * workspace are `directory`, as they are when it is built. They run as
 * `sessionId`, whose project directory is registered for their shells.
 */
export function createManagedToolSet(
  directory: string,
  sessionId: string,
  workspaceRoot: string = directory,
  workspaceContext?: WorkspaceContext,
): ManagedToolSet {
  const config = new ManagedWorkerToolConfig(
    directory,
    sessionId,
    workspaceRoot,
    workspaceContext,
  ) as unknown as Config;
  const projectDir = config.storage.getProjectDir();
  registerSessionProjectDir(sessionId, projectDir);
  return {
    sessionId,
    sessionRegistrationKeys: [sessionId],
    directory,
    workspaceRoot,
    projectDir,
    sessionModel: {
      model: MANAGED_WORKER_MODEL,
      identity: MANAGED_WORKER_MODEL,
    },
    admitsDirectory: createManagedAdmitsDirectory(config),
    tools: new Map(
      [
        new ReadFileTool(config),
        new WriteFileTool(config),
        new EditTool(config),
        new WebFetchTool(config, 'managed'),
        // The walk never leaves the Session, whatever the pattern spells.
        new GlobTool(config, {
          containmentRoot: directory,
          executionTimeoutMs: 5_000,
        }),
        new RipGrepTool(config, {
          containmentRoot: directory,
          ...MANAGED_RIPGREP_BASE_OPTIONS,
        }),
        new ShellTool(config),
        new TodoWriteTool(config),
        new RecordArtifactTool(config),
        new ManagedAutomationGateTool(config),
      ].map((tool): [string, AnyDeclarativeTool] => [tool.name, tool]),
    ),
  };
}
