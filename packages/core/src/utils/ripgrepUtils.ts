/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import type { ChildProcess, ExecFileOptions } from 'node:child_process';
import fsPromises from 'node:fs/promises';
import { resolveNativeHelperDir } from './runtime-info.js';
import { fileExists } from './fileUtils.js';
import { resolveNativePlatformBinary } from './native-platform-package.js';
import { execCommand, isCommandAvailable } from './shell-utils.js';
import { createDebugLogger } from './debugLogger.js';

const debugLogger = createDebugLogger('RIPGREP');

const RIPGREP_COMMAND = 'rg';
const RIPGREP_BUFFER_LIMIT = 20_000_000; // Keep buffers aligned with the original bundle.
const RIPGREP_TEST_TIMEOUT_MS = 5_000;
const RIPGREP_PROBE_TEXT = 'qwen-ripgrep-probe';
// The options every GrepTool search uses, with only synthetic stdin as input.
// A wrapper can answer --version without accepting a search invocation.
const RIPGREP_SEARCH_PROBE_ARGS = [
  '--no-config',
  '--json',
  '--no-messages',
  '--path-separator',
  '/',
  '--ignore-case',
  '--regexp',
  `^${RIPGREP_PROBE_TEXT}$`,
  '--threads',
  '4',
  '--',
  '-',
];
const RIPGREP_RUN_TIMEOUT_MS = 10_000;
const RIPGREP_WSL_TIMEOUT_MS = 60_000;

export type RipgrepMode = 'builtin' | 'system';

// CLI startup and daemon preflight point to different diagnostic logs.
export const RIPGREP_PROBE_FAILURE = {
  message: 'Ripgrep could not run.',
  hint: 'Install a working rg on PATH for faster searches.',
  log: 'Ripgrep availability check failed',
} as const;

export type RipgrepFailureKind =
  | 'eagain'
  | 'timeout'
  | 'max_buffer'
  | 'exit'
  | 'spawn';

export interface RipgrepRecoveryMetadata {
  selectionMode: RipgrepMode;
  retryTriggered: boolean;
  retrySucceeded?: boolean;
  failureKind?: RipgrepFailureKind;
}

export interface RipgrepSelection {
  mode: RipgrepMode;
  command: string;
}

interface RipgrepHealth {
  working: boolean;
  lastTested: number;
  selection: RipgrepSelection;
}

export interface RipgrepRunOptions {
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly killSignal?: NodeJS.Signals;
  readonly cwd?: string;
}

export interface RipgrepRunResult {
  /**
   * The stdout output from ripgrep
   */
  stdout: string;
  /**
   * Whether ripgrep produced only partial results because execution did not
   * complete.
   */
  incomplete: boolean;
  /**
   * Any error that occurred during execution (non-fatal errors like no matches won't populate this)
   */
  error?: Error;
  recovery: RipgrepRecoveryMetadata;
}

interface RipgrepAttemptResult {
  stdout: string;
  incomplete: boolean;
  canceled: boolean;
  error?: Error;
  failureKind?: RipgrepFailureKind;
}

type RipgrepProcessError = Error & {
  code?: string | number | undefined | null;
  signal?: string | null;
  killed?: boolean;
};

const cachedSelections = new Map<boolean, RipgrepSelection>();
let cachedHealth: RipgrepHealth | null = null;
let macSigningAttempted = false;

export function _resetRipgrepUtilsCachesForTest(): void {
  cachedSelections.clear();
  cachedHealth = null;
  macSigningAttempted = false;
}

function wslTimeout(): number {
  return process.platform === 'linux' && process.env['WSL_INTEROP']
    ? RIPGREP_WSL_TIMEOUT_MS
    : RIPGREP_RUN_TIMEOUT_MS;
}

// `__filename` is needed separately by `getBuiltinRipgrep` to decide whether
// it's running from source / transpiled / bundled output (each requires a
// different `..`-traversal count). It is NOT just `path.join(__dirname,
// basename)` because in bundled mode esbuild rewrites every bare `__filename`
// reference to `__qwen_filename` (the shim chunk's path), which would make
// the heuristic always pick `levelsUp = 0` by accident; the explicit local
// shadow keeps the lookup correct in source/transpiled/dev modes too, where
// node ESM leaves `__filename` undefined.
const __filename = fileURLToPath(import.meta.url);
const __dirname = resolveNativeHelperDir(import.meta.url);

