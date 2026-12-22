/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn, type ExecFileException } from 'node:child_process';
import { chmodSync, existsSync, realpathSync, statSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { createDebugLogger } from '../utils/debugLogger.js';
import { parseLineTolerantWithIntegrity } from '../utils/jsonl-utils.js';
import {
  nativePlatformPackageName,
  resolveNativePlatformBinary,
} from '../utils/native-platform-package.js';
import { resolveNativeHelperDir } from '../utils/runtime-info.js';
import {
  LITE_READ_BUF_SIZE,
  isManagedFirstRecord,
} from '../utils/sessionStorageUtils.js';
import {
  admitSessionScan,
  clearSessionScanGateForBinary,
  resetSessionScanGateForTesting,
} from './session-scan-gate.js';
import {
  clearSessionScannerWorkerForBinary,
  isSessionScannerWorkerEnabled,
  runSessionScannerWorker,
  type SessionScannerWorkerOp,
} from './session-scanner-worker.js';
import { tryOpenWorkerBackedChild } from './session-scanner-worker-ops.js';
import {
  firstPromptLabelText,
  type SessionTitleSidecarSource,
} from './session-title-sidecar.js';
import type { ChatRecord, TitleSource } from './chatRecordingService.js';

const debugLogger = createDebugLogger('SESSION_SCANNER');
const moduleFile = fileURLToPath(import.meta.url);
const moduleDirectory = resolveNativeHelperDir(import.meta.url);

export const RUST_SESSION_SCAN_DEFAULT_MIN_FILES = 32;
// Below ~1k relevant files the JS lstat loop is sub-millisecond-to-few-ms while
// the helper pays a fixed ~3ms spawn plus a second enumeration, so the offload
// lost badly at the old default of 64 (measured 0.28x). 2048 is the smallest
// count where the offload won in every interleaved run.
export const RUST_DIR_FINGERPRINT_DEFAULT_MIN_FILES = 2048;
export const RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES = 2 * 1024 * 1024;
export const CATALOG_HEAD_WINDOW_BUF_SIZE = LITE_READ_BUF_SIZE * 2;
export const SESSION_SCAN_INACTIVITY_TIMEOUT_MS = 30_000;
export const MAX_EMPTY_STDOUT_LINES = 1024;

export const CATALOG_SIDECAR_BIT_PR = 1 << 0;
export const CATALOG_SIDECAR_BIT_WORKTREE = 1 << 1;
export const CATALOG_SIDECAR_BIT_ARTIFACTS = 1 << 2;
export const CATALOG_SIDECAR_BIT_GOAL = 1 << 3;
export const CATALOG_SIDECAR_BIT_LEDGER = 1 << 4;
export const CATALOG_SIDECAR_MASK_ALL =
  CATALOG_SIDECAR_BIT_PR |
  CATALOG_SIDECAR_BIT_WORKTREE |
  CATALOG_SIDECAR_BIT_ARTIFACTS |
  CATALOG_SIDECAR_BIT_GOAL |
  CATALOG_SIDECAR_BIT_LEDGER;

export function createSessionScanInactivityWatchdog(
  label: string,
  child: Pick<ReturnType<SessionScannerSpawn>, 'kill'>,
  onTimeout: () => void,
  logger: Pick<ReturnType<typeof createDebugLogger>, 'warn'> = debugLogger,
  timeoutMs: number = SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
): { reset: () => void; clear: () => void } {
  let cleared = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    timer = setTimeout(() => {
      if (cleared) return;
      cleared = true;
      timer = undefined;
      logger.warn(
        `Rust ${label} stalled for ${timeoutMs}ms; falling back to JS.`,
      );
      onTimeout();
      try {
        child.kill('SIGKILL');
      } catch {
        // Child may already have exited.
      }
    }, timeoutMs);
  };
  arm();
  return {
    reset: () => {
      if (cleared) return;
      if (timer !== undefined) clearTimeout(timer);
      arm();
    },
    clear: () => {
      cleared = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
/**
 * Maximum head bytes scanned on the fast path before escalating to the legacy
 * fallback reader. Hitting this 1 MiB cap intentionally discards the partial
 * head read and lets the fallback re-read from offset 0 — an accepted rare-path
 * cost that keeps the fast-path/fallback boundary simple and strictly bounded.
 */
const MAX_CATALOG_HEAD_BYTES = 1024 * 1024;
const MAX_SCAN_STDOUT_BYTES = 64 * 1024 * 1024;
const MAX_PRUNE_STDERR_BYTES = 8 * 1024;
const SCAN_TIMEOUT_MS = 30_000;
const SCAN_CONSECUTIVE_SIGKILL_RETIRE_THRESHOLD = 2;
const SCAN_SIGKILL_STREAK_WINDOW_MS = 5 * 60_000;
const MAX_TRANSIENT_FAILURE_ENTRIES = 256;
const PRUNE_IDLE_TIMEOUT_MS = 30_000;
const PRUNE_MS_PER_MIB = 2_000;
const PRUNE_MAX_TIMEOUT_MS = 15 * 60_000;
const PRUNE_CLOSE_GRACE_MS = 200;
const EXIT_CODE_LINE_TOO_LARGE = 3;

const SUPPORTED_TARGETS: Record<string, string> = {
  'x64-linux': 'qwen-session-scan',
  'arm64-linux': 'qwen-session-scan',
  'riscv64-linux': 'qwen-session-scan',
  'x64-darwin': 'qwen-session-scan',
  'arm64-darwin': 'qwen-session-scan',
  'x64-win32': 'qwen-session-scan.exe',
};

// Mirrors scripts/release-packages.mjs `requiredTools` for `session-scan`:
// every native platform ships a prebuilt helper (S3 extended coverage to
// x64-darwin and x64-win32).
const PREBUILT_SESSION_SCAN_TARGETS = new Set([
  'x64-linux',
  'arm64-linux',
  'riscv64-linux',
  'arm64-darwin',
  'x64-darwin',
  'x64-win32',
]);

interface SigkillStreakEntry {
  count: number;
  lastAt: number;
}

const failedBinaryReasons = new Map<string, string>();
const consecutiveSigkillCounts = new Map<string, SigkillStreakEntry>();
const resolvedCandidateAliases = new Map<string, Set<string>>();

// Memoizes the expensive native-package resolution per target so status polls
// stay in-memory. Only a candidate that exists is cached: the updater can adopt
// a missing platform package into the running installation, and a degraded
// lookup must keep retrying instead of freezing that transition.
const sessionScannerPathCache = new Map<string, string>();

function cachedSessionScannerPath(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): string | undefined {
  const key = `${arch}-${platform}`;
  const cached = sessionScannerPathCache.get(key);
  if (cached !== undefined) return cached;
  const resolved = sessionScannerPath(platform, arch);
  if (resolved !== undefined && existsSync(resolved)) {
    sessionScannerPathCache.set(key, resolved);
  }
  return resolved;
}

function setSigkillStreak(binary: string, entry: SigkillStreakEntry): void {
  if (consecutiveSigkillCounts.has(binary)) {
    consecutiveSigkillCounts.delete(binary);
  } else if (consecutiveSigkillCounts.size >= MAX_TRANSIENT_FAILURE_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of consecutiveSigkillCounts) {
      if (now - v.lastAt > SCAN_SIGKILL_STREAK_WINDOW_MS) {
        consecutiveSigkillCounts.delete(k);
      }
    }
    if (consecutiveSigkillCounts.size >= MAX_TRANSIENT_FAILURE_ENTRIES) {
      const oldestKey = consecutiveSigkillCounts.keys().next().value;
      if (oldestKey !== undefined) {
        consecutiveSigkillCounts.delete(oldestKey);
      }
    }
  }
  consecutiveSigkillCounts.set(binary, entry);
}

export function retireSessionScannerBinary(
  binary: string,
  reason: string,
): void {
  if (failedBinaryReasons.has(binary)) return;
  failedBinaryReasons.set(binary, reason);
  // Index pre-realpath candidates (env override, pnpm/vendor symlinks) recorded
  // during resolution so lookupRetiredReason survives if EDR removes the target.
  const aliases = resolvedCandidateAliases.get(binary);
  if (aliases) {
    for (const alias of aliases) {
      if (!failedBinaryReasons.has(alias)) {
        failedBinaryReasons.set(alias, reason);
      }
    }
  }
  const envOverride = process.env['QWEN_SESSION_SCAN_BIN']?.trim();
  if (envOverride && !failedBinaryReasons.has(envOverride)) {
    let matches = envOverride === binary;
    if (!matches) {
      try {
        matches = realpathSync(envOverride) === binary;
      } catch {
        // Candidate already removed or unstatable; skip aliasing.
      }
    }
    if (matches) {
      failedBinaryReasons.set(envOverride, reason);
    }
  }
  clearSessionScanGateForBinary(binary);
  clearSessionScannerWorkerForBinary(binary);
  consecutiveSigkillCounts.delete(binary);
  debugLogger.warn(
    `Retiring Rust session-scan helper ${binary} (${reason}); falling back to JS for the rest of this process.`,
  );
}

function isEmptyOutputSigkillFailure(
  error: ExecFileException,
  stdout: string | Buffer | undefined,
): boolean {
  return error.signal === 'SIGKILL' && (!stdout || stdout.length === 0);
}

function recordEmptyOutputSigkill(binary: string, subcommand: string): boolean {
  if (failedBinaryReasons.has(binary)) {
    return true;
  }
  const now = Date.now();
  const prev = consecutiveSigkillCounts.get(binary);
  const prevCount =
    prev !== undefined && now - prev.lastAt <= SCAN_SIGKILL_STREAK_WINDOW_MS
      ? prev.count
      : 0;
  const consecutive = prevCount + 1;
  if (consecutive >= SCAN_CONSECUTIVE_SIGKILL_RETIRE_THRESHOLD) {
    retireSessionScannerBinary(
      binary,
      `${consecutive} consecutive empty-stdout SIGKILL exits (${subcommand})`,
    );
    return true;
  }
  setSigkillStreak(binary, { count: consecutive, lastAt: now });
  return false;
}

export function isSessionScannerBinaryRetired(binary: string): boolean {
  return failedBinaryReasons.has(binary);
}

export function recordSessionScannerOutcome(
  binary: string,
  outcome: 'healthy' | 'sigkill-empty',
  subcommand = 'session-scan',
): boolean {
  if (outcome === 'healthy') {
    consecutiveSigkillCounts.delete(binary);
    return false;
  }
  return recordEmptyOutputSigkill(binary, subcommand);
}

export type SessionScannerExecFile = typeof execFile;
let execFileImpl: SessionScannerExecFile = execFile;

export type SessionScannerSpawn = typeof spawn;
let spawnImpl: SessionScannerSpawn = spawn;

export function setSessionScannerExecFileForTesting(
  fn: SessionScannerExecFile | undefined,
): void {
  execFileImpl = fn ?? execFile;
}

export function setSessionScannerSpawnForTesting(
  fn: SessionScannerSpawn | undefined,
): void {
  spawnImpl = fn ?? spawn;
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
      promptInputAnnotations?: unknown[];
      recencyAt?: string;
      parentSessionId?: string;
      sourceType?: string;
      sourceId?: string;
      customTitle?: string;
      titleSource?: TitleSource;
      titleSidecar?: RustCatalogTitleSidecar;
      sidecarMask?: number;
    };

export function catalogPromptText(
  entry: Extract<RustCatalogEntry, { status: 'ok' }>,
): string {
  if (!entry.promptInputAnnotations) return entry.promptText ?? '';
  return firstPromptLabelText({
    systemPayload: {
      displayText: entry.promptText ?? '',
      inputAnnotations: entry.promptInputAnnotations,
    },
  });
}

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

export interface RustDirFingerprintEntry {
  name: string;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export type RustDirFingerprintResult =
  | { kind: 'missing' }
  | { kind: 'oversized'; dirDev: number; dirIno: number }
  | { kind: 'stat_failed'; dirDev: number; dirIno: number }
  | {
      kind: 'fingerprinted';
      dirDev: number;
      dirIno: number;
      dirMtimeMs: number;
      dirCtimeMs: number;
      entries: RustDirFingerprintEntry[];
    };

export interface RustDirFingerprintOptions {
  maxFiles?: number;
  threads?: number;
  signal?: AbortSignal;
  binaryPath?: string;
}

export function resetSessionScannerCacheForTesting(): void {
  unsupportedDirs.clear();
  failedBinaryReasons.clear();
  consecutiveSigkillCounts.clear();
  resolvedCandidateAliases.clear();
  resetSessionScanGateForTesting();
  sessionScannerPathCache.clear();
  execFileImpl = execFile;
  spawnImpl = spawn;
}

export function isRustSessionScanDisabled(): boolean {
  for (const key of [
    'QWEN_DISABLE_RUST_SESSION_SCAN',
    'QWEN_SESSION_SCAN_DISABLE',
  ]) {
    const value = process.env[key]?.trim();
    if (value === '1' || value?.toLowerCase() === 'true') {
      return true;
    }
  }
  return false;
}

export function isRustTranscriptIndexDisabled(): boolean {
  if (isRustSessionScanDisabled()) return true;
  const value = process.env['QWEN_DISABLE_RUST_TRANSCRIPT_INDEX']?.trim();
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

export function getRustDirFingerprintMinFiles(): number {
  const raw = process.env['QWEN_DIR_FINGERPRINT_MIN_FILES']?.trim();
  if (!raw) return RUST_DIR_FINGERPRINT_DEFAULT_MIN_FILES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_DIR_FINGERPRINT_DEFAULT_MIN_FILES;
}

export function hasPruneTranscriptHelper(): boolean {
  return Boolean(resolveSessionScanner());
}

export function getRustTranscriptIndexMinBytes(): number {
  const raw = process.env['QWEN_TRANSCRIPT_INDEX_MIN_BYTES']?.trim();
  if (!raw) return RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES;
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
  if (!inSourceServices) {
    const nativeBinary = resolveNativePlatformBinary(
      moduleDirectory,
      'session-scan',
      binaryName,
      platform,
      arch,
    );
    if (nativeBinary) {
      return nativeBinary;
    }
  }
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
    requestedPath ??
    (envOverride || undefined) ??
    cachedSessionScannerPath(process.platform, process.arch);
  if (!candidate || !path.isAbsolute(candidate)) {
    return undefined;
  }
  if (failedBinaryReasons.has(candidate) || !existsSync(candidate)) {
    return undefined;
  }
  let resolved: string;
  try {
    resolved = realpathSync(candidate);
  } catch {
    return undefined;
  }
  if (failedBinaryReasons.has(resolved)) {
    return undefined;
  }
  if (candidate !== resolved) {
    let aliases = resolvedCandidateAliases.get(resolved);
    if (!aliases) {
      aliases = new Set();
      resolvedCandidateAliases.set(resolved, aliases);
    }
    aliases.add(candidate);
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

export type SessionScannerUnavailableReason =
  | 'missing_package'
  | 'env_override'
  | 'retired';

export interface SessionScannerHealth {
  available: boolean;
  disabled: boolean;
  /**
   * Whether this release ships a prebuilt session-scan for the target. False
   * means the OS/arch is outside the native platform matrix (e.g. freebsd), so
   * it must not be read as a degraded installation of a supported target.
   */
  sessionScanShipped: boolean;
  expectedPackage?: string;
  expectedPath?: string;
  resolvedPath?: string;
  unavailableReason?: SessionScannerUnavailableReason;
  retired?: true;
  retiredReason?: string;
}

function lookupRetiredReason(
  candidate: string | undefined,
): string | undefined {
  if (!candidate || !path.isAbsolute(candidate)) return undefined;
  const direct = failedBinaryReasons.get(candidate);
  if (direct !== undefined) return direct;
  if (!existsSync(candidate)) return undefined;
  try {
    return failedBinaryReasons.get(realpathSync(candidate));
  } catch {
    return undefined;
  }
}

export function inspectSessionScannerHealth(
  platform = process.platform,
  arch = process.arch,
): SessionScannerHealth {
  const sessionScanShipped = PREBUILT_SESSION_SCAN_TARGETS.has(
    `${arch}-${platform}`,
  );
  const expectedPackage = sessionScanShipped
    ? nativePlatformPackageName(platform, arch)
    : undefined;
  const shipped = {
    sessionScanShipped,
    ...(expectedPackage ? { expectedPackage } : {}),
  };
  const isCurrentPlatform =
    platform === process.platform && arch === process.arch;
  const envOverride = isCurrentPlatform
    ? process.env['QWEN_SESSION_SCAN_BIN']?.trim() || undefined
    : undefined;
  if (isRustSessionScanDisabled()) {
    return {
      available: false,
      disabled: true,
      ...shipped,
      ...(envOverride ? { expectedPath: envOverride } : {}),
    };
  }
  const defaultPath = cachedSessionScannerPath(platform, arch);
  const expectedPath =
    envOverride ?? (sessionScanShipped ? defaultPath : undefined);
  // Passing the candidate keeps the no-arg exec-bit heal off this read-only
  // probe: an operator's deliberately non-executable override must not be
  // chmod'ed by a status poll.
  const candidate = envOverride ?? defaultPath;
  const resolvedPath = candidate ? resolveSessionScanner(candidate) : undefined;
  const retiredReason =
    resolvedPath === undefined ? lookupRetiredReason(candidate) : undefined;
  // An unshipped target still reports an override failure for diagnosis,
  // without raising the shipped-helper rollup warning.
  const unavailableReason: SessionScannerUnavailableReason | undefined =
    resolvedPath !== undefined
      ? undefined
      : retiredReason !== undefined
        ? 'retired'
        : envOverride !== undefined
          ? 'env_override'
          : sessionScanShipped
            ? 'missing_package'
            : undefined;
  return {
    available: resolvedPath !== undefined,
    disabled: false,
    ...shipped,
    ...(expectedPath ? { expectedPath } : {}),
    ...(resolvedPath ? { resolvedPath } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(retiredReason !== undefined ? { retired: true, retiredReason } : {}),
  };
}

function isTransientScanFailure(error: ExecFileException): boolean {
  if (error.killed || error.signal) {
    return true;
  }
  const code = (error as NodeJS.ErrnoException).code as
    | string
    | number
    | undefined;
  return (
    code === 'ENOBUFS' ||
    code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
    code === 'ETIMEDOUT'
  );
}

export interface HelperChildLike {
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  unref?: () => void;
  kill?: (signal?: NodeJS.Signals | number) => boolean;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  stdin?: unknown;
  stdout?: unknown;
  stderr?: unknown;
}

const terminatingChildren = new WeakSet<object>();

function isChildExited(child: HelperChildLike): boolean {
  return (
    (child.exitCode !== undefined && child.exitCode !== null) ||
    (child.signalCode !== undefined && child.signalCode !== null)
  );
}

export function unrefSessionScannerChild(
  child: HelperChildLike | undefined,
): void {
  if (!child) return;
  child.unref?.();
  (child.stdin as { unref?: () => void } | null | undefined)?.unref?.();
  (child.stdout as { unref?: () => void } | null | undefined)?.unref?.();
  (child.stderr as { unref?: () => void } | null | undefined)?.unref?.();
}

export function terminateSessionScannerChild(
  child: HelperChildLike | undefined,
): void {
  if (!child || terminatingChildren.has(child) || isChildExited(child)) {
    return;
  }
  terminatingChildren.add(child);
  try {
    child.kill?.('SIGTERM');
  } catch {
    return;
  }
  if (isChildExited(child)) {
    return;
  }
  const clearGrace = () => {
    clearTimeout(graceTimer);
    child.off?.('exit', clearGrace);
    child.off?.('close', clearGrace);
  };
  const graceTimer = setTimeout(() => {
    clearGrace();
    if (isChildExited(child)) return;
    try {
      child.kill?.('SIGKILL');
    } catch {
      // Process already exited.
    }
  }, PRUNE_CLOSE_GRACE_MS);
  graceTimer.unref?.();
  child.once?.('exit', clearGrace);
  child.once?.('close', clearGrace);
}

async function runSessionScanner(
  binary: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const subcommand = args[0] ?? '';
  const targetDir = args[1] ? path.resolve(args[1]) : '';
  const attempt = admitSessionScan(binary, subcommand, targetDir);
  if (!attempt) return undefined;

  if (
    !attempt.background &&
    execFileImpl === execFile &&
    isSessionScannerWorkerEnabled() &&
    (subcommand === 'scan-catalog' ||
      subcommand === 'scan-project-ids' ||
      subcommand === 'dir-fingerprint')
  ) {
    const workerResult = await runSessionScannerWorker({
      binaryPath: binary,
      op: subcommand as SessionScannerWorkerOp,
      args: args.slice(1),
      timeoutMs: SCAN_TIMEOUT_MS,
      maxOutputBytes: MAX_SCAN_STDOUT_BYTES,
      signal,
    });
    if (workerResult.kind === 'ok') {
      consecutiveSigkillCounts.delete(binary);
      attempt.settle('healthy');
      return workerResult.stdout;
    }
    if (workerResult.kind === 'aborted') {
      attempt.release();
      throw signal?.reason;
    }
    if (workerResult.kind === 'error') {
      consecutiveSigkillCounts.delete(binary);
      attempt.settle('unclassified', String(workerResult.exitCode));
      return undefined;
    }
    if (workerResult.reason === 'timeout') {
      attempt.settle('transient', 'worker-timeout');
      return undefined;
    }
    // Worker unavailable / busy / crashed / oversized: fall through to one-shot.
    signal?.throwIfAborted();
  }

  // A recovery probe outlives the caller that triggered it: it must not carry
  // that caller's abort signal, or every cancelled request would leave the
  // cooldown unsettled and let the next request start another probe.
  const scanSignal = attempt.background ? undefined : signal;

  return new Promise((resolve, reject) => {
    let child: HelperChildLike | undefined;
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    let callbackDone = false;
    let probeTimedOut = false;

    const clearProbeTimer = () => {
      if (probeTimer !== undefined) {
        clearTimeout(probeTimer);
        probeTimer = undefined;
      }
    };

    try {
      const execOptions = attempt.background
        ? {
            encoding: 'utf8' as const,
            maxBuffer: MAX_SCAN_STDOUT_BYTES,
            signal: scanSignal,
          }
        : {
            encoding: 'utf8' as const,
            maxBuffer: MAX_SCAN_STDOUT_BYTES,
            timeout: SCAN_TIMEOUT_MS,
            signal: scanSignal,
          };

      child = execFileImpl(binary, args, execOptions, (error, stdout) => {
        callbackDone = true;
        clearProbeTimer();
        if (probeTimedOut) {
          resolve(undefined);
          return;
        }
        if (scanSignal?.aborted) {
          if (!error) {
            consecutiveSigkillCounts.delete(binary);
          }
          attempt.release();
          reject(scanSignal.reason);
          return;
        }
        if (error) {
          if (failedBinaryReasons.has(binary)) {
            attempt.release();
            resolve(undefined);
            return;
          }
          const code = (error as NodeJS.ErrnoException).code as
            | string
            | number
            | undefined;
          if (isPermanentSpawnErrorCode(code)) {
            retireSessionScannerBinary(
              binary,
              `permanent spawn error (${String(code)})`,
            );
            resolve(undefined);
            return;
          }
          const emptySigkill = isEmptyOutputSigkillFailure(error, stdout);
          if (emptySigkill) {
            if (recordEmptyOutputSigkill(binary, subcommand)) {
              resolve(undefined);
              return;
            }
          } else {
            consecutiveSigkillCounts.delete(binary);
          }
          const transient = isTransientScanFailure(error);
          attempt.settle(
            emptySigkill
              ? 'sigkill-empty'
              : transient
                ? 'transient'
                : 'unclassified',
            String(code ?? error.signal ?? (transient ? 'killed' : 'error')),
          );
          resolve(undefined);
          return;
        }
        consecutiveSigkillCounts.delete(binary);
        attempt.settle('healthy');
        // A background probe never answers a caller, even when the exec
        // callback runs synchronously and wins the race to settle.
        resolve(attempt.background ? undefined : stdout);
      }) as unknown as HelperChildLike | undefined;

      if (attempt.background) {
        if (!callbackDone) {
          // Detach child and stdio handles and enforce the scan budget with an
          // unref'd timer rather than execFile's built-in timeout (which keeps
          // a referenced timer alive for 30s and only sends SIGTERM).
          unrefSessionScannerChild(child);
          probeTimer = setTimeout(() => {
            probeTimer = undefined;
            if (callbackDone) return;
            probeTimedOut = true;
            if (failedBinaryReasons.has(binary)) {
              attempt.release();
            } else {
              // Internal timeout is not an external empty-stdout SIGKILL; reset
              // the streak before SIGKILL escalation can produce empty stdout.
              consecutiveSigkillCounts.delete(binary);
              attempt.settle('transient', 'probe-timeout');
            }
            terminateSessionScannerChild(child);
          }, SCAN_TIMEOUT_MS);
          probeTimer.unref?.();
        }
        // The triggering caller already gets its fallback; the probe settles the
        // cooldown on its own when the scan finishes.
        resolve(undefined);
      }
    } catch (err) {
      clearProbeTimer();
      attempt.release();
      reject(err);
    }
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

  const rawSidecarMask = obj['sidecarMask'];
  const sidecarMask =
    typeof rawSidecarMask === 'number' &&
    Number.isInteger(rawSidecarMask) &&
    rawSidecarMask >= 0 &&
    rawSidecarMask <= 0x7fffffff
      ? rawSidecarMask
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
    ...(Array.isArray(obj['promptInputAnnotations'])
      ? { promptInputAnnotations: obj['promptInputAnnotations'] as unknown[] }
      : {}),
    ...(typeof obj['recencyAt'] === 'string'
      ? { recencyAt: obj['recencyAt'] }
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
    ...(sidecarMask !== undefined ? { sidecarMask } : {}),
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

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const DIR_FINGERPRINT_ENTRY_PARSE_BATCH = 2000;
const MAX_UNSUPPORTED_DIR_ENTRIES = 256;

// `unsupported` (e.g. a non-UTF-8 catalog-relevant name) is deterministic for a
// directory state, so re-spawning would re-enumerate and discard the result on
// every capture and full verify. Keyed by identity *and* directory clocks so any
// create/rename/delete retries immediately.
const unsupportedDirs = new Map<string, true>();

function unsupportedDirKey(dir: string): string | undefined {
  try {
    const st = statSync(dir);
    return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return undefined;
  }
}

function rememberUnsupportedDir(key: string): void {
  unsupportedDirs.delete(key);
  if (unsupportedDirs.size >= MAX_UNSUPPORTED_DIR_ENTRIES) {
    const oldest = unsupportedDirs.keys().next().value;
    if (oldest !== undefined) unsupportedDirs.delete(oldest);
  }
  unsupportedDirs.set(key, true);
}

// Rejections fall back to JS, which in the field is indistinguishable from
// a missing helper or a below-threshold skip unless the gate is named.
function rejectDirFingerprint(dir: string, gate: string): undefined {
  debugLogger.debug(`dir-fingerprint rejected: gate=${gate} dir=${dir}`);
  return undefined;
}

export async function fingerprintCatalogDirWithRust(
  dir: string,
  options: RustDirFingerprintOptions = {},
): Promise<RustDirFingerprintResult | undefined> {
  options.signal?.throwIfAborted();
  const binary = resolveSessionScanner(options.binaryPath);
  if (!binary) return rejectDirFingerprint(dir, 'no-helper');

  const args = ['dir-fingerprint', dir];
  if (options.maxFiles !== undefined) {
    args.push('--max-files', String(options.maxFiles));
  }
  if (options.threads !== undefined) {
    args.push('--threads', String(options.threads));
  }

  const identity = unsupportedDirKey(dir);
  if (identity !== undefined && unsupportedDirs.has(identity)) {
    return rejectDirFingerprint(dir, 'cached-unsupported');
  }

  const stdout = await runSessionScanner(binary, args, options.signal);
  if (stdout === undefined) return rejectDirFingerprint(dir, 'exec-failed');

  const headerEnd = stdout.indexOf('\n');
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerEnd === -1 ? stdout : stdout.slice(0, headerEnd));
  } catch {
    return rejectDirFingerprint(dir, 'header-json');
  }
  if (!parsed || typeof parsed !== 'object')
    return rejectDirFingerprint(dir, 'header-shape');
  const payload = parsed as Record<string, unknown>;
  if (payload['version'] !== 1) return rejectDirFingerprint(dir, 'version');

  const kind = payload['kind'];
  if (kind === 'missing') {
    return { kind: 'missing' };
  }
  if (kind === 'oversized' || kind === 'stat_failed') {
    const dirDev = payload['dirDev'];
    const dirIno = payload['dirIno'];
    if (!isFiniteNumber(dirDev) || !isFiniteNumber(dirIno))
      return rejectDirFingerprint(dir, 'state-identity');
    return { kind, dirDev, dirIno };
  }
  if (kind !== 'fingerprinted') {
    // `unsupported` is deterministic for this directory until it changes, so
    // remember it instead of re-spawning and re-enumerating on every call.
    if (kind === 'unsupported' && identity !== undefined) {
      rememberUnsupportedDir(identity);
    }
    return rejectDirFingerprint(dir, `kind:${String(kind)}`);
  }

  const dirDev = payload['dirDev'];
  const dirIno = payload['dirIno'];
  const dirMtimeMs = payload['dirMtimeMs'];
  const dirCtimeMs = payload['dirCtimeMs'];
  const entryCount = payload['entryCount'];
  if (
    !isFiniteNumber(dirDev) ||
    !isFiniteNumber(dirIno) ||
    !isFiniteNumber(dirMtimeMs) ||
    !isFiniteNumber(dirCtimeMs) ||
    !isFiniteNumber(entryCount) ||
    !Number.isInteger(entryCount) ||
    entryCount < 0 ||
    headerEnd === -1
  ) {
    return rejectDirFingerprint(dir, 'header-fields');
  }

  const entries: RustDirFingerprintEntry[] = [];
  let cursor = headerEnd + 1;
  while (entries.length < entryCount) {
    const batchEnd = Math.min(
      entries.length + DIR_FINGERPRINT_ENTRY_PARSE_BATCH,
      entryCount,
    );
    while (entries.length < batchEnd) {
      const lineEnd = stdout.indexOf('\n', cursor);
      const line =
        lineEnd === -1 ? stdout.slice(cursor) : stdout.slice(cursor, lineEnd);
      cursor = lineEnd === -1 ? stdout.length : lineEnd + 1;
      let rawEntry: unknown;
      try {
        rawEntry = JSON.parse(line);
      } catch {
        return rejectDirFingerprint(dir, 'tuple-json');
      }
      if (!Array.isArray(rawEntry) || rawEntry.length !== 5)
        return rejectDirFingerprint(dir, 'tuple-arity');
      const [name, ino, size, mtimeMs, ctimeMs] = rawEntry as unknown[];
      if (
        typeof name !== 'string' ||
        !isFiniteNumber(ino) ||
        !isFiniteNumber(size) ||
        !isFiniteNumber(mtimeMs) ||
        !isFiniteNumber(ctimeMs)
      ) {
        return rejectDirFingerprint(dir, 'tuple-types');
      }
      entries.push({ name, ino, size, mtimeMs, ctimeMs });
    }
    if (entries.length < entryCount) {
      options.signal?.throwIfAborted();
      // Yield a macrotask so unrelated HTTP/SSE work and timers can run between
      // batches; a microtask-only loop would starve the libuv timers phase.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  if (stdout.slice(cursor).trim() !== '')
    return rejectDirFingerprint(dir, 'trailing-output');
  return {
    kind: 'fingerprinted',
    dirDev,
    dirIno,
    dirMtimeMs,
    dirCtimeMs,
    entries,
  };
}

export class RustTranscriptLineTooLargeError extends Error {
  constructor(readonly measuredBytes: number) {
    super(`Transcript line exceeds limit (${measuredBytes} bytes)`);
    this.name = 'RustTranscriptLineTooLargeError';
  }
}

export interface RustPrunedTranscriptHashMeta {
  sha256?: string;
  linearMidstate?: string;
  linearOmitted?: boolean;
  chunkSize: number;
  deltaFullChunkHashes: string;
  tailMidstate: string;
  chunkRoot?: string;
  snapshotStable: boolean;
}

export interface RustPrunedTranscriptMeta {
  bytesRead: number;
  endsWithNewline: boolean;
  hash?: RustPrunedTranscriptHashMeta;
  collapsedFallback?: boolean;
}

export interface RustPruneTranscriptOptions {
  startOffset: number;
  endOffset: number;
  maxLineBytes: number;
  threads?: number;
  idleTimeoutMs?: number;
  maxTimeoutMs?: number;
  emitHash?: boolean;
  chunkOnly?: boolean;
  compactTurnProjection?: boolean;
  collapseTurnProjection?: boolean;
  expectedSessionId?: string;
  initialStateJson?: string;
  checkProjectionBytes?: (bytes: number) => void;
  onCollapsedProjection?: (
    frame: Record<string, unknown>,
  ) => void | Promise<void>;
  chunkSize?: number;
  initialLinearMidstate?: string;
  initialTailMidstate?: string;
  signal?: AbortSignal;
}

export interface RustVerifyPrefixOptions {
  prefixSize: number;
  chunkSize?: number;
  expectedChunkRoot?: string;
  expectedSha256?: string;
  requireTrailingNewline?: boolean;
  threads?: number;
  signal?: AbortSignal;
}

export interface RustVerifyPrefixResult {
  matched: boolean;
  linearMidstate?: string;
  chunkSize?: number;
  fullChunkHashes?: string;
  tailMidstate?: string;
  chunkRoot?: string;
}

const HEX_64_RE = /^[0-9a-f]{64}$/;
const HEX_64_LIST_RE = /^(?:[0-9a-f]{64})*$/;
const MIDSTATE_SPEC_RE = /^[0-9a-f]{64}:[0-9]+:[0-9a-f]*$/;

function parsePruneHashTrailer(
  jsonText: string,
  chunkOnly: boolean,
): RustPrunedTranscriptHashMeta | undefined {
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    const sha256 = parsed['sha256'];
    const linearMidstate = parsed['linearMidstate'];
    const chunkSize = parsed['chunkSize'];
    const deltaFullChunkHashes = parsed['deltaFullChunkHashes'];
    const tailMidstate = parsed['tailMidstate'];
    const chunkRoot = parsed['chunkRoot'];
    const snapshotStable = parsed['snapshotStable'];
    const linearOmitted = parsed['linearOmitted'];
    if (
      parsed['version'] !== 1 ||
      typeof chunkSize !== 'number' ||
      !Number.isSafeInteger(chunkSize) ||
      chunkSize < 64 ||
      chunkSize % 64 !== 0 ||
      typeof deltaFullChunkHashes !== 'string' ||
      !HEX_64_LIST_RE.test(deltaFullChunkHashes) ||
      typeof tailMidstate !== 'string' ||
      !MIDSTATE_SPEC_RE.test(tailMidstate) ||
      typeof snapshotStable !== 'boolean' ||
      (chunkRoot !== undefined &&
        (typeof chunkRoot !== 'string' || !HEX_64_RE.test(chunkRoot)))
    ) {
      return undefined;
    }
    if (chunkOnly) {
      if (
        linearOmitted !== true ||
        sha256 !== undefined ||
        linearMidstate !== undefined
      ) {
        return undefined;
      }
      return {
        linearOmitted: true,
        chunkSize,
        deltaFullChunkHashes,
        tailMidstate,
        snapshotStable,
        ...(chunkRoot !== undefined ? { chunkRoot } : {}),
      };
    }
    if (
      linearOmitted !== undefined ||
      typeof sha256 !== 'string' ||
      !HEX_64_RE.test(sha256) ||
      typeof linearMidstate !== 'string' ||
      !MIDSTATE_SPEC_RE.test(linearMidstate)
    ) {
      return undefined;
    }
    return {
      sha256,
      linearMidstate,
      chunkSize,
      deltaFullChunkHashes,
      tailMidstate,
      snapshotStable,
      ...(chunkRoot !== undefined ? { chunkRoot } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function verifyTranscriptPrefixWithRust(
  filePath: string,
  options: RustVerifyPrefixOptions,
): Promise<RustVerifyPrefixResult | undefined> {
  options.signal?.throwIfAborted();
  if (isRustTranscriptIndexDisabled()) {
    return undefined;
  }
  const hasRoot = options.expectedChunkRoot !== undefined;
  const hasSha = options.expectedSha256 !== undefined;
  if (
    !Number.isSafeInteger(options.prefixSize) ||
    options.prefixSize <= 0 ||
    hasRoot === hasSha ||
    (hasRoot && !HEX_64_RE.test(options.expectedChunkRoot!)) ||
    (hasSha && !HEX_64_RE.test(options.expectedSha256!)) ||
    (options.chunkSize !== undefined &&
      (!Number.isSafeInteger(options.chunkSize) ||
        options.chunkSize < 64 ||
        options.chunkSize % 64 !== 0))
  ) {
    return undefined;
  }
  const binary = resolveSessionScanner();
  if (!binary) return undefined;

  const args = [
    'verify-prefix',
    filePath,
    '--prefix-size',
    String(options.prefixSize),
  ];
  if (options.chunkSize !== undefined) {
    args.push('--chunk-size', String(options.chunkSize));
  }
  if (options.expectedChunkRoot !== undefined) {
    args.push('--expected-chunk-root', options.expectedChunkRoot);
  }
  if (options.expectedSha256 !== undefined) {
    args.push('--expected-sha256', options.expectedSha256);
  }
  if (options.requireTrailingNewline) {
    args.push('--require-trailing-newline');
  }
  if (options.threads !== undefined) {
    args.push('--threads', String(options.threads));
  }

  const rangeMiB = Math.ceil(options.prefixSize / (1024 * 1024));
  const timeoutMs = Math.min(
    PRUNE_MAX_TIMEOUT_MS,
    Math.max(SCAN_TIMEOUT_MS, rangeMiB * PRUNE_MS_PER_MIB),
  );

  let stdout: string | undefined;
  let usedWorkerTerminalResult = false;
  if (execFileImpl === execFile && isSessionScannerWorkerEnabled()) {
    const workerResult = await runSessionScannerWorker({
      binaryPath: binary,
      op: 'verify-prefix',
      args: args.slice(1),
      timeoutMs,
      maxOutputBytes: MAX_SCAN_STDOUT_BYTES,
      signal: options.signal,
    });
    if (workerResult.kind === 'ok') {
      consecutiveSigkillCounts.delete(binary);
      stdout = workerResult.stdout;
      usedWorkerTerminalResult = true;
    } else if (workerResult.kind === 'aborted') {
      throw options.signal?.reason;
    } else if (workerResult.kind === 'error') {
      consecutiveSigkillCounts.delete(binary);
      usedWorkerTerminalResult = true;
    } else if (workerResult.reason === 'timeout') {
      usedWorkerTerminalResult = true;
    }
  }

  if (!usedWorkerTerminalResult) {
    options.signal?.throwIfAborted();
    stdout = await new Promise<string | undefined>((resolve, reject) => {
      execFileImpl(
        binary,
        args,
        {
          encoding: 'utf8',
          maxBuffer: MAX_SCAN_STDOUT_BYTES,
          timeout: timeoutMs,
          signal: options.signal,
        },
        (error, out) => {
          if (options.signal?.aborted) {
            if (!error) {
              consecutiveSigkillCounts.delete(binary);
            }
            reject(options.signal.reason);
            return;
          }
          if (error) {
            const code = (error as NodeJS.ErrnoException).code as
              | string
              | number
              | undefined;
            if (isPermanentSpawnErrorCode(code)) {
              retireSessionScannerBinary(
                binary,
                `permanent spawn error (${String(code)})`,
              );
            } else if (isEmptyOutputSigkillFailure(error, out)) {
              recordEmptyOutputSigkill(binary, 'verify-prefix');
            } else {
              consecutiveSigkillCounts.delete(binary);
            }
            resolve(undefined);
            return;
          }
          consecutiveSigkillCounts.delete(binary);
          resolve(out);
        },
      );
    });
  }
  if (stdout === undefined) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const obj = parsed as Record<string, unknown>;
  if (obj['version'] !== 1 || typeof obj['matched'] !== 'boolean') {
    return undefined;
  }
  if (!obj['matched']) {
    return { matched: false };
  }

  const linearMidstate = obj['linearMidstate'];
  const chunkSize = obj['chunkSize'];
  const fullChunkHashes = obj['fullChunkHashes'];
  const tailMidstate = obj['tailMidstate'];
  const chunkRoot = obj['chunkRoot'];
  const hasUpgradeFields =
    linearMidstate !== undefined ||
    chunkSize !== undefined ||
    fullChunkHashes !== undefined ||
    tailMidstate !== undefined ||
    chunkRoot !== undefined;
  if (!hasUpgradeFields) {
    return { matched: true };
  }
  if (
    typeof linearMidstate !== 'string' ||
    !MIDSTATE_SPEC_RE.test(linearMidstate) ||
    typeof chunkSize !== 'number' ||
    !Number.isSafeInteger(chunkSize) ||
    chunkSize < 64 ||
    chunkSize % 64 !== 0 ||
    typeof fullChunkHashes !== 'string' ||
    !HEX_64_LIST_RE.test(fullChunkHashes) ||
    typeof tailMidstate !== 'string' ||
    !MIDSTATE_SPEC_RE.test(tailMidstate) ||
    typeof chunkRoot !== 'string' ||
    !HEX_64_RE.test(chunkRoot)
  ) {
    return undefined;
  }
  return {
    matched: true,
    linearMidstate,
    chunkSize,
    fullChunkHashes,
    tailMidstate,
    chunkRoot,
  };
}

function isPermanentSpawnErrorCode(code: string | number | undefined): boolean {
  return (
    code === 'ENOENT' ||
    code === 'EACCES' ||
    code === 'ENOEXEC' ||
    code === 'EPERM' ||
    code === 126 ||
    code === 127
  );
}

function parseLineTooLargeStderr(stderr: string): number | undefined {
  for (const rawLine of stderr.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (
        parsed['code'] === 'line_too_large' &&
        typeof parsed['measuredBytes'] === 'number' &&
        Number.isSafeInteger(parsed['measuredBytes']) &&
        parsed['measuredBytes'] >= 0
      ) {
        return parsed['measuredBytes'];
      }
    } catch {
      // Ignore non-JSON stderr lines.
    }
  }
  return undefined;
}

function parsePruneHeader(
  line: string,
  compactTurnProjection: boolean,
  collapseTurnProjection: boolean,
): RustPrunedTranscriptMeta | undefined {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const projection = parsed['projection'];
    const expectedProjection = collapseTurnProjection
      ? 'compact-turn-v2'
      : compactTurnProjection
        ? 'compact-turn-v1'
        : undefined;
    if (
      parsed['version'] !== 1 ||
      typeof parsed['bytesRead'] !== 'number' ||
      !Number.isSafeInteger(parsed['bytesRead']) ||
      parsed['bytesRead'] < 0 ||
      typeof parsed['endsWithNewline'] !== 'boolean' ||
      projection !== expectedProjection
    ) {
      return undefined;
    }
    return {
      bytesRead: parsed['bytesRead'],
      endsWithNewline: parsed['endsWithNewline'],
    };
  } catch {
    return undefined;
  }
}

export async function forEachPrunedTranscriptLine(
  filePath: string,
  options: RustPruneTranscriptOptions,
  onLine: (
    text: string,
    offset: number,
    length: number,
  ) => void | Promise<void>,
): Promise<RustPrunedTranscriptMeta | undefined> {
  options.signal?.throwIfAborted();
  if (isRustTranscriptIndexDisabled()) {
    return undefined;
  }
  if (
    options.chunkOnly &&
    (!options.emitHash || options.initialLinearMidstate !== undefined)
  ) {
    return undefined;
  }
  if (
    options.collapseTurnProjection &&
    (!options.compactTurnProjection || !options.expectedSessionId)
  ) {
    return undefined;
  }
  const binary = resolveSessionScanner();
  if (!binary) return undefined;

  const args = [
    'prune-transcript',
    filePath,
    '--start-offset',
    String(options.startOffset),
    '--end-offset',
    String(options.endOffset),
    '--max-line-bytes',
    String(options.maxLineBytes),
  ];
  if (options.threads !== undefined) {
    args.push('--threads', String(options.threads));
  }
  if (options.compactTurnProjection) {
    args.push('--compact-turn-projection');
  }
  const hasStdinState =
    options.collapseTurnProjection === true &&
    options.initialStateJson !== undefined;
  if (options.collapseTurnProjection) {
    args.push(
      '--collapse-turn-projection',
      '--expected-session-id',
      options.expectedSessionId!,
    );
    if (hasStdinState) {
      args.push('--initial-state-stdin');
    }
  }
  if (options.emitHash) {
    args.push('--emit-hash');
    if (options.chunkOnly) {
      args.push('--chunk-only');
    }
    if (options.chunkSize !== undefined) {
      args.push('--chunk-size', String(options.chunkSize));
    }
    if (options.initialLinearMidstate !== undefined) {
      args.push('--initial-linear-midstate', options.initialLinearMidstate);
    }
    if (options.initialTailMidstate !== undefined) {
      args.push('--initial-tail-midstate', options.initialTailMidstate);
    }
  }

  const idleTimeoutMs = options.idleTimeoutMs ?? PRUNE_IDLE_TIMEOUT_MS;
  const workerChild =
    spawnImpl === spawn && isSessionScannerWorkerEnabled()
      ? await tryOpenWorkerBackedChild({
          binaryPath: binary,
          op: 'prune-transcript',
          args: args.slice(1),
          ...(hasStdinState ? { stdin: `${options.initialStateJson}\n` } : {}),
          timeoutMs: idleTimeoutMs,
          signal: options.signal,
        })
      : undefined;

  let child: ReturnType<SessionScannerSpawn> | NonNullable<typeof workerChild>;
  if (workerChild) {
    child = workerChild;
  } else {
    try {
      child = spawnImpl(binary, args, {
        stdio: [hasStdinState ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code as
        | string
        | number
        | undefined;
      if (isPermanentSpawnErrorCode(code)) {
        retireSessionScannerBinary(
          binary,
          `permanent spawn error (${String(code)})`,
        );
      } else {
        consecutiveSigkillCounts.delete(binary);
      }
      return undefined;
    }

    if (hasStdinState && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when the helper exits early on fail-closed or error.
      });
      child.stdin.end(`${options.initialStateJson}\n`);
    }
  }

  const stdout = child.stdout;
  const stderr = child.stderr;
  if (!stdout || !stderr) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Best-effort cleanup.
    }
    return undefined;
  }

  let stderrBuf = '';
  stderr.on('data', (chunk: Buffer | string) => {
    if (stderrBuf.length >= MAX_PRUNE_STDERR_BYTES) return;
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
    stderrBuf += text.slice(0, MAX_PRUNE_STDERR_BYTES - stderrBuf.length);
  });

  let spawnError: Error | undefined;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let childClosed = false;
  let timedOut = false;
  let abandoned = false;

  const sendSignal = (sig: NodeJS.Signals) => {
    try {
      child.kill(sig);
    } catch {
      // Ignore already-exited child.
    }
  };

  let onAbandonWaitClose: (() => void) | undefined;

  // Abandonment must immediately destroy stdio so `for await (chunk of stdout)`
  // never parks forever when a wedged child ignores SIGTERM or sits in D-state.
  const abandonChild = () => {
    if (abandoned) return;
    abandoned = true;
    sendSignal('SIGTERM');
    stdout.destroy();
    stderr.destroy();
    onAbandonWaitClose?.();
  };

  const closePromise = new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      childClosed = true;
      resolve();
    };
    child.once('error', (error: Error) => {
      spawnError = error;
      finish();
    });
    child.once('close', (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      finish();
    });
  });

  const rangeMiB = Math.ceil(
    Math.max(0, options.endOffset - options.startOffset) / (1024 * 1024),
  );
  const maxTimeoutMs =
    options.maxTimeoutMs ??
    Math.min(
      PRUNE_MAX_TIMEOUT_MS,
      Math.max(idleTimeoutMs, rangeMiB * PRUNE_MS_PER_MIB),
    );

  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdleTimer = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      abandonChild();
    }, idleTimeoutMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };
  armIdleTimer();

  const maxTimer = setTimeout(() => {
    timedOut = true;
    abandonChild();
  }, maxTimeoutMs);
  if (typeof maxTimer.unref === 'function') maxTimer.unref();

  const onAbort = () => {
    abandonChild();
  };
  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) onAbort();
  }

  let meta: RustPrunedTranscriptMeta | undefined;
  let hashMeta: RustPrunedTranscriptHashMeta | undefined;
  let sawCollapsedProjection = false;
  let collapsedFallback = false;
  let protocolError = false;
  let sawStdout = false;
  let callbackError: unknown;
  const decoder = new StringDecoder('utf8');
  const pendingParts: string[] = [];

  const handleRecordLine = async (rawLine: string): Promise<void> => {
    if (meta === undefined) {
      meta = parsePruneHeader(
        rawLine,
        options.compactTurnProjection === true,
        options.collapseTurnProjection === true,
      );
      if (!meta) {
        protocolError = true;
        abandonChild();
      }
      return;
    }
    if (rawLine.length === 0) return;
    if (hashMeta !== undefined) {
      // The #hash trailer must be the final non-empty frame.
      debugLogger.debug(
        `prune-transcript protocol error: trailing data after #hash file=${filePath}`,
      );
      protocolError = true;
      abandonChild();
      return;
    }
    if (rawLine.startsWith('#proj\t')) {
      if (options.collapseTurnProjection !== true || sawCollapsedProjection) {
        debugLogger.debug(
          `prune-transcript protocol error: unexpected or duplicate #proj frame file=${filePath}`,
        );
        protocolError = true;
        abandonChild();
        return;
      }
      sawCollapsedProjection = true;
      options.checkProjectionBytes?.(
        Buffer.byteLength(rawLine) - '#proj\t'.length,
      );
      let frame: Record<string, unknown> | null;
      try {
        frame = JSON.parse(rawLine.slice('#proj\t'.length)) as Record<
          string,
          unknown
        > | null;
      } catch {
        debugLogger.debug(
          `prune-transcript protocol error: malformed #proj frame file=${filePath}`,
        );
        protocolError = true;
        abandonChild();
        return;
      }
      if (
        frame?.['version'] !== 1 ||
        (frame['status'] !== 'ok' && frame['status'] !== 'fallback')
      ) {
        // Name the observed envelope only; the frame carries transcript content.
        debugLogger.debug(
          `prune-transcript protocol error: #proj envelope version=${String(frame?.['version'])} status=${String(frame?.['status'])} file=${filePath}`,
        );
        protocolError = true;
        abandonChild();
        return;
      }
      collapsedFallback = frame['status'] === 'fallback';
      await options.onCollapsedProjection?.(frame);
      return;
    }
    if (rawLine.startsWith('#hash\t')) {
      if (!options.emitHash || collapsedFallback) {
        debugLogger.debug(
          `prune-transcript protocol error: unexpected #hash trailer file=${filePath}`,
        );
        protocolError = true;
        abandonChild();
        return;
      }
      hashMeta = parsePruneHashTrailer(
        rawLine.slice('#hash\t'.length),
        options.chunkOnly === true,
      );
      if (!hashMeta) {
        debugLogger.debug(
          `prune-transcript protocol error: malformed or incompatible #hash trailer file=${filePath}`,
        );
        protocolError = true;
        abandonChild();
      }
      return;
    }
    if (options.collapseTurnProjection) {
      debugLogger.debug(
        `prune-transcript protocol error: unexpected record line in collapsed mode file=${filePath}`,
      );
      protocolError = true;
      abandonChild();
      return;
    }
    const t1 = rawLine.indexOf('\t');
    const t2 = t1 >= 0 ? rawLine.indexOf('\t', t1 + 1) : -1;
    if (t1 <= 0 || t2 <= t1 + 1) {
      protocolError = true;
      abandonChild();
      return;
    }
    const offset = Number(rawLine.slice(0, t1));
    const length = Number(rawLine.slice(t1 + 1, t2));
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0
    ) {
      protocolError = true;
      abandonChild();
      return;
    }
    const text = rawLine.slice(t2 + 1);
    await onLine(text, offset, length);
  };

  try {
    for await (const chunk of stdout) {
      if (chunk.length > 0) sawStdout = true;
      armIdleTimer();
      options.signal?.throwIfAborted();
      const decoded = decoder.write(
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
      );
      let start = 0;
      while (true) {
        const nl = decoded.indexOf('\n', start);
        if (nl === -1) break;
        const piece = decoded.slice(start, nl);
        let line: string;
        if (pendingParts.length === 0) {
          line = piece;
        } else {
          if (piece.length > 0) pendingParts.push(piece);
          line = pendingParts.join('');
          pendingParts.length = 0;
        }
        await handleRecordLine(line);
        if (protocolError || abandoned) break;
        start = nl + 1;
      }
      if (protocolError || abandoned) break;
      if (start < decoded.length) {
        pendingParts.push(decoded.slice(start));
      }
    }
    if (!protocolError && !abandoned) {
      const endChunk = decoder.end();
      if (endChunk.length > 0) pendingParts.push(endChunk);
      if (pendingParts.length > 0) {
        const tail =
          pendingParts.length === 1 ? pendingParts[0]! : pendingParts.join('');
        pendingParts.length = 0;
        await handleRecordLine(tail);
      }
    }
  } catch (error) {
    if (!abandoned) {
      callbackError = error;
    }
    abandonChild();
  } finally {
    if (
      !abandoned &&
      callbackError === undefined &&
      !protocolError &&
      !timedOut &&
      !options.signal?.aborted &&
      !childClosed
    ) {
      // Keep idleTimer, maxTimer, and AbortSignal active while awaiting child
      // close after stdout EOF so a lingering child cannot pin a build slot.
      armIdleTimer();
      await Promise.race([
        closePromise,
        new Promise<void>((resolve) => {
          onAbandonWaitClose = resolve;
          if (abandoned) resolve();
        }),
      ]);
      onAbandonWaitClose = undefined;
    }

    if (idleTimer !== undefined) clearTimeout(idleTimer);
    clearTimeout(maxTimer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort);
    }
    if (
      abandoned ||
      callbackError !== undefined ||
      protocolError ||
      timedOut ||
      options.signal?.aborted
    ) {
      abandonChild();
      if (!childClosed) {
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          closePromise,
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(() => {
              if (!childClosed) sendSignal('SIGKILL');
              resolve();
            }, PRUNE_CLOSE_GRACE_MS);
            if (typeof graceTimer.unref === 'function') graceTimer.unref();
          }),
        ]);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        if (!childClosed && typeof child.unref === 'function') {
          child.unref();
        }
      }
    } else {
      stdout.destroy();
      stderr.destroy();
    }
  }

  if (options.signal?.aborted) {
    if (exitCode === 0 && exitSignal === null) {
      consecutiveSigkillCounts.delete(binary);
    }
    throw options.signal.reason;
  }
  if (callbackError !== undefined) {
    consecutiveSigkillCounts.delete(binary);
    throw callbackError;
  }
  if (exitCode === EXIT_CODE_LINE_TOO_LARGE) {
    consecutiveSigkillCounts.delete(binary);
    const measured = parseLineTooLargeStderr(stderrBuf);
    if (measured !== undefined) {
      throw new RustTranscriptLineTooLargeError(measured);
    }
    return undefined;
  }
  if (timedOut || protocolError) {
    consecutiveSigkillCounts.delete(binary);
    return undefined;
  }
  if (spawnError) {
    const code = (spawnError as NodeJS.ErrnoException).code as
      | string
      | number
      | undefined;
    if (isPermanentSpawnErrorCode(code)) {
      retireSessionScannerBinary(
        binary,
        `permanent spawn error (${String(code)})`,
      );
    } else {
      consecutiveSigkillCounts.delete(binary);
    }
    return undefined;
  }
  if (exitCode !== 0 || exitSignal !== null || meta === undefined) {
    if (isPermanentSpawnErrorCode(exitCode ?? undefined)) {
      retireSessionScannerBinary(
        binary,
        `permanent exit code (${String(exitCode)})`,
      );
    } else if (exitSignal === 'SIGKILL' && !sawStdout) {
      recordEmptyOutputSigkill(binary, 'prune-transcript');
    } else {
      consecutiveSigkillCounts.delete(binary);
    }
    return undefined;
  }
  consecutiveSigkillCounts.delete(binary);
  if (options.collapseTurnProjection && !sawCollapsedProjection) {
    debugLogger.debug(
      `prune-transcript protocol error: missing #proj frame file=${filePath}`,
    );
    return undefined;
  }
  if (options.emitHash && !collapsedFallback && hashMeta === undefined) {
    debugLogger.debug(
      `prune-transcript protocol error: missing #hash trailer file=${filePath}`,
    );
    return undefined;
  }
  return {
    ...meta,
    ...(hashMeta ? { hash: hashMeta } : {}),
    ...(collapsedFallback ? { collapsedFallback: true } : {}),
  };
}

