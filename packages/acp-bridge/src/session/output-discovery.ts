/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  collectRecordableWorkspaceFiles,
  shouldSkipDirectoryArtifactName,
} from '@qwen-code/qwen-code-core/utils/workspace-artifact-directory.js';
import type { SessionArtifactInput } from './sessionArtifacts.js';

function safeSegment(name: string): boolean {
  return (
    typeof name === 'string' &&
    /^[a-z0-9_-]{1,128}$/.test(name) &&
    !shouldSkipDirectoryArtifactName(name)
  );
}

// A missing directory is a valid empty baseline. Any other incomplete scan
// must discard the whole comparison, or old files could appear as new.
async function snapshot(root: string, directory: string, sessionId: string) {
  const files = new Map<string, string>();
  const relative = directory + '/' + sessionId;
  const absolute = path.join(root, relative);
  for (const location of [path.join(root, directory), absolute]) {
    try {
      if (
        !(await fs.lstat(location)).isDirectory() ||
        (await fs.realpath(location)) !== location
      )
        return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return files;
      throw error;
    }
  }
  const walk = await collectRecordableWorkspaceFiles(absolute, relative, root);
  if (walk.truncated || walk.depthLimited || walk.unreadable) return;
  for (const file of walk.files) {
    if (file.includes('\\') || file.trim() !== file) continue;
    const location = path.join(root, file);
    const stat = await fs.lstat(location, { bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      (await fs.realpath(location)) !== location
    )
      continue;
    files.set(file, [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':'));
  }
  return files;
}

export async function beginOutputDiscovery(
  cwd: string,
  directory: string,
  sessionId: string,
) {
  if (!safeSegment(directory) || !safeSegment(sessionId)) return;
  const root = await fs.realpath(cwd);
  const before = await snapshot(root, directory, sessionId);
  if (!before) return;
  return async (turnId: string): Promise<SessionArtifactInput[]> => {
    if ((await fs.realpath(cwd)) !== root) return [];
    const after = await snapshot(root, directory, sessionId);
    const inputs: SessionArtifactInput[] = [];
    for (const [workspacePath, stamp] of after ?? []) {
      if (before.get(workspacePath) === stamp) continue;
      inputs.push({
        storage: 'workspace',
        workspacePath,
        title: path.posix.basename(workspacePath),
        source: 'tool',
        toolName: 'output_discovery',
        turnId,
      });
    }
    return inputs;
  };
}