type Platform = 'darwin' | 'linux' | 'win32';
type Architecture = 'x64' | 'arm64';

/**
 * Maps process.platform values to vendor directory names
 */
function getPlatformString(platform: string): Platform | undefined {
  switch (platform) {
    case 'darwin':
    case 'linux':
    case 'win32':
      return platform;
    default:
      return undefined;
  }
}

/**
 * Maps process.arch values to vendor directory names
 */
function getArchitectureString(arch: string): Architecture | undefined {
  switch (arch) {
    case 'x64':
    case 'arm64':
      return arch;
    default:
      return undefined;
  }
}

/**
 * Returns the path to the bundled ripgrep binary for the current platform
 * @returns The path to the bundled ripgrep binary, or null if not available
 */
export function getBuiltinRipgrep(): string | null {
  const platform = getPlatformString(process.platform);
  const arch = getArchitectureString(process.arch);

  if (!platform || !arch) {
    return null;
  }

  const binaryName = platform === 'win32' ? 'rg.exe' : 'rg';

  // Determine levels to traverse up to reach package root where vendor/ lives:
  // - Bundle (dist/index.js): prefer platform optionalDependency, else vendor copied into dist/, 0 levels
  // - Source (src/utils/*.ts): 2 levels up
  // - Transpiled (dist/src/utils/*.js): 3 levels up
  const inSrcUtils =
    ['ripgrepUtils.ts', 'ripgrepUtils.js'].includes(
      path.basename(__filename),
    ) && __dirname.endsWith(`${path.sep}src${path.sep}utils`);
  if (!inSrcUtils) {
    const nativeBinary = resolveNativePlatformBinary(
      __dirname,
      'ripgrep',
      binaryName,
      platform,
      arch,
    );
    if (nativeBinary) {
      return nativeBinary;
    }
  }
  const levelsUp = !inSrcUtils ? 0 : __filename.endsWith('.ts') ? 2 : 3;

  return path.join(
    __dirname,
    ...Array<string>(levelsUp).fill('..'),
    'vendor',
    'ripgrep',
    `${arch}-${platform}`,
    binaryName,
  );
}

/**
 * Restores the exec bit on the bundled ripgrep binary when it is missing.
 *
 * Packing preserves the exec bit only for `bin` entries, so every published
 * `vendor/ripgrep/*\/rg` ships as 0644 (#12679). The managed-update activation
 * path heals its own install (#12673), but a fresh `npm i -g` never runs it,
 * and an activation performed by a launcher that predates that fix heals
 * nothing either — the bundled binary then fails to spawn with EACCES and
 * search silently degrades to system rg or the JS grep tool.
 *
 * Best-effort and metadata-only: an install that cannot be chmod'ed (read-only
 * or permission-restricted) keeps the existing fallback behaviour. Callers go
 * through `resolveRipgrep`, which caches its selection, so this stats the
 * binary once per process and never on the search hot path.
 */
async function ensureBundledRipgrepExecutable(
  binaryPath: string,
): Promise<void> {
  // Windows synthesizes mode bits and always reports the binary as executable.
  if (process.platform === 'win32') return;

  try {
    const stats = await fsPromises.stat(binaryPath);
    if ((stats.mode & 0o111) !== 0) return;
    await fsPromises.chmod(binaryPath, 0o755);
    debugLogger.info(
      `Restored the missing exec bit on bundled ripgrep at ${binaryPath}.`,
    );
  } catch (error) {
    debugLogger.warn(
      `Could not restore the exec bit on bundled ripgrep at ${binaryPath}: ${error}`,
    );
  }
}

async function resolveSystemRipgrep(): Promise<RipgrepSelection | null> {
  const { available, error } = isCommandAvailable(RIPGREP_COMMAND);
  if (available) {
    return { mode: 'system', command: RIPGREP_COMMAND };
  }
  if (error) {
    throw error;
  }
  return null;
}

async function resolveBuiltinRipgrep(): Promise<RipgrepSelection | null> {
  const rgPath = getBuiltinRipgrep();
  if (rgPath && (await fileExists(rgPath))) {
    await ensureBundledRipgrepExecutable(rgPath);
    return { mode: 'builtin', command: rgPath };
  }
  return null;
}

