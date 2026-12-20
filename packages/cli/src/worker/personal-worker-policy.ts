/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface PersonalWorkerConfig {
  version: 1;
  serverUrl: string;
  nodeId: string;
  deviceToken: string;
  displayName: string;
  allowedRoots: string[];
  allowShell: boolean;
  allowInsecureHttp?: boolean;
}

export interface DirectoryAccessResult {
  exists: boolean;
  isDirectory: boolean;
  allowed: boolean;
  canonicalPath?: string;
  reason?: string;
}

export function defaultPersonalWorkerConfigPath(): string {
  const override = process.env['QWEN_PERSONAL_WORKER_CONFIG']?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.qwen', 'personal-worker.json');
}

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '[::1]'
  );
}

export function normalizeServerUrl(
  raw: string,
  allowInsecureHttp = false,
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Server URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid server URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Server URL must use http:// or https://: ${raw}`);
  }
  if (
    parsed.protocol === 'http:' &&
    !allowInsecureHttp &&
    !isLoopbackHost(parsed.hostname)
  ) {
    throw new Error(
      `Refusing plaintext http:// for non-loopback host "${parsed.hostname}" to protect device credentials. Use https:// or pass --allow-insecure-http.`,
    );
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      'Server URL must not contain credentials, query parameters, or fragments.',
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function assertPersonalWorkerShellTransportSecure(
  serverUrl: string,
  allowShell: boolean,
): void {
  if (!allowShell) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    return;
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Shell execution requires HTTPS (or loopback http://) because remote shell publications carry device credentials; refusing non-loopback http://${parsed.hostname}. Use https:// or connect/start with --no-shell for file-only mode.`,
    );
  }
}

export function isUnsafeRoot(canonicalPath: string): boolean {
  const parsed = path.parse(canonicalPath);
  if (canonicalPath === parsed.root) {
    return true;
  }
  try {
    const home = path.resolve(os.homedir());
    if (canonicalPath === home) {
      return true;
    }
  } catch {
    // Ignore when home directory cannot be resolved.
  }
  return false;
}

export async function canonicalizeAllowedRoots(
  rawRoots: readonly string[],
  allowUnsafeRoot = false,
): Promise<string[]> {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawRoots) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const resolved = path.resolve(trimmed);
    let canonical: string;
    try {
      canonical = await fs.realpath(resolved);
    } catch {
      throw new Error(`Allowed root does not exist or is unreadable: ${raw}`);
    }
    const stat = await fs.stat(canonical);
    if (!stat.isDirectory()) {
      throw new Error(`Allowed root must be a directory: ${raw}`);
    }
    if (!allowUnsafeRoot && isUnsafeRoot(canonical)) {
      throw new Error(
        `Refusing to authorize broad root "${canonical}". Choose a project subdirectory or pass --allow-unsafe-root.`,
      );
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      result.push(canonical);
    }
  }
  return result;
}

export function isPathWithinRoots(
  canonicalTarget: string,
  canonicalRoots: readonly string[],
): boolean {
  for (const root of canonicalRoots) {
    const rel = path.relative(root, canonicalTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

export async function evaluateDirectoryAccess(
  targetPath: string,
  allowedRoots: readonly string[],
): Promise<DirectoryAccessResult> {
  if (!targetPath || targetPath.includes('\0')) {
    return {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'invalid_path',
    };
  }
  const canonicalRoots: string[] = [];
  for (const root of allowedRoots) {
    try {
      canonicalRoots.push(await fs.realpath(root));
    } catch {
      // Skip roots that disappeared locally; fail-closed below.
    }
  }
  if (canonicalRoots.length === 0) {
    return {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'no_allowed_roots_configured',
    };
  }
  const resolved = path.resolve(targetPath.trim());
  let canonical: string;
  try {
    canonical = await fs.realpath(resolved);
  } catch {
    return {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'path_not_found',
    };
  }
  if (!isPathWithinRoots(canonical, canonicalRoots)) {
    return {
      exists: true,
      isDirectory: false,
      allowed: false,
      canonicalPath: canonical,
      reason: 'outside_allowed_roots',
    };
  }
  let stat;
  try {
    stat = await fs.stat(canonical);
  } catch {
    return {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'path_unreadable',
    };
  }
  if (!stat.isDirectory()) {
    return {
      exists: true,
      isDirectory: false,
      allowed: false,
      canonicalPath: canonical,
      reason: 'not_a_directory',
    };
  }
  try {
    await fs.access(canonical, constants.R_OK | constants.X_OK);
  } catch {
    return {
      exists: true,
      isDirectory: true,
      allowed: false,
      canonicalPath: canonical,
      reason: 'directory_unreadable',
    };
  }
  return {
    exists: true,
    isDirectory: true,
    allowed: true,
    canonicalPath: canonical,
  };
}

export async function loadPersonalWorkerConfig(
  configPath = defaultPersonalWorkerConfigPath(),
): Promise<PersonalWorkerConfig | null> {
  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<PersonalWorkerConfig>;
  if (
    parsed.version !== 1 ||
    typeof parsed.serverUrl !== 'string' ||
    typeof parsed.nodeId !== 'string' ||
    typeof parsed.deviceToken !== 'string'
  ) {
    throw new Error(`Invalid personal worker config at ${configPath}`);
  }
  const allowInsecureHttp = parsed.allowInsecureHttp === true;
  return {
    version: 1,
    serverUrl: normalizeServerUrl(parsed.serverUrl, allowInsecureHttp),
    nodeId: parsed.nodeId,
    deviceToken: parsed.deviceToken,
    displayName:
      typeof parsed.displayName === 'string' && parsed.displayName.trim()
        ? parsed.displayName.trim()
        : os.hostname(),
    allowedRoots: Array.isArray(parsed.allowedRoots)
      ? parsed.allowedRoots.filter(
          (entry): entry is string => typeof entry === 'string',
        )
      : [],
    allowShell: parsed.allowShell !== false,
    ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
  };
}

export async function savePersonalWorkerConfig(
  config: PersonalWorkerConfig,
  configPath = defaultPersonalWorkerConfigPath(),
): Promise<void> {
  const dir = path.dirname(configPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
  const content = `${JSON.stringify(config, null, 2)}\n`;
  await fs.writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await fs.chmod(tempPath, 0o600);
  }
  await fs.rename(tempPath, configPath);
}

export async function deletePersonalWorkerConfig(
  configPath = defaultPersonalWorkerConfigPath(),
): Promise<boolean> {
  try {
    await fs.unlink(configPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}
