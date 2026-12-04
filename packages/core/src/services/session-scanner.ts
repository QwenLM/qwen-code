/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { chmodSync, existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBundleDir } from '../utils/bundlePaths.js';
import type { SessionTitleSidecarSource } from './session-title-sidecar.js';
import type { TitleSource } from './chatRecordingService.js';

const moduleFile = fileURLToPath(import.meta.url);
const moduleDirectory = resolveBundleDir(import.meta.url);

export const RUST_SESSION_SCAN_DEFAULT_MIN_FILES = 32;
const MAX_SCAN_STDOUT_BYTES = 64 * 1024 * 1024;
const SCAN_TIMEOUT_MS = 30_000;

const SUPPORTED_TARGETS: Record<string, string> = {
  'x64-linux': 'qwen-session-scan',
  'arm64-linux': 'qwen-session-scan',
  'x64-darwin': 'qwen-session-scan',
  'arm64-darwin': 'qwen-session-scan',
  'x64-win32': 'qwen-session-scan.exe',
};

const failedBinaryPaths = new Set<string>();

export type SessionScannerExecFile = typeof execFile;
let execFileImpl: SessionScannerExecFile = execFile;

export function setSessionScannerExecFileForTesting(
  fn: SessionScannerExecFile | undefined,
): void {
  execFileImpl = fn ?? execFile;
}

export interface RustCatalogTitleSidecar {
  displayName: string;
  source: SessionTitleSidecarSource;
}

export type RustCatalogEntry =
  | {
      name: string;
      mtimeMs: number;
      status: 'skip' | 'fallback';
    }
  | {
      name: string;
      mtimeMs: number;
      status: 'ok';
      sessionId: string;
      cwd: string;
      startTime: string;
      gitBranch?: string;
      promptText?: string;
      parentSessionId?: string;
      sourceType?: string;
      sourceId?: string;
      customTitle?: string;
      titleSource?: TitleSource;
      titleSidecar?: RustCatalogTitleSidecar;
    };

export interface RustCatalogScanResult {
  truncated: boolean;
  entries: RustCatalogEntry[];
}

export type RustProjectIdEntry =
  | {
      name: string;
      status: 'skip' | 'fallback';
    }
  | {
      name: string;
      status: 'ok';
      sessionId: string;
      cwd: string;
    };

export interface RustCatalogScanOptions {
  maxFiles?: number;
  cursorMtime?: number;
  cursorInclusive?: boolean;
  signal?: AbortSignal;
  binaryPath?: string;
}

export interface RustProjectIdScanOptions {
  maxFiles?: number;
  signal?: AbortSignal;
  binaryPath?: string;
}

export function resetSessionScannerCacheForTesting(): void {
  failedBinaryPaths.clear();
  execFileImpl = execFile;
}

export function isRustSessionScanDisabled(): boolean {
  const value = process.env['QWEN_DISABLE_RUST_SESSION_SCAN']?.trim();
  return value === '1' || value?.toLowerCase() === 'true';
}

export function getRustSessionScanMinFiles(): number {
  const raw = process.env['QWEN_SESSION_SCAN_MIN_FILES']?.trim();
  if (!raw) return RUST_SESSION_SCAN_DEFAULT_MIN_FILES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_SESSION_SCAN_DEFAULT_MIN_FILES;
}

export function sessionScannerPath(
  platform = process.platform,
  arch = process.arch,
): string | undefined {
  const targetKey = `${arch}-${platform}`;
  const binaryName = SUPPORTED_TARGETS[targetKey];
  if (!binaryName) return undefined;

  const inSourceServices =
    ['session-scanner.ts', 'session-scanner.js'].includes(
      path.basename(moduleFile),
    ) && moduleDirectory.endsWith(`${path.sep}src${path.sep}services`);
  const levelsUp = !inSourceServices ? 0 : moduleFile.endsWith('.ts') ? 2 : 3;
  return path.join(
    moduleDirectory,
    ...Array<string>(levelsUp).fill('..'),
    'vendor',
    'session-scan',
    targetKey,
    binaryName,
  );
}

export function resolveSessionScanner(
  requestedPath?: string,
): string | undefined {
  if (requestedPath === undefined && isRustSessionScanDisabled()) {
    return undefined;
  }
  const envOverride =
    requestedPath === undefined
      ? process.env['QWEN_SESSION_SCAN_BIN']?.trim()
      : undefined;
  const candidate =
    requestedPath ?? (envOverride || undefined) ?? sessionScannerPath();
  if (!candidate || !path.isAbsolute(candidate)) {
    return undefined;
  }
  if (failedBinaryPaths.has(candidate) || !existsSync(candidate)) {
    return undefined;
  }
  let resolved: string;
  try {
    resolved = realpathSync(candidate);
  } catch {
    return undefined;
  }
  if (failedBinaryPaths.has(resolved)) {
    return undefined;
  }
  if (process.platform !== 'win32' && requestedPath === undefined) {
    try {
      const mode = statSync(resolved).mode;
      if ((mode & 0o111) === 0) {
        chmodSync(resolved, 0o755);
      }
    } catch {
      // Read-only install or permission denied: let execution attempt decide
      // and fall back cleanly if non-executable.
    }
  }
  return resolved;
}