function cacheSelection(
  useBuiltin: boolean,
  selection: RipgrepSelection,
): RipgrepSelection {
  cachedSelections.set(useBuiltin, selection);
  return selection;
}

/**
 * Checks if ripgrep binary exists and returns its path
 * @param useBuiltin If true, prefers a PATH `rg` and uses the bundled binary
 *                   when system ripgrep cannot be located. If false, only checks
 *                   for system ripgrep.
 * @returns The path to ripgrep binary ('rg' or 'rg.exe' for system ripgrep, or full path for bundled), or null if not available
 * @throws {Error} If an error occurs while resolving the ripgrep binary.
 */
export async function resolveRipgrep(
  useBuiltin: boolean = true,
): Promise<RipgrepSelection | null> {
  const cachedSelection = cachedSelections.get(useBuiltin);
  if (cachedSelection) return cachedSelection;

  let systemError: unknown;
  try {
    const system = await resolveSystemRipgrep();
    if (system) return cacheSelection(useBuiltin, system);
  } catch (error) {
    if (!useBuiltin) throw error;
    systemError = error;
  }

  if (!useBuiltin) return null;

  const builtin = await resolveBuiltinRipgrep();
  if (builtin) {
    if (systemError) {
      debugLogger.warn(
        `Could not resolve PATH ripgrep (${systemError}); trying bundled rg.`,
      );
    }
    return cacheSelection(true, builtin);
  }
  if (systemError) throw systemError;
  return null;
}

export function buildSanitizedRipgrepEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toUpperCase() !== 'RIPGREP_CONFIG_PATH') {
      env[key] = value;
    }
  }
  env['RIPGREP_CONFIG_PATH'] = '';
  return env;
}

// execFile's abort callback can run before the child has exited.
function probeRipgrepUntilClosed(
  command: string,
  args: string[],
  signal?: AbortSignal,
  input?: string,
): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    let output = '';
    let failure: Error | null = null;
    const child = execFile(
      command,
      args,
      {
        encoding: 'utf8',
        env: buildSanitizedRipgrepEnv(),
        timeout: RIPGREP_TEST_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      },
      (error, stdout) => {
        failure = error;
        output = stdout;
      },
    );
    const abort = () => child.kill('SIGKILL');
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else resolve({ stdout: output, code: code ?? 1 });
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    if (input !== undefined && child.stdin) {
      // Option rejection can close stdin before the fixture is written.
      // execFile's callback still reports the actual process failure.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function hasProbeMatch(stdout: string): boolean {
  return stdout.split('\n').some((line) => {
    try {
      const event = JSON.parse(line) as {
        type?: string;
        data?: { lines?: { text?: string } };
      } | null;
      return (
        event?.type === 'match' &&
        event.data?.lines?.text === `${RIPGREP_PROBE_TEXT}\n`
      );
    } catch {
      return false;
    }
  });
}

/**
 * Ensures that PATH rg can search with the required flags, or that the
 * known bundled binary can execute.
 * @param selection The ripgrep selection to check.
 * @throws {Error} If ripgrep is not found or is not healthy.
 */
export async function ensureRipgrepHealthy(
  selection: RipgrepSelection,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (
    cachedHealth &&
    cachedHealth.selection.command === selection.command &&
    cachedHealth.working
  )
    return;

  let working = false;
  let probeOutput = '';
  let probeCode = -1;
  try {
    const system = selection.mode === 'system';
    const { stdout, code } = system
      ? await probeRipgrepUntilClosed(
          selection.command,
          RIPGREP_SEARCH_PROBE_ARGS,
          signal,
          `${RIPGREP_PROBE_TEXT}\n`,
        )
      : signal
        ? await probeRipgrepUntilClosed(
            selection.command,
            ['--version'],
            signal,
          )
        : await execCommand(selection.command, ['--version'], {
            timeout: RIPGREP_TEST_TIMEOUT_MS,
          });
    probeOutput = stdout;
    probeCode = code;
    working =
      code === 0 &&
      (system ? hasProbeMatch(stdout) : stdout.startsWith('ripgrep'));
    cachedHealth = { working, lastTested: Date.now(), selection };
  } catch (error) {
    cachedHealth = { working: false, lastTested: Date.now(), selection };
    throw error;
  }

  // A clean exit without the expected probe output is not healthy.
  // Carry what it printed, so a wrapper or wrong tool is identifiable.
  if (!working) {
    throw new Error(
      `${selection.command} is not a working ripgrep binary (exit ${probeCode}): ${probeOutput.trim() || '(no output)'}`,
    );
  }
}

