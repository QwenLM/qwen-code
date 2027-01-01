/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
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

function readPackageVersion(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const requireFromHere = createRequire(import.meta.url);
  for (const rel of [
    './package.json',
    '../package.json',
    '../../package.json',
  ]) {
    const candidate = path.resolve(moduleDir, rel);
    if (existsSync(candidate)) {
      return (requireFromHere(candidate) as { version: string }).version;
    }
  }
  return (requireFromHere('../../package.json') as { version: string }).version;
}

const version =
  typeof __QWEN_VERSION__ === 'string'
    ? __QWEN_VERSION__
    : readPackageVersion();

export const qwenServeHost: ServeHost = {
  // The release version, not the kernel's: Managed mode picks the runtime to
  // download by it, and an SSH runtime must report the same one.
  getVersion: async () => version,
  resolveMemoryImportTarget: async (projectRoot) => {
    const {
      Storage,
      getAutoMemoryDir,
      getConfigHomeDir,
      getUserAutoMemoryDir,
    } = await import('@qwen-code/core');
    const storage = new Storage(path.resolve(projectRoot));
    await storage.initialize();
    return {
      layout: 'harness',
      userDir: getUserAutoMemoryDir(),
      projectDir: getAutoMemoryDir(storage),
      anchorDir: getConfigHomeDir(),
    };
  },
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
