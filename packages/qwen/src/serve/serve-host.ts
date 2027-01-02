/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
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

function expandTilde(rawPath: string, homeDir: string): string {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Resolves the Harness config home directory using the exact environment
 * precedence that spawned ACP children follow:
 *   `QWEN_CONFIG_DIR` > `(QWEN_CLI_HOME || home) / (QWEN_CONFIG_DIR_NAME || '.qwen')` >
 *   `QWEN_HOME` (tilde-expanded, aligned by `resolveLegacyAndHarnessConfigHomes`) >
 *   `<home>/.qwen`.
 *
 * Intentionally ignores the daemon's process-global `--config-dir` override,
 * which `qwen serve` does not forward to spawned ACP children.
 */
export function resolveHarnessConfigHomeDir(
  env: NodeJS.ProcessEnv | undefined,
  resolveConfigDirectoryNames: (options: {
    rawValue: string | undefined;
    envName: string;
    userDefault: string;
    projectDefault: string;
  }) => { userConfigDirName: string },
  baseDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const sourceEnv = env ?? process.env;
  const resolvedBase = baseDir ? path.resolve(baseDir) : process.cwd();
  const prefix = process.env['BRAND_ENV_PREFIX'] || 'QWEN_';
  const configDirKey = `${prefix}CONFIG_DIR`;
  const cliHomeKey = `${prefix}CLI_HOME`;
  const configDirNameKey = `${prefix}CONFIG_DIR_NAME`;

  const envConfigDir = sourceEnv[configDirKey]?.trim();
  if (envConfigDir) {
    return path.resolve(resolvedBase, envConfigDir).normalize('NFC');
  }

  // Match Node's os.homedir() precedence: USERPROFILE on win32, HOME on POSIX.
  const effectiveHome =
    (platform === 'win32'
      ? sourceEnv['USERPROFILE'] ||
        (sourceEnv['HOMEDRIVE'] && sourceEnv['HOMEPATH']
          ? `${sourceEnv['HOMEDRIVE']}${sourceEnv['HOMEPATH']}`
          : undefined)
      : sourceEnv['HOME']) ||
    os.homedir() ||
    os.tmpdir();

  const envCliHome = sourceEnv[cliHomeKey]?.trim();
  const envConfigDirName = sourceEnv[configDirNameKey]?.trim();
  if (envCliHome || envConfigDirName) {
    const { userConfigDirName } = resolveConfigDirectoryNames({
      rawValue: envConfigDirName,
      envName: configDirNameKey,
      userDefault: process.env['BRAND_USER_CONFIG_DIR_NAME'] || '.qwen',
      projectDefault: process.env['BRAND_PROJECT_CONFIG_DIR_NAME'] || '.qwen',
    });
    const cliHomeBase = envCliHome
      ? path.resolve(resolvedBase, envCliHome)
      : effectiveHome;
    return path.join(cliHomeBase, userConfigDirName).normalize('NFC');
  }

  const legacyHomeEnv = sourceEnv['QWEN_HOME']?.trim();
  if (legacyHomeEnv) {
    return path
      .resolve(resolvedBase, expandTilde(legacyHomeEnv, effectiveHome))
      .normalize('NFC');
  }

  const defaultUserDirName =
    process.env['BRAND_USER_CONFIG_DIR_NAME'] || '.qwen';
  return path.join(effectiveHome, defaultUserDirName).normalize('NFC');
}

export const qwenServeHost: ServeHost = {
  // The release version, not the kernel's: Managed mode picks the runtime to
  // download by it, and an SSH runtime must report the same one.
  getVersion: async () => version,
  resolveMemoryImportTarget: async (projectRoot, env) => {
    const {
      Storage,
      getAutoMemoryDir,
      getConfigHomeDir,
      resolveConfigDirectoryNames,
    } = await import('@qwen-code/core');
    const resolvedProjectRoot = path.resolve(projectRoot);
    const storage = new Storage(resolvedProjectRoot);
    await storage.initialize();
    const defaultAnchor = getConfigHomeDir();
    const relProjectDir = path.relative(
      defaultAnchor,
      getAutoMemoryDir(storage),
    );
    const anchorDir = resolveHarnessConfigHomeDir(
      env,
      resolveConfigDirectoryNames,
      resolvedProjectRoot,
    );
    return {
      layout: 'harness',
      userDir: path.join(anchorDir, 'memory'),
      projectDir: path.join(anchorDir, relProjectDir),
      anchorDir,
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