export async function ensureMacBinarySigned(
  selection: RipgrepSelection,
): Promise<void> {
  if (process.platform !== 'darwin') return;
  if (macSigningAttempted) return;
  macSigningAttempted = true;

  if (selection.mode !== 'builtin') return;
  const binaryPath = selection.command;

  const inspect = await execCommand('codesign', ['-vv', '-d', binaryPath], {
    preserveOutputOnError: false,
  });
  const alreadySigned =
    inspect.stdout
      ?.split('\n')
      .some((line) => line.includes('linker-signed')) ?? false;
  if (!alreadySigned) return;

  await execCommand('codesign', [
    '--sign',
    '-',
    '--force',
    '--preserve-metadata=entitlements,requirements,flags,runtime',
    binaryPath,
  ]);
  await execCommand('xattr', ['-d', 'com.apple.quarantine', binaryPath]);
}

/**
 * Resolves ripgrep and verifies it actually runs.
 *
 * Default selection prefers a PATH `rg`. The bundled binary is only a
 * fallback, so a system binary that cannot execute the JSON search has to
 * give way to the vendor copy — and a vendor copy that cannot execute (e.g.
 * arm64 kernels with 64K pages, #2676) still has to give way to PATH `rg`.
 */
export async function resolveHealthyRipgrep(
  useBuiltin: boolean,
  signal?: AbortSignal,
): Promise<RipgrepSelection | null> {
  signal?.throwIfAborted();
  const selection = await resolveRipgrep(useBuiltin);
  if (!selection) {
    return null;
  }

  try {
    await ensureRipgrepHealthy(selection, signal);
    return selection;
  } catch (error) {
    signal?.throwIfAborted();
    if (!useBuiltin) {
      throw error;
    }

    let fallback: RipgrepSelection | null;
    try {
      fallback =
        selection.mode === 'system'
          ? await resolveBuiltinRipgrep()
          : await resolveSystemRipgrep();
    } catch (fallbackError) {
      signal?.throwIfAborted();
      debugLogger.warn(
        `Could not resolve a fallback ripgrep: ${fallbackError}`,
      );
      throw error;
    }
    if (!fallback) {
      throw error;
    }

    debugLogger.warn(
      `${selection.mode} ripgrep at ${selection.command} is unusable (${error}); trying ${fallback.mode} rg.`,
    );

    try {
      await ensureRipgrepHealthy(fallback, signal);
    } catch (fallbackError) {
      signal?.throwIfAborted();
      // The preferred selection is the root cause, but keep the other
      // probe visible or it is lost entirely.
      debugLogger.warn(
        `${fallback.mode} ripgrep is unusable as well: ${fallbackError}`,
      );
      throw error;
    }

    return cacheSelection(true, fallback);
  }
}

/**
 * Checks if ripgrep binary is available
 * @param useBuiltin If true, prefers a healthy PATH `rg` and falls back to the
 *                   bundled binary. If false, only checks for system ripgrep.
 * @returns True if ripgrep is available, false otherwise.
 * @throws {Error} If an error occurs while resolving the ripgrep binary.
 */
export async function canUseRipgrep(
  useBuiltin: boolean = true,
  signal?: AbortSignal,
): Promise<boolean> {
  const selection = await resolveHealthyRipgrep(useBuiltin, signal);
  return selection !== null;
}

function errorCodeOf(
  error: RipgrepProcessError,
): string | number | undefined | null {
  return error.code;
}

function isCanceledRipgrepExecution(
  error: RipgrepProcessError,
  signal?: AbortSignal,
): boolean {
  return (
    signal?.aborted === true ||
    error.name === 'AbortError' ||
    errorCodeOf(error) === 'ABORT_ERR'
  );
}

export function isRipgrepThreadEagain(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  // `os error 11` is the stable errno marker from ripgrep's worker creation
  // path; generic resource-unavailable text still needs thread context.
  if (lower.includes('os error 11')) {
    return true;
  }

  const mentionsThread = lower.includes('thread') || lower.includes('worker');
  const mentionsEagain =
    lower.includes('resource temporarily unavailable') ||
    lower.includes('eagain');
  return mentionsThread && mentionsEagain;
}

