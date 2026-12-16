/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { homedir } from '@qwen-code/core';

export function resolvePath(p: string): string {
  if (!p) {
    return '';
  }
  let expandedPath = p;
  if (p.toLowerCase().startsWith('%userprofile%')) {
    expandedPath = homedir() + p.substring('%userprofile%'.length);
  } else if (p === '~' || p.startsWith('~/')) {
    expandedPath = homedir() + p.substring(1);
  }
  return path.normalize(expandedPath);
}

export function resolveAdditionalDirectories(
  cwd: string,
  ...sources: ReadonlyArray<readonly string[] | undefined>
): string[] {
  return sources.flatMap((directories) =>
    (directories ?? []).map((directory) =>
      path.resolve(cwd, resolvePath(directory)),
    ),
  );
}
