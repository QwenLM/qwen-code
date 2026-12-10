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
import { resolveBundleDir } from '../utils/bundlePaths.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { parseLineTolerantWithIntegrity } from '../utils/jsonl-utils.js';
import {
  nativePlatformPackageName,
  resolveNativePlatformBinary,
} from '../utils/native-platform-package.js';
import {
  LITE_READ_BUF_SIZE,
  isManagedFirstRecord,
} from '../utils/sessionStorageUtils.js';
import type { SessionTitleSidecarSource } from './session-title-sidecar.js';
import type { ChatRecord, TitleSource } from './chatRecordingService.js';

const debugLogger = createDebugLogger('SESSION_SCANNER');
const moduleFile = fileURLToPath(import.meta.url);
const moduleDirectory = resolveBundleDir(import.meta.url);

export const RUST_SESSION_SCAN_DEFAULT_MIN_FILES = 32;
export const RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES = 2 * 1024 * 1024;
export const CATALOG_HEAD_WINDOW_BUF_SIZE = LITE_READ_BUF_SIZE * 2;
export const SESSION_SCAN_INACTIVITY_TIMEOUT_MS = 30_000;
export const MAX_EMPTY_STDOUT_LINES = 1024;

export function createSessionScanInactivityWatchdog(
  label: string,
  child: ReturnType<SessionScannerSpawn>,
  onTimeout: () => void,
  logger: Pick<ReturnType<typeof createDebugLogger>, 'warn'> = debugLogger,
): { reset: () => void; clear: () => void } {
  let cleared = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    timer = setTimeout(() => {
      if (cleared) return;
      cleared = true;
      timer = undefined;
      logger.warn(
        `Rust ${label} stalled for ${SESSION_SCAN_INACTIVITY_TIMEOUT_MS}ms; falling back to JS.`,
      );
      onTimeout();
      try {
        child.kill('SIGKILL');
      } catch {
        // Child may already have exited.
      }
    }, SESSION_SCAN_INACTIVITY_TIMEOUT_MS);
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
const SCAN_TRANSIENT_FAILURE_THRESHOLD = 2;
const SCAN_CONSECUTIVE_SIGKILL_RETIRE_THRESHOLD = 2;
const SCAN_SIGKILL_STREAK_WINDOW_MS = 5 * 60_000;
const SCAN_TRANSIENT_COOLDOWN_MS = 60_000;
const SCAN_TRANSIENT_COOLDOWN_MAX_MS = 10 * 60_000;
const SCAN_HEALTH_PROBE_TIMEOUT_MS = 3_000;
// After this many consecutive probe budget-kills, restore one real request-path
// scan so a slow-to-start (but usable) helper is not parked on the JS fallback.
const SCAN_PROBE_BUDGET_KILL_LIMIT = 3;
const RECOVERY_OWNER_DESCRIPTION = 'scan-recovery';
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
// darwin-x64 and win32-x64 ship ripgrep only, so missing session-scan there is
// expected rather than a degraded installation.
const PREBUILT_SESSION_SCAN_TARGETS = new Set([
  'x64-linux',
  'arm64-linux',
  'riscv64-linux',
  'arm64-darwin',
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

interface TransientFailureState {
  consecutiveFailures: number;
  cooldownUntil: number;
  probeOwner?: symbol;
  epoch: number;
  backoffMs: number;
  budgetKills?: number;
}

const transientFailureStates = new Map<string, TransientFailureState>();

function transientStateKey(binary: string, args: readonly string[]): string {
  const subcommand = args[0] ?? '';
  const targetDir = args[1] ? path.resolve(args[1]) : '';
  return `${binary}\0${subcommand}\0${targetDir}`;
}

function setTransientFailureState(
  stateKey: string,
  state: TransientFailureState,
): void {
  if (
    !transientFailureStates.has(stateKey) &&
    transientFailureStates.size >= MAX_TRANSIENT_FAILURE_ENTRIES
  ) {
    const now = Date.now();
    // Evict below-threshold failure-count-only entries first: they carry no
    // armed cooldown and no backoff credit, so dropping them loses nothing.
    // A cooldownUntil === 0 entry at/above the threshold is a recovery-pending
    // key (a healthy probe cleared it, credit + single-flight retained), so it
    // is NOT lossless and must not be evicted here (R2-9). Expired-but-armed
    // entries are evicted next — under the lazy-probe semantics they are the
    // keys waiting for their next request to launch a probe; evicting them
    // first would return those keys to a request-path scan and discard their
    // grown backoff. Recovery-pending entries fall to the hard-cap pass only.
    for (const [key, entry] of transientFailureStates) {
      if (
        entry.probeOwner === undefined &&
        entry.cooldownUntil === 0 &&
        entry.consecutiveFailures < SCAN_TRANSIENT_FAILURE_THRESHOLD
      ) {
        transientFailureStates.delete(key);
        if (transientFailureStates.size < MAX_TRANSIENT_FAILURE_ENTRIES) break;
      }
    }
    if (transientFailureStates.size >= MAX_TRANSIENT_FAILURE_ENTRIES) {
      for (const [key, entry] of transientFailureStates) {
        if (
          entry.probeOwner === undefined &&
          entry.cooldownUntil > 0 &&
          entry.cooldownUntil <= now
        ) {
          transientFailureStates.delete(key);
          break;
        }
      }
    }
    if (transientFailureStates.size >= MAX_TRANSIENT_FAILURE_ENTRIES) {
      for (const [key, entry] of transientFailureStates) {
        if (entry.probeOwner === undefined) {
          transientFailureStates.delete(key);
          break;
        }
      }
    }
    // Hard cap: every pass above spares owned entries, so an all-owned map would
    // otherwise grow past the bound. Evict the oldest entry regardless of
    // ownership; dropping it invalidates its owner token, so the abandoned
    // probe's late completion is ignored by the stale-owner guards.
    if (transientFailureStates.size >= MAX_TRANSIENT_FAILURE_ENTRIES) {
      const oldestKey = transientFailureStates.keys().next().value;
      if (oldestKey !== undefined) transientFailureStates.delete(oldestKey);
    }
  }
  transientFailureStates.set(stateKey, state);
}

// Both arm helpers return the interval they actually armed so callers log the
// real duration instead of re-deriving the flat-base rule a second time.
function armCooldownState(
  stateKey: string,
  options: {
    armMs: number;
    creditMs?: number;
    consecutiveFailures?: number;
    budgetKills?: number;
  },
): number {
  const latest = transientFailureStates.get(stateKey);
  setTransientFailureState(stateKey, {
    consecutiveFailures:
      options.consecutiveFailures ??
      Math.max(
        latest?.consecutiveFailures ?? 0,
        SCAN_TRANSIENT_FAILURE_THRESHOLD,
      ),
    cooldownUntil: Date.now() + options.armMs,
    epoch: (latest?.epoch ?? 0) + 1,
    backoffMs:
      options.creditMs ?? latest?.backoffMs ?? SCAN_TRANSIENT_COOLDOWN_MS,
    budgetKills: options.budgetKills,
  });
  return options.armMs;
}

// Arms the flat base cooldown while retaining the key's exponential credit.
// Shared by empty-SIGKILL (both paths), probe budget-kills, and non-transient
// recovery failures so none of them ride or truncate the exponential ladder
// (R2-1, R3-1, R5-1).
function armFlatBaseCooldown(
  stateKey: string,
  options?: { consecutiveFailures?: number; budgetKills?: number },
): number {
  return armCooldownState(stateKey, {
    armMs: SCAN_TRANSIENT_COOLDOWN_MS,
    consecutiveFailures: options?.consecutiveFailures,
    budgetKills: options?.budgetKills,
  });
}

function deleteTransientStatesForBinary(binary: string): void {
  const prefix = `${binary}\0`;
  for (const key of transientFailureStates.keys()) {
    if (key.startsWith(prefix)) {
      transientFailureStates.delete(key);
    }
  }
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

function retireSessionScannerBinary(binary: string, reason: string): void {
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
  deleteTransientStatesForBinary(binary);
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
  failedBinaryReasons.clear();
  consecutiveSigkillCounts.clear();
  resolvedCandidateAliases.clear();
  transientFailureStates.clear();
  sessionScannerPathCache.clear();
  execFileImpl = execFile;
  spawnImpl = spawn;
}

export function isRustSessionScanDisabled(): boolean {
  const value = process.env['QWEN_DISABLE_RUST_SESSION_SCAN']?.trim();
  return value === '1' || value?.toLowerCase() === 'true';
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
    requestedPath ?? (envOverride || undefined) ?? sessionScannerPath();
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

export interface SessionScannerHealth {
  available: boolean;
  disabled: boolean;
  /**
   * Whether this release ships a prebuilt session-scan for the target. False
   * also covers ripgrep-only targets (darwin-x64, win32-x64) that are fully
   * supported installs, so it must not be read as "OS/arch unsupported".
   */
  sessionScanShipped: boolean;
  expectedPackage?: string;
  expectedPath?: string;
  resolvedPath?: string;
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
  return {
    available: resolvedPath !== undefined,
    disabled: false,
    ...shipped,
    ...(expectedPath ? { expectedPath } : {}),
    ...(resolvedPath ? { resolvedPath } : {}),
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

function runSessionScanner(
  binary: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const subcommand = args[0] ?? '';
  const targetDir = args[1] ? path.resolve(args[1]) : '';
  const stateKey = transientStateKey(binary, args);
  const existingState = transientFailureStates.get(stateKey);
  const observedEpoch = existingState?.epoch ?? 0;
  if (
    existingState &&
    (existingState.probeOwner !== undefined || existingState.cooldownUntil > 0)
  ) {
    // A cooled-down helper is never re-run on the request path: fall back to
    // the JavaScript scanner immediately and let a short-budget background
    // probe decide recovery off the request path (issue #19691). The request
    // never waits out a scan attempt just to discover the helper is still slow.
    const shortCircuitReason =
      existingState.probeOwner !== undefined
        ? existingState.probeOwner.description === RECOVERY_OWNER_DESCRIPTION
          ? 'recovery scan in flight'
          : 'probe in flight'
        : `${Math.max(0, existingState.cooldownUntil - Date.now())}ms remaining`;
    debugLogger.debug(
      `session-scan cooldown short-circuit (${subcommand} ${targetDir}, ${shortCircuitReason})`,
    );
    maybeStartBackgroundProbe(binary, stateKey, subcommand, targetDir);
    return Promise.resolve(undefined);
  }
  // A failure-count-only state at/above the threshold is a recovery scan: a
  // healthy probe cleared the cooldown, but a real scan must confirm the helper.
  // Hold a request-path owner token so a concurrent burst falls back instead of
  // all spawning the (possibly slow) helper — single-flight (R2-3). A
  // below-threshold state (a lone first failure) still scans without a token,
  // matching the base behavior.
  let requestToken: symbol | undefined;
  if (
    existingState &&
    existingState.consecutiveFailures >= SCAN_TRANSIENT_FAILURE_THRESHOLD
  ) {
    requestToken = Symbol(RECOVERY_OWNER_DESCRIPTION);
    existingState.probeOwner = requestToken;
  }
  const releaseRequest = () => {
    if (requestToken === undefined) return;
    const cur = transientFailureStates.get(stateKey);
    if (cur?.probeOwner === requestToken) cur.probeOwner = undefined;
  };
  return new Promise((resolve, reject) => {
    try {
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
          if (signal?.aborted) {
            if (!error) {
              consecutiveSigkillCounts.delete(binary);
            }
            releaseRequest();
            reject(signal.reason);
            return;
          }
          if (error) {
            if (failedBinaryReasons.has(binary)) {
              releaseRequest();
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
            if (isTransientScanFailure(error)) {
              const latest = transientFailureStates.get(stateKey);
              // A stale completion must not clobber a live probe or another
              // request's recovery token; only the owner (or an unowned state)
              // may re-arm.
              if (
                latest?.probeOwner === undefined ||
                latest.probeOwner === requestToken
              ) {
                releaseRequest();
                const consecutiveFailures =
                  (latest?.consecutiveFailures ?? 0) + 1;
                const shouldCooldown =
                  consecutiveFailures >= SCAN_TRANSIENT_FAILURE_THRESHOLD;
                // Grow the exponential credit only once per recovery cycle (a
                // failure after a healthy probe cleared the cooldown), not per
                // concurrent completion, so a cold-key burst does not walk the
                // whole ladder to the cap (R3-3). The first arm stays at base.
                const isRecoveryCycle =
                  latest !== undefined &&
                  latest.cooldownUntil === 0 &&
                  latest.consecutiveFailures >=
                    SCAN_TRANSIENT_FAILURE_THRESHOLD;
                let creditMs = latest?.backoffMs ?? SCAN_TRANSIENT_COOLDOWN_MS;
                // An empty-SIGKILL never advances the credit (it is decoupled from
                // the ladder, matching the probe path); only a non-SIGKILL recovery
                // cycle doubles it (R3-1).
                if (!emptySigkill && isRecoveryCycle) {
                  creditMs = Math.min(
                    creditMs * 2,
                    SCAN_TRANSIENT_COOLDOWN_MAX_MS,
                  );
                }
                if (shouldCooldown) {
                  const armedMs = emptySigkill
                    ? armFlatBaseCooldown(stateKey, { consecutiveFailures })
                    : armCooldownState(stateKey, {
                        armMs: creditMs,
                        creditMs,
                        consecutiveFailures,
                      });
                  debugLogger.debug(
                    `session-scan cooldown armed for ${armedMs}ms (${subcommand} ${targetDir}) after ${consecutiveFailures} consecutive transient failures (${String(code ?? error.signal ?? 'killed')})`,
                  );
                } else {
                  setTransientFailureState(stateKey, {
                    consecutiveFailures,
                    cooldownUntil: latest?.cooldownUntil ?? 0,
                    epoch: latest?.epoch ?? 0,
                    backoffMs: creditMs,
                  });
                }
              }
            } else if (requestToken !== undefined) {
              // A non-transient failure of a recovery scan (e.g. a stale helper
              // build exiting non-zero): re-arm the base cooldown with credit
              // retained so the helper is not spawned once per request (R1-3).
              releaseRequest();
              const latest = transientFailureStates.get(stateKey);
              if (
                latest &&
                latest.consecutiveFailures >= SCAN_TRANSIENT_FAILURE_THRESHOLD
              ) {
                const armedMs = armFlatBaseCooldown(stateKey, {
                  consecutiveFailures: latest.consecutiveFailures,
                });
                debugLogger.debug(
                  `session-scan cooldown re-armed for ${armedMs}ms (${subcommand} ${targetDir}) after a non-transient recovery failure (${String(code ?? 'error')})`,
                );
              }
            }
            resolve(undefined);
            return;
          }
          consecutiveSigkillCounts.delete(binary);
          releaseRequest();
          const cur = transientFailureStates.get(stateKey);
          if (
            cur !== undefined &&
            cur.probeOwner === undefined &&
            cur.cooldownUntil === 0 &&
            cur.epoch === observedEpoch
          ) {
            transientFailureStates.delete(stateKey);
          }
          resolve(stdout);
        },
      );
    } catch (err) {
      releaseRequest();
      reject(err);
    }
  });
}

// Lazily launches a single short-budget health probe off the request path once
// a cooldown has expired. Requests during cooldown fall back to JS immediately;
// the first request after expiry triggers this detached probe (no persistent
// timer). The probe runs `--source-sha256`, which proves spawn/startup only, so
// a healthy probe clears just the probed key's cooldown while retaining its
// failure/backoff credit (one further real failure re-arms at the grown
// interval); sibling keys keep their own cooldowns. A startup-only probe never
// touches the binary-wide SIGKILL streak — resets belong to real helper runs. A
// non-budget transient probe failure re-arms with exponential backoff capped at
// SCAN_TRANSIENT_COOLDOWN_MAX_MS; empty-SIGKILL and probe budget-kill failures
// arm the flat base cooldown while retaining the credit so two real kills still
// land inside the SIGKILL streak window and can retire the helper; an
// unclassified non-zero exit, or SCAN_PROBE_BUDGET_KILL_LIMIT consecutive
// budget-kills, restores one real scan on the request path instead of parking a
// usable helper (issue #19691).
function maybeStartBackgroundProbe(
  binary: string,
  stateKey: string,
  subcommand: string,
  targetDir: string,
): void {
  const state = transientFailureStates.get(stateKey);
  if (state === undefined || state.probeOwner !== undefined) return;
  if (Date.now() < state.cooldownUntil) return;
  const token = Symbol('scan-health-probe');
  state.probeOwner = token;
  let settled = false;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const clearBudgetTimer = () => {
    if (budgetTimer !== undefined) {
      clearTimeout(budgetTimer);
      budgetTimer = undefined;
    }
  };
  const release = () => {
    const cur = transientFailureStates.get(stateKey);
    if (cur?.probeOwner === token) cur.probeOwner = undefined;
  };
  const restoreRequestScan = (reason: string) => {
    const cur = transientFailureStates.get(stateKey);
    if (cur?.probeOwner !== token) return;
    cur.cooldownUntil = 0;
    cur.probeOwner = undefined;
    cur.budgetKills = 0;
    debugLogger.debug(
      `session-scan health probe inconclusive (${subcommand} ${targetDir}); restored request-path scan (${reason})`,
    );
  };
  try {
    const child = execFileImpl(
      binary,
      ['--source-sha256'],
      { encoding: 'utf8', maxBuffer: MAX_PRUNE_STDERR_BYTES },
      (error, stdout) => {
        settled = true;
        clearBudgetTimer();
        const cur = transientFailureStates.get(stateKey);
        // Ignore a stale probe whose state was replaced or cleared meanwhile.
        if (cur?.probeOwner !== token) return;
        if (failedBinaryReasons.has(binary)) {
          release();
          return;
        }
        if (!error) {
          // Spawn/startup is healthy, but that does not certify a real scan.
          // Clear only this key's cooldown and keep its failure/backoff credit
          // so a still-slow helper re-arms after one real failure at the grown
          // interval; leave sibling keys to their own probe cycles. Do NOT touch
          // the binary-wide SIGKILL streak: a startup-only invocation is not a
          // real scan, so streak resets belong to real helper runs (R2-2).
          cur.cooldownUntil = 0;
          cur.probeOwner = undefined;
          cur.budgetKills = 0;
          debugLogger.debug(
            `session-scan health probe healthy (${subcommand} ${targetDir}); cooldown cleared for key, backoff credit retained`,
          );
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
          release();
          return;
        }
        if (isEmptyOutputSigkillFailure(error, stdout)) {
          if (recordEmptyOutputSigkill(binary, subcommand)) {
            release();
            return;
          }
          armFlatBaseCooldown(stateKey);
          debugLogger.debug(
            `session-scan health probe failed (${subcommand} ${targetDir}); empty SIGKILL, cooldown re-armed for ${SCAN_TRANSIENT_COOLDOWN_MS}ms (base, credit retained)`,
          );
          return;
        }
        if (isTransientScanFailure(error)) {
          const latest = transientFailureStates.get(stateKey);
          const nextBackoff = Math.min(
            (latest?.backoffMs ?? SCAN_TRANSIENT_COOLDOWN_MS) * 2,
            SCAN_TRANSIENT_COOLDOWN_MAX_MS,
          );
          armCooldownState(stateKey, {
            armMs: nextBackoff,
            creditMs: nextBackoff,
          });
          debugLogger.debug(
            `session-scan health probe failed (${subcommand} ${targetDir}); cooldown re-armed for ${nextBackoff}ms (${String(code ?? error.signal ?? 'killed')})`,
          );
          return;
        }
        // An unclassified non-zero exit (e.g. a helper build predating
        // --source-sha256 exiting from its usage path) is not a valid health
        // signal: restore one real scan on the request path rather than parking
        // the helper on the JS fallback forever, keeping the backoff credit.
        restoreRequestScan(String(code ?? 'error'));
      },
    );
    // Detached: release the process handle and its stdio pipes, and bound the
    // budget with an unref'ed timer. The built-in `timeout` option keeps a
    // referenced timer that would hold the event loop for the whole budget, so
    // it is deliberately not used here.
    child?.unref?.();
    // execFile's stdout/stderr are referenced sockets at runtime even though the
    // static type is Readable; unref them so the pipes do not hold the loop.
    (child?.stdout as unknown as { unref?: () => void } | null)?.unref?.();
    (child?.stderr as unknown as { unref?: () => void } | null)?.unref?.();
    if (!settled) {
      budgetTimer = setTimeout(() => {
        budgetTimer = undefined;
        // Settle the budget kill here rather than in the execFile callback: a
        // helper that traps SIGTERM or sits in uninterruptible I/O may never
        // invoke the callback, and leaving probeOwner claimed would latch this
        // key on the JS fallback until restart. Accounting here also keeps the
        // bounded restore-after-N-budget-kills endgame reachable. A late
        // callback is ignored by the stale-owner guard.
        const cur = transientFailureStates.get(stateKey);
        if (cur?.probeOwner === token) {
          const budgetKills = (cur.budgetKills ?? 0) + 1;
          if (budgetKills >= SCAN_PROBE_BUDGET_KILL_LIMIT) {
            restoreRequestScan(`probe budget exhausted after ${budgetKills}`);
          } else {
            const armedMs = armFlatBaseCooldown(stateKey, { budgetKills });
            debugLogger.debug(
              `session-scan health probe failed (${subcommand} ${targetDir}); cooldown re-armed for ${armedMs}ms (probe budget kill ${budgetKills}, base, credit retained)`,
            );
          }
        }
        const sendSignal = (signal: NodeJS.Signals) => {
          try {
            child?.kill?.(signal);
          } catch {
            // Child already exited; nothing to kill.
          }
        };
        sendSignal('SIGTERM');
        // Escalate like the real-scan paths do: SIGTERM alone is best-effort.
        const graceTimer = setTimeout(
          () => sendSignal('SIGKILL'),
          PRUNE_CLOSE_GRACE_MS,
        );
        graceTimer.unref?.();
        child?.on?.('exit', () => clearTimeout(graceTimer));
      }, SCAN_HEALTH_PROBE_TIMEOUT_MS);
      budgetTimer.unref?.();
      child?.on?.('exit', clearBudgetTimer);
    }
  } catch {
    release();
  }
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

export class RustTranscriptLineTooLargeError extends Error {
  constructor(readonly measuredBytes: number) {
    super(`Transcript line exceeds limit (${measuredBytes} bytes)`);
    this.name = 'RustTranscriptLineTooLargeError';
  }
}

export interface RustPrunedTranscriptHashMeta {
  sha256: string;
  linearMidstate: string;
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
}

export interface RustPruneTranscriptOptions {
  startOffset: number;
  endOffset: number;
  maxLineBytes: number;
  threads?: number;
  idleTimeoutMs?: number;
  maxTimeoutMs?: number;
  emitHash?: boolean;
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
    if (
      parsed['version'] !== 1 ||
      typeof sha256 !== 'string' ||
      !HEX_64_RE.test(sha256) ||
      typeof linearMidstate !== 'string' ||
      !MIDSTATE_SPEC_RE.test(linearMidstate) ||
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

  const stdout = await new Promise<string | undefined>((resolve, reject) => {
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

function parsePruneHeader(line: string): RustPrunedTranscriptMeta | undefined {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (
      parsed['version'] !== 1 ||
      typeof parsed['bytesRead'] !== 'number' ||
      !Number.isSafeInteger(parsed['bytesRead']) ||
      parsed['bytesRead'] < 0 ||
      typeof parsed['endsWithNewline'] !== 'boolean'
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
  if (options.emitHash) {
    args.push('--emit-hash');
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

  let child: ReturnType<SessionScannerSpawn>;
  try {
    child = spawnImpl(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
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

  const idleTimeoutMs = options.idleTimeoutMs ?? PRUNE_IDLE_TIMEOUT_MS;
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
  let protocolError = false;
  let sawStdout = false;
  let callbackError: unknown;
  const decoder = new StringDecoder('utf8');
  const pendingParts: string[] = [];

  const handleRecordLine = async (rawLine: string): Promise<void> => {
    if (meta === undefined) {
      meta = parsePruneHeader(rawLine);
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
    if (rawLine.startsWith('#hash\t')) {
      if (!options.emitHash) {
        debugLogger.debug(
          `prune-transcript protocol error: unexpected #hash trailer file=${filePath}`,
        );
        protocolError = true;
        abandonChild();
        return;
      }
      hashMeta = parsePruneHashTrailer(rawLine.slice('#hash\t'.length));
      if (!hashMeta) {
        debugLogger.debug(
          `prune-transcript protocol error: malformed or incompatible #hash trailer file=${filePath}`,
        );
        protocolError = true;
        abandonChild();
      }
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
  if (options.emitHash && hashMeta === undefined) {
    debugLogger.debug(
      `prune-transcript protocol error: missing #hash trailer file=${filePath}`,
    );
    return undefined;
  }
  return hashMeta ? { ...meta, hash: hashMeta } : meta;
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
