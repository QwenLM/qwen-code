/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from '@qwen-code/qwen-code-core/memory/paths.js';

const QWEN_ACP_LOCAL_READ_ROOTS_ENV = 'QWEN_ACP_LOCAL_READ_ROOTS';
const POSIX_TMP_LOCAL_READ_ROOT = '/tmp';

export function parseAcpLocalReadRootsEnv(
  raw = process.env[QWEN_ACP_LOCAL_READ_ROOTS_ENV],
): string[] {
  if (!raw) return [];

  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));
}

export function defaultAcpOnlyLocalReadRoots(): string[] {
  return process.platform === 'win32' ? [] : [POSIX_TMP_LOCAL_READ_ROOT];
}

export function buildAcpLocalReadRoots(config: Config): string[] {
  return [
    // SYNC: The first group mirrors ReadFileTool's default allowed local roots,
    // including auto-memory roots. The ACP-only additions below expand only
    // local read fallback, not read_file's default permission.
    config.storage.getProjectTempDir(),
    path.join(config.storage.getProjectDir(), 'subagents'),
    path.join(config.getSessionRuntimeBaseDir(), 'tmp'),
    config.getProjectAutoMemoryRoot?.() ??
      getAutoMemoryRoot(config.getTargetDir()),
    getUserAutoMemoryRoot(),
    ...config.storage.getUserSkillsDirs(),
    Storage.getUserExtensionsDir(),
    // Saved plan files (see ReadFileTool.getDefaultPermission for why the
    // plans dir must be readable without a confirmation prompt).
    config.getPlansDir(),
    Storage.getUserWorkflowsDir(),
    // Workflow run artifacts: resume journals, run snapshots, and persisted
    // inline scripts named by workflow results and notifications.
    config.storage.getWorkflowRunsDir(),
    ...defaultAcpOnlyLocalReadRoots(),
    ...parseAcpLocalReadRootsEnv(),
  ];
}