function runSessionScanner(
  binary: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    execFileImpl(
      binary,
      args,
      {
        encoding: 'utf8',
        maxBuffer: MAX_SCAN_STDOUT_BYTES,
        timeout: SCAN_TIMEOUT_MS,
        signal,
      },
      (error, stdout) => {
        if (error) {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          const code = (error as NodeJS.ErrnoException).code as
            | string
            | number
            | undefined;
          if (
            code === 'ENOENT' ||
            code === 'EACCES' ||
            code === 'ENOEXEC' ||
            code === 'EPERM' ||
            code === 126 ||
            code === 127
          ) {
            failedBinaryPaths.add(binary);
          }
          resolve(undefined);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function parseTitleSidecar(raw: unknown): RustCatalogTitleSidecar | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const displayName = obj['displayName'];
  const source = obj['source'];
  if (
    typeof displayName !== 'string' ||
    displayName.length === 0 ||
    (source !== 'manual' && source !== 'auto' && source !== 'prompt')
  ) {
    return undefined;
  }
  return { displayName, source };
}

function parseCatalogEntry(raw: unknown): RustCatalogEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const name = obj['name'];
  const mtimeMs = obj['mtimeMs'];
  const status = obj['status'];
  if (
    typeof name !== 'string' ||
    typeof mtimeMs !== 'number' ||
    !Number.isFinite(mtimeMs)
  ) {
    return undefined;
  }
  if (status === 'skip' || status === 'fallback') {
    return { name, mtimeMs, status };
  }
  if (status !== 'ok') return undefined;

  const sessionId = obj['sessionId'];
  const cwd = obj['cwd'];
  const startTime = obj['startTime'];
  if (
    typeof sessionId !== 'string' ||
    typeof cwd !== 'string' ||
    typeof startTime !== 'string'
  ) {
    return undefined;
  }
  const titleSource = obj['titleSource'];
  const validTitleSource: TitleSource | undefined =
    titleSource === 'manual' || titleSource === 'auto'
      ? titleSource
      : undefined;

  const parsedSidecar =
    obj['titleSidecar'] !== undefined
      ? parseTitleSidecar(obj['titleSidecar'])
      : undefined;

  return {
    name,
    mtimeMs,
    status: 'ok',
    sessionId,
    cwd,
    startTime,
    ...(typeof obj['gitBranch'] === 'string'
      ? { gitBranch: obj['gitBranch'] }
      : {}),
    ...(typeof obj['promptText'] === 'string'
      ? { promptText: obj['promptText'] }
      : {}),
    ...(typeof obj['parentSessionId'] === 'string'
      ? { parentSessionId: obj['parentSessionId'] }
      : {}),
    ...(typeof obj['sourceType'] === 'string'
      ? { sourceType: obj['sourceType'] }
      : {}),
    ...(typeof obj['sourceId'] === 'string'
      ? { sourceId: obj['sourceId'] }
      : {}),
    ...(typeof obj['customTitle'] === 'string'
      ? { customTitle: obj['customTitle'] }
      : {}),
    ...(validTitleSource ? { titleSource: validTitleSource } : {}),
    ...(parsedSidecar !== undefined ? { titleSidecar: parsedSidecar } : {}),
  };
}

export async function scanCatalogWithRust(
  chatsDir: string,
  options: RustCatalogScanOptions = {},
): Promise<RustCatalogScanResult | undefined> {
  options.signal?.throwIfAborted();
  const binary = resolveSessionScanner(options.binaryPath);
  if (!binary) return undefined;

  const args = ['scan-catalog', chatsDir];
  if (options.maxFiles !== undefined) {
    args.push('--max-files', String(options.maxFiles));
  }
  if (options.cursorMtime !== undefined) {
    args.push('--cursor-mtime', String(options.cursorMtime));
    if (options.cursorInclusive) {
      args.push('--cursor-inclusive');
    }
  }

  const stdout = await runSessionScanner(binary, args, options.signal);
  if (stdout === undefined) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const payload = parsed as Record<string, unknown>;
  if (
    payload['version'] !== 1 ||
    typeof payload['truncated'] !== 'boolean' ||
    !Array.isArray(payload['entries'])
  ) {
    return undefined;
  }

  const entries: RustCatalogEntry[] = [];
  for (const rawEntry of payload['entries']) {
    const entry = parseCatalogEntry(rawEntry);
    if (!entry) return undefined;
    entries.push(entry);
  }
  return { truncated: payload['truncated'], entries };
}

function parseProjectIdEntry(raw: unknown): RustProjectIdEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const name = obj['name'];
  const status = obj['status'];
  if (typeof name !== 'string') return undefined;
  if (status === 'skip' || status === 'fallback') {
    return { name, status };
  }
  if (status !== 'ok') return undefined;
  const sessionId = obj['sessionId'];
  const cwd = obj['cwd'];
  if (typeof sessionId !== 'string' || typeof cwd !== 'string') {
    return undefined;
  }
  return { name, status: 'ok', sessionId, cwd };
}

export async function scanProjectIdsWithRust(
  chatsDir: string,
  options: RustProjectIdScanOptions = {},
): Promise<RustProjectIdEntry[] | undefined> {
  options.signal?.throwIfAborted();
  const binary = resolveSessionScanner(options.binaryPath);
  if (!binary) return undefined;

  const args = ['scan-project-ids', chatsDir];
  if (options.maxFiles !== undefined) {
    args.push('--max-files', String(options.maxFiles));
  }

  const stdout = await runSessionScanner(binary, args, options.signal);
  if (stdout === undefined) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const payload = parsed as Record<string, unknown>;
  if (payload['version'] !== 1 || !Array.isArray(payload['entries'])) {
    return undefined;
  }

  const entries: RustProjectIdEntry[] = [];
  for (const rawEntry of payload['entries']) {
    const entry = parseProjectIdEntry(rawEntry);
    if (!entry) return undefined;
    entries.push(entry);
  }
  return entries;
}
