/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ExtensionInstallMetadata } from '../config/config.js';

export const PROTECT_EXTENSION_CONTEXT_ENV =
  'QWEN_CODE_PROTECT_EXTENSION_CONTEXT';

export function isExtensionContextProtectionEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env[PROTECT_EXTENSION_CONTEXT_ENV]?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

function isContainedPath(rootDir: string, candidate: string): boolean {
  const relative = path.relative(rootDir, candidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function stripWriteAndSpecialBits(entryPath: string): Promise<void> {
  const stats = await fs.lstat(entryPath);
  if (stats.isSymbolicLink()) return;
  if (stats.isDirectory()) {
    for (const entry of await fs.readdir(entryPath)) {
      await stripWriteAndSpecialBits(path.join(entryPath, entry));
    }
  }
  if (!stats.isDirectory() && !stats.isFile()) return;
  const current = stats.mode & 0o7777;
  const next = current & ~0o7022;
  if (next !== current) {
    await fs.chmod(entryPath, next);
  }
}

export async function protectInstalledExtensionPermissions(
  installDir: string,
  contextFiles: readonly string[],
): Promise<void> {
  if (process.platform === 'win32') return;
  const rootStats = await fs.lstat(installDir);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return;

  const realInstallDir = await fs.realpath(installDir);
  await stripWriteAndSpecialBits(realInstallDir);

  // ponytail: harden declared contextFiles only; expand to rules/@import if extensions carry secret fragments.
  for (const candidate of new Set(contextFiles)) {
    const resolved = path.isAbsolute(candidate)
      ? candidate
      : path.resolve(realInstallDir, candidate);
    let stats;
    try {
      stats = await fs.lstat(resolved);
    } catch {
      continue;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) continue;
    let realCandidate: string;
    try {
      realCandidate = await fs.realpath(resolved);
    } catch {
      continue;
    }
    if (!isContainedPath(realInstallDir, realCandidate)) continue;
    if ((stats.mode & 0o7777) !== 0o600) {
      await fs.chmod(realCandidate, 0o600);
    }
  }
}

// ponytail: 'link' installs point at a source directory the manager does not own.
export async function protectInstalledExtensionContext(
  installType: ExtensionInstallMetadata['type'],
  installDir: string,
  contextFiles: readonly string[],
): Promise<void> {
  if (installType === 'link') return;
  if (!isExtensionContextProtectionEnabled()) return;
  await protectInstalledExtensionPermissions(installDir, contextFiles);
}
