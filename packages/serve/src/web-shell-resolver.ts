/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getServeHost } from './host.js';
import { writeStderrLine } from './support/utils/stdioHelpers.js';

/**
 * Locate the built Web Shell assets directory (the one containing
 * `index.html` + `assets/`). Returns `undefined` when the assets are not
 * present so serve can degrade to API-only instead of crashing.
 */
export function resolveWebShellDir(): string | undefined {
  const host = getServeHost();
  if (host.unpackWebShell) {
    try {
      return host.unpackWebShell(
        path.join(Storage.getGlobalQwenDir(), 'cache'),
      );
    } catch (error) {
      writeStderrLine(
        `qwen serve: cannot unpack Web Shell: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const hasShell = (dir: string): boolean =>
    existsSync(path.join(dir, 'index.html')) &&
    existsSync(path.join(dir, 'assets'));

  const bundled = path.join(resolveBundleDir(import.meta.url), 'web-shell');
  if (hasShell(bundled)) return bundled;

  let dir = selfDir;
  for (let i = 0; i < 10; i++) {
    const candidate = path.join(dir, 'packages', 'web-shell', 'dist');
    if (hasShell(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}
