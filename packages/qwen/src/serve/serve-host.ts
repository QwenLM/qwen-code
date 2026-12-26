/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServeHost } from '@qwen-code/serve/host.js';
import { unpackWebShell, type EmbeddedWebShell } from '../aot/web-shell.js';

// Set by the build of the single-file executable. Its release version is not
// the one in package.json, and it brings Web Shell with it.
declare const __QWEN_VERSION__: string | undefined;
declare const __QWEN_WEB_SHELL__: string | undefined;

export const isSingleFile = (): boolean => typeof __QWEN_VERSION__ === 'string';

const version =
  typeof __QWEN_VERSION__ === 'string'
    ? __QWEN_VERSION__
    : (
        createRequire(import.meta.url)('../../package.json') as {
          version: string;
        }
      ).version;

export const qwenServeHost: ServeHost = {
  // The release version, not the kernel's: Managed mode picks the runtime to
  // download by it, and an SSH runtime must report the same one.
  getVersion: async () => version,
};

if (typeof __QWEN_WEB_SHELL__ === 'string') {
  const embedded = JSON.parse(__QWEN_WEB_SHELL__) as EmbeddedWebShell;
  // Embedded files keep their position relative to this module.
  const source = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '../web-shell',
  );
  qwenServeHost.unpackWebShell = (cacheDir) =>
    unpackWebShell(embedded, source, cacheDir);
}