type CatalogHeadWindowResult =
  | {
      status: 'ok';
      records: ChatRecord[];
      fits: boolean;
      headLength: number;
      headComplete: boolean;
      headTitleWindow: string;
    }
  | { status: 'empty' }
  | { status: 'fallback' };

function findLastLineBreakByte(buffer: Buffer, length: number): number {
  for (let i = length - 1; i >= 0; i--) {
    const b = buffer[i];
    if (b === 0x0a || b === 0x0d) {
      return i + 1;
    }
  }
  return 0;
}

/**
 * Reads and parses the initial 64 KiB head window (or up to
 * {@link CATALOG_HEAD_WINDOW_BUF_SIZE} = 128 KiB in one combined read when the
 * file fits) of a catalog transcript and, when line 0 already parsed cleanly
 * but early large snapshots (such as `attribution_snapshot` or
 * `memory_catalog_snapshot`) pushed the first `maxLines` past 64 KiB before
 * early-complete metadata was resolved, continues reading forward on the
 * already-open handle up to {@link MAX_CATALOG_HEAD_BYTES} (1 MiB) until
 * `maxLines` or EOF is reached, emitting `fallback` if that cap is hit before
 * `maxLines` or EOF.
 *
 * Caller must supply a `buffer` of at least
 * {@link CATALOG_HEAD_WINDOW_BUF_SIZE} bytes; throws {@link RangeError}
 * otherwise.
 *
 * Mirrors `scan_one_catalog_entry` in `vendor/session-scan/src/catalog.rs` so
 * the JS and Rust tracks stay identical on both metadata and fallback counts.
 */
