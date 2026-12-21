/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { MAX_WORKSPACE_PATH_LENGTH } from '@qwen-code/acp-bridge/workspacePaths';

interface DirectoryIdentity {
  dev: number;
  ino: number;
}

function isLocalPath(path: string): boolean {
  return (
    isAbsolute(path) &&
    !/^[\\/]{2}/.test(path) &&
    path.length <= MAX_WORKSPACE_PATH_LENGTH &&
    !/[\x00-\x1f\x7f]/u.test(path)
  );
}

export function prepareLocalProjectTarget(
  rawPath: string,
  kind: 'existing' | 'empty' | 'git',
): { path: string; expectedDirectory: DirectoryIdentity } {
  if (!isLocalPath(rawPath)) {
    throw new Error('Project path must be an absolute local path');
  }
  const absolute = resolve(rawPath);
  if (kind !== 'existing' && dirname(absolute) === absolute) {
    throw new Error('Project path must name a new directory');
  }
  const directory = realpathSync.native(
    kind === 'existing' ? absolute : dirname(absolute),
  );
  const path =
    kind === 'existing' ? directory : join(directory, basename(absolute));
  if (!isLocalPath(path)) {
    throw new Error('Project path must resolve to an absolute local path');
  }
  const identity = lstatSync(directory);
  assertLocalProjectDirectory(directory, identity);
  return { path, expectedDirectory: { dev: identity.dev, ino: identity.ino } };
}

export function assertLocalProjectDirectory(
  path: string,
  expected: DirectoryIdentity,
): void {
  const current = lstatSync(path);
  if (
    !current.isDirectory() ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    realpathSync.native(path) !== path
  ) {
    throw new Error('Workspace directory changed before registration');
  }
}