export function withSingleRipgrepThread(
  args: readonly string[],
  expectedThreads?: string,
): string[] | null {
  for (let i = 0; i < args.length - 1; i++) {
    // A pattern or glob can itself be the literal "--".
    if (args[i] === '--regexp' || args[i] === '--glob') {
      i++;
      continue;
    }
    if (args[i] === '--') break;
    if (args[i] !== '--threads') continue;
    const v = args[i + 1];
    if (
      expectedThreads !== undefined
        ? v === expectedThreads
        : /^[1-9]\d*$/.test(v) && Number(v) > 1
    ) {
      const retryArgs = [...args];
      retryArgs[i + 1] = '1';
      return retryArgs;
    }
  }
  return null;
}

function dropPossiblyIncompleteLastLine(stdout: string): string {
  // Timeout and maxBuffer termination can leave the final buffered line
  // incomplete; keep only lines ripgrep had fully written.
  if (stdout.length === 0) return stdout;
  const lines = stdout.split('\n');
  lines.pop();
  return lines.join('\n');
}

function classifyRipgrepError(
  error: RipgrepProcessError,
  stderr: string,
  signal?: AbortSignal,
  killSignal?: NodeJS.Signals,
): { failureKind?: RipgrepFailureKind; canceled: boolean } {
  const canceled = isCanceledRipgrepExecution(error, signal);
  if (canceled) {
    return { canceled };
  }

  const errorCode = errorCodeOf(error);
  // Stderr-confirmed worker failures are recoverable; plain numeric exits are
  // not, even if ripgrep uses the same non-zero exit code.
  if (isRipgrepThreadEagain(stderr)) {
    return { failureKind: 'eagain', canceled: false };
  }
  if (errorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return { failureKind: 'max_buffer', canceled: false };
  }
  if (
    error.signal === 'SIGTERM' ||
    (killSignal && error.signal === killSignal && error.killed === true)
  ) {
    return { failureKind: 'timeout', canceled: false };
  }
  if (typeof errorCode === 'string') {
    return { failureKind: 'spawn', canceled: false };
  }

  return { failureKind: 'exit', canceled: false };
}

function shouldDropLastLine(
  failureKind: RipgrepFailureKind | undefined,
  canceled: boolean,
): boolean {
  return canceled || failureKind === 'timeout' || failureKind === 'max_buffer';
}

function createRecoveryMetadata(
  selection: RipgrepSelection,
  options: {
    retryTriggered: boolean;
    retrySucceeded?: boolean;
    failureKind?: RipgrepFailureKind;
  },
): RipgrepRecoveryMetadata {
  const recovery: RipgrepRecoveryMetadata = {
    selectionMode: selection.mode,
    retryTriggered: options.retryTriggered,
  };
  if (options.retrySucceeded !== undefined) {
    recovery.retrySucceeded = options.retrySucceeded;
  }
  if (options.failureKind !== undefined) {
    recovery.failureKind = options.failureKind;
  }
  return recovery;
}

function toRunResult(
  attempt: RipgrepAttemptResult,
  recovery: RipgrepRecoveryMetadata,
): RipgrepRunResult {
  const result: RipgrepRunResult = {
    stdout: attempt.stdout,
    incomplete: attempt.incomplete,
    recovery,
  };
  if (attempt.error !== undefined) {
    result.error = attempt.error;
  }
  return result;
}