export async function readCatalogHeadWindow(
  handle: FileHandle,
  filePath: string,
  buffer: Buffer,
  initialSize: number,
  maxLines: number,
  hasSufficientHead: (records: ChatRecord[]) => boolean,
  signal?: AbortSignal,
): Promise<CatalogHeadWindowResult> {
  if (buffer.length < CATALOG_HEAD_WINDOW_BUF_SIZE) {
    throw new RangeError(
      `readCatalogHeadWindow requires a buffer of at least ${CATALOG_HEAD_WINDOW_BUF_SIZE} bytes (got ${buffer.length})`,
    );
  }
  const fits = initialSize <= CATALOG_HEAD_WINDOW_BUF_SIZE;
  const headLength = fits ? initialSize : LITE_READ_BUF_SIZE;
  const headRead = await handle.read(buffer, 0, headLength, 0);
  signal?.throwIfAborted();
  if (headRead.bytesRead !== headLength) return { status: 'fallback' };

  const headWindowLen = Math.min(headLength, LITE_READ_BUF_SIZE);
  const headComplete = initialSize <= LITE_READ_BUF_SIZE;
  const headRecordsEnd = headComplete
    ? headWindowLen
    : findLastLineBreakByte(buffer, headWindowLen);
  const headTitleEnd = headComplete
    ? 0
    : buffer.subarray(0, headWindowLen).lastIndexOf(0x0a) + 1;
  const headTitleWindow =
    !headComplete && headTitleEnd > 0
      ? buffer.toString('utf8', 0, headTitleEnd)
      : '';

  const records: ChatRecord[] = [];
  const appendLines = (text: string): boolean => {
    for (const line of text.split(/\r\n|[\r\n]/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = parseLineTolerantWithIntegrity<ChatRecord>(
        trimmed,
        filePath,
      );
      if (!parsed.complete || parsed.records.length !== 1) return false;
      const record = parsed.records[0];
      if (records.length === 0 && isManagedFirstRecord(record)) {
        return false;
      }
      records.push(record);
      if (records.length === maxLines) break;
    }
    return true;
  };

  if (!appendLines(buffer.toString('utf8', 0, headRecordsEnd))) {
    return { status: 'fallback' };
  }
  if (records.length === 0) {
    return headComplete ? { status: 'empty' } : { status: 'fallback' };
  }

  if (
    !headComplete &&
    records.length < maxLines &&
    !hasSufficientHead(records)
  ) {
    if (fits) {
      if (!appendLines(buffer.toString('utf8', headRecordsEnd, headLength))) {
        return { status: 'fallback' };
      }
    } else {
      const maxHeadEnd = Math.min(initialSize, MAX_CATALOG_HEAD_BYTES);
      let pendingParts: Buffer[] =
        headRecordsEnd < headLength
          ? [Buffer.from(buffer.subarray(headRecordsEnd, headLength))]
          : [];
      let nextOffset = headLength;

      while (records.length < maxLines && nextOffset < maxHeadEnd) {
        const step = Math.min(LITE_READ_BUF_SIZE, maxHeadEnd - nextOffset);
        const chunkRead = await handle.read(buffer, 0, step, nextOffset);
        signal?.throwIfAborted();
        if (chunkRead.bytesRead !== step) return { status: 'fallback' };
        nextOffset += step;

        const reachedEof = nextOffset === initialSize;
        const chunkCompleteEnd = reachedEof
          ? step
          : findLastLineBreakByte(buffer, step);

        if (chunkCompleteEnd > 0) {
          const chunkSlice = buffer.subarray(0, chunkCompleteEnd);
          const text =
            pendingParts.length === 0
              ? chunkSlice.toString('utf8')
              : Buffer.concat([...pendingParts, chunkSlice]).toString('utf8');
          if (!appendLines(text)) return { status: 'fallback' };
          pendingParts =
            chunkCompleteEnd < step
              ? [Buffer.from(buffer.subarray(chunkCompleteEnd, step))]
              : [];
          if (records.length >= maxLines || reachedEof) {
            break;
          }
        } else {
          pendingParts.push(Buffer.from(buffer.subarray(0, step)));
        }
      }

      if (nextOffset !== initialSize && records.length < maxLines) {
        return { status: 'fallback' };
      }
    }
  }

  return {
    status: 'ok',
    records,
    fits,
    headLength,
    headComplete,
    headTitleWindow,
  };
}
