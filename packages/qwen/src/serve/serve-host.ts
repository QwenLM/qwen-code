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

export function resolveHarnessConfigHomeDir(
  env: NodeJS.ProcessEnv | undefined,
  defaultConfigHomeDir: string,
  configHomeDirOverride: string | undefined,
  resolveConfigDirectoryNames: (options: {
    rawValue: string | undefined;
    envName: string;
    userDefault: string;
    projectDefault: string;
  }) => { userConfigDirName: string },
): string {
  if (!env) return defaultConfigHomeDir;
  const prefix = process.env['BRAND_ENV_PREFIX'] || 'QWEN_';
  const configDirKey = `${prefix}CONFIG_DIR`;
  const cliHomeKey = `${prefix}CLI_HOME`;
  const configDirNameKey = `${prefix}CONFIG_DIR_NAME`;
  const envConfigDir = env[configDirKey];
  const envCliHome = env[cliHomeKey];
  const envHome =
    env['HOME'] ||
    (process.platform === 'win32' ? env['USERPROFILE'] : undefined);
  const envConfigDirName = env[configDirNameKey];
  const processHome =
    process.env['HOME'] ||
    (process.platform === 'win32' ? process.env['USERPROFILE'] : undefined);
  const hasEnvOverride =
    (envConfigDir !== undefined &&
      envConfigDir !== process.env[configDirKey]) ||
    (envCliHome !== undefined && envCliHome !== process.env[cliHomeKey]) ||
    (envHome !== undefined && envHome !== processHome) ||
    (envConfigDirName !== undefined &&
      envConfigDirName !== process.env[configDirNameKey]);

  if (!hasEnvOverride && configHomeDirOverride) {
    return defaultConfigHomeDir;
  }
  if (envConfigDir) {
    return path.resolve(envConfigDir).normalize('NFC');
  }
  if (!envCliHome && !envHome && !envConfigDirName) {
    return defaultConfigHomeDir;
  }
  const { userConfigDirName } = resolveConfigDirectoryNames({
    rawValue: envConfigDirName ?? process.env[configDirNameKey],
    envName: configDirNameKey,
    userDefault: process.env['BRAND_USER_CONFIG_DIR_NAME'] || '.qwen',
    projectDefault: process.env['BRAND_PROJECT_CONFIG_DIR_NAME'] || '.qwen',
  });
  const effectiveHome = envCliHome || envHome || os.homedir();
  return path.join(effectiveHome, userConfigDirName).normalize('NFC');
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
      getConfigHomeDirOverride,
      resolveConfigDirectoryNames,
    } = await import('@qwen-code/core');
    const storage = new Storage(path.resolve(projectRoot));
    await storage.initialize();
    const defaultAnchor = getConfigHomeDir();
    const relProjectDir = path.relative(
      defaultAnchor,
      getAutoMemoryDir(storage),
    );
    const anchorDir = resolveHarnessConfigHomeDir(
      env,
      defaultAnchor,
      getConfigHomeDirOverride(),
      resolveConfigDirectoryNames,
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