async function runRipgrepOnce(
  selection: RipgrepSelection,
  args: string[],
  signal?: AbortSignal,
  options?: RipgrepRunOptions,
): Promise<RipgrepAttemptResult> {
  return new Promise<RipgrepAttemptResult>((resolve) => {
    let settled = false;
    // execFile can report the same failure through both the callback and the
    // child "error" event; recovery decisions must see exactly one result.
    const settle = (result: RipgrepAttemptResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child: ChildProcess;
    try {
      child = execFile(
        selection.command,
        args,
        {
          env: buildSanitizedRipgrepEnv(),
          maxBuffer: options?.maxBufferBytes ?? RIPGREP_BUFFER_LIMIT,
          timeout: options?.timeoutMs ?? wslTimeout(),
          signal,
          ...(options?.killSignal && { killSignal: options.killSignal }),
          ...(options?.cwd && { cwd: options.cwd }),
        } as ExecFileOptions,
        (error, stdout = '', stderr = '') => {
          const stdoutText = stdout.toString();
          const stderrText = stderr.toString();
          if (!error) {
            settle({
              stdout: stdoutText,
              incomplete: false,
              canceled: false,
            });
            return;
          }

          const errorCode = errorCodeOf(error);
          // ripgrep's contract: exit 1 means "no matches AND no error". It
          // never carries matches, but under --json it still emits a trailing
          // summary event on stdout, so stdout emptiness cannot gate this.
          if (errorCode === 1 && stderrText.trim() === '') {
            settle({
              stdout: stdoutText,
              incomplete: false,
              canceled: false,
            });
            return;
          }

          const { failureKind, canceled } = classifyRipgrepError(
            error,
            stderrText,
            signal,
            options?.killSignal,
          );
          const incomplete =
            (shouldDropLastLine(failureKind, canceled) ||
              failureKind === 'eagain' ||
              failureKind === 'exit') &&
            stdoutText.trim().length > 0;
          const partialOutput = shouldDropLastLine(failureKind, canceled)
            ? dropPossiblyIncompleteLastLine(stdoutText)
            : stdoutText;

          if (failureKind === 'timeout' || failureKind === 'max_buffer') {
            debugLogger.warn(
              `ripgrep exited abnormally (signal=${error.signal} code=${error.code}) with stderr:\n${stderrText.trim() || '(empty)'}`,
            );
          }

          settle({
            stdout: partialOutput,
            incomplete,
            canceled,
            error,
            ...(failureKind !== undefined ? { failureKind } : {}),
          });
        },
      );
    } catch (error) {
      const normalizedError =
        error instanceof Error ? error : new Error(String(error));
      settle({
        stdout: '',
        incomplete: false,
        canceled: false,
        error: normalizedError,
        failureKind: 'spawn',
      });
      return;
    }

    child.on('error', (error) => {
      const canceled = isCanceledRipgrepExecution(error, signal);
      const result: RipgrepAttemptResult = {
        stdout: '',
        incomplete: false,
        canceled,
        error,
      };
      if (!canceled) {
        result.failureKind = 'spawn';
      }
      settle(result);
    });
  });
}

/**
 * Runs ripgrep with the provided arguments
 * @param args The arguments to pass to ripgrep
 * @param signal The signal to abort the ripgrep process
 * @param useBuiltin Whether to allow the bundled ripgrep when PATH `rg` is missing or unusable
 * @returns The result of running ripgrep
 * @throws {Error} If an error occurs while running ripgrep.
 */
export async function runRipgrep(
  args: string[],
  signal?: AbortSignal,
  useBuiltin: boolean = true,
  options?: RipgrepRunOptions,
): Promise<RipgrepRunResult> {
  const selection = await resolveHealthyRipgrep(useBuiltin, signal);
  if (!selection) {
    throw new Error('ripgrep not found.');
  }

  const firstAttempt = await runRipgrepOnce(selection, args, signal, options);
  if (
    firstAttempt.failureKind === 'eagain' &&
    !firstAttempt.canceled &&
    signal?.aborted !== true
  ) {
    const retryArgs = withSingleRipgrepThread(args);
    if (retryArgs !== null) {
      // A thread creation failure is scoped to this invocation, so retry once
      // without lowering concurrency for later searches.
      const retryAttempt = await runRipgrepOnce(
        selection,
        retryArgs,
        signal,
        options,
      );
      const retryRecoveryOptions: {
        retryTriggered: boolean;
        retrySucceeded: boolean;
        failureKind?: RipgrepFailureKind;
      } = {
        retryTriggered: true,
        retrySucceeded: retryAttempt.error === undefined,
      };
      const retryFailureKind =
        retryAttempt.error === undefined ? 'eagain' : retryAttempt.failureKind;
      if (retryFailureKind !== undefined) {
        retryRecoveryOptions.failureKind = retryFailureKind;
      }
      return toRunResult(
        retryAttempt,
        createRecoveryMetadata(selection, retryRecoveryOptions),
      );
    }
  }

  const recoveryOptions: {
    retryTriggered: boolean;
    failureKind?: RipgrepFailureKind;
  } = {
    retryTriggered: false,
  };
  if (firstAttempt.failureKind !== undefined) {
    recoveryOptions.failureKind = firstAttempt.failureKind;
  }
  return toRunResult(
    firstAttempt,
    createRecoveryMetadata(selection, recoveryOptions),
  );
}
