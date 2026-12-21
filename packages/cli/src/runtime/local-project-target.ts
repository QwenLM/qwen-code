/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { MAX_WORKSPACE_PATH_LENGTH } from '@qwen-code/acp-bridge/workspacePaths';

interface DirectoryIdentity {
  dev: string;
  ino: string;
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
  if (
    rawPath.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..')
  ) {
    throw new Error('Project path must not contain parent-directory segments');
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
  return { path, expectedDirectory: readLocalProjectDirectory(directory) };
}

export function assertLocalProjectDirectory(
  path: string,
  expected: DirectoryIdentity,
): void {
  const current = readLocalProjectDirectory(path);
  if (current.dev !== expected.dev || current.ino !== expected.ino) {
    throw new Error('Workspace directory changed before registration');
  }
}

export function readLocalProjectDirectory(path: string): DirectoryIdentity {
  const current = lstatSync(path, { bigint: true });
  if (!current.isDirectory() || realpathSync.native(path) !== path) {
    throw new Error('Workspace directory changed before registration');
  }
  return { dev: String(current.dev), ino: String(current.ino) };
}
