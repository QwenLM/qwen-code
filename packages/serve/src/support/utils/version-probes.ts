/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const debugLogger = createDebugLogger('STATUS');

export const WINDOWS_NPM_CLI_SEGMENTS = [
  'node_modules',
  'npm',
  'bin',
  'npm-cli.js',
] as const;

// `execFile` (not the shell-spawning `exec`) so a hostile binary on PATH
// can't inject shell metacharacters. The timeout protects the daemon's
// event loop from a hung `git` / `npm` (NFS stall, Gatekeeper prompt,
// broken install) — `execSync` would have blocked indefinitely.
const VERSION_PROBE_TIMEOUT_MS = 5_000;

/** Outcome of a version probe; diagnostic fields are populated on failure. */
export interface ProbeResult {
  version: string;
  errorCode?: string;
  exitCode?: number;
  stderr?: string;
}

export interface NpmVersionProbeResult extends ProbeResult {
  resolutionFailed?: boolean;
}

/**
 * Classifies an `execFile` failure. String `err.code` values (`ENOENT`,
 * `EINVAL`, ...) pass through. A timeout surfaces as `code: null` with
 * `killed: true` (and `signal: 'SIGTERM'`), mapped to `ETIMEDOUT` before
 * checking `signal`; an external signal (`killed !== true`, non-empty
 * `signal`) maps to `ESIGNAL`; a non-zero numeric `code` maps to `EEXIT`.
 */
function getErrnoCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  const { code, killed, signal } = err as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
  };
  if (typeof code === 'string') {
    return code;
  }
  if (killed === true) {
    return 'ETIMEDOUT';
  }
  if (typeof signal === 'string' && signal.length > 0) {
    return 'ESIGNAL';
  }
  return typeof code === 'number' ? 'EEXIT' : undefined;
}

function getExitCode(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  const { code } = err as { code?: unknown };
  return typeof code === 'number' ? code : undefined;
}

// Strip ANSI/OSC/CSI sequences, bare C0/C1 control bytes, and Unicode bidi
// override/isolate characters so untrusted child stderr never injects terminal
// control sequences into debug logs or downstream UI diagnostics.
const ANSI_OSC_AND_CSI_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const BIDI_OVERRIDE_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function extractFirstStderrLine(stderr: unknown): string | undefined {
  if (typeof stderr !== 'string') {
    return undefined;
  }
  for (const line of stderr.split(/\r?\n/)) {
    const cleaned = line
      .replace(ANSI_OSC_AND_CSI_RE, '')
      .replace(CONTROL_CHARS_RE, '')
      .replace(BIDI_OVERRIDE_RE, '')
      .trim();
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return undefined;
}

/**
 * Run a tiny `<binary> <args>` probe (default `--version`) with a hard
 * timeout. Resolves `{ version }` with stdout trimmed, or
 * `{ version: 'unknown', errorCode?, exitCode?, stderr? }` on any failure
 * (including timeout, signal termination, non-zero exit, and synchronous
 * throws). Helper kept inline (rather than `const probeVersion = promisify(execFile)`)
 * so a `vi.mock('node:child_process', { execFile: vi.fn() })` test can
 * override each call individually — the promisified value would otherwise
 * capture the original `execFile` reference at module load.
 */
function probeVersion(
  binary: string,
  args: readonly string[] = ['--version'],
  timeoutMs: number = VERSION_PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
  return new Promise<ProbeResult>((resolve) => {
    const fail = (err: unknown, how: string, stderr?: unknown) => {
      const errorCode = getErrnoCode(err);
      const exitCode = getExitCode(err);
      const stderrLine = extractFirstStderrLine(stderr);
      const detailParts: string[] = [];
      if (errorCode) {
        detailParts.push(errorCode);
      }
      if (exitCode !== undefined) {
        detailParts.push(`exit ${exitCode}`);
      }
      if (stderrLine) {
        detailParts.push(stderrLine);
      }
      const summary =
        detailParts.length > 0
          ? detailParts.join(' — ')
          : err instanceof Error
            ? err.message
            : String(err);
      debugLogger.debug(
        `Version probe ${how} for ${binary} ${args.join(' ')}: ${summary}`,
      );
      const result: ProbeResult = { version: 'unknown' };
      if (errorCode !== undefined) {
        result.errorCode = errorCode;
      }
      if (exitCode !== undefined) {
        result.exitCode = exitCode;
      }
      if (stderrLine !== undefined) {
        result.stderr = stderrLine;
      }
      resolve(result);
    };
    try {
      execFile(
        binary,
        args,
        { timeout: timeoutMs, encoding: 'utf-8' },
        (err, stdout, stderr) => {
          if (err) {
            fail(err, 'failed', stderr);
            return;
          }
          const trimmed = typeof stdout === 'string' ? stdout.trim() : '';
          resolve({ version: trimmed || 'unknown' });
        },
      );
    } catch (err) {
      fail(err, 'threw synchronously');
    }
  });
}

/**
 * On Windows, standard Node.js distributions ship `npm.cmd` / `npm.ps1`
 * instead of `npm.exe`, so shell-less `execFile('npm', ...)` fails with
 * `ENOENT` (libuv only appends `.exe`), while `execFile('npm.cmd', ...)`
 * throws `EINVAL` since CVE-2024-27980 and `shell: true` triggers `DEP0190`.
 * Resolve `npm-cli.js` directly so we can probe it with `process.execPath`
 * without invoking a shell.
 *
 * Resolution order:
 * 1. `npm_execpath` (non-heuristic: names the exact npm that launched us,
 *    guarded to `npm-cli.js` and distinct from our own entrypoint).
 * 2. All case-variants of `PATH` (intentionally ahead of the `execPath`
 *    sibling so `/doctor` reports the npm a user's shell resolves).
 * 3. Sibling of `process.execPath` using shared `WINDOWS_NPM_CLI_SEGMENTS`.
 */
function resolveWindowsNpmCliPath(): string | null {
  const npmExecPath = process.env['npm_execpath'];
  const currentEntrypoint = process.argv[1]
    ? path.resolve(process.argv[1])
    : null;
  if (
    npmExecPath &&
    /(?:^|[/\\])npm-cli\.js$/i.test(npmExecPath) &&
    path.resolve(npmExecPath) !== currentEntrypoint &&
    fs.existsSync(npmExecPath)
  ) {
    debugLogger.debug(
      `Resolved Windows npm-cli.js from npm_execpath: ${npmExecPath}`,
    );
    return npmExecPath;
  }

  for (const [key, pathEntry] of Object.entries(process.env)) {
    if (key.toLowerCase() !== 'path' || !pathEntry) {
      continue;
    }
    for (const rawDir of pathEntry.split(';')) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
      if (!dir) {
        continue;
      }
      if (fs.existsSync(path.join(dir, 'npm.cmd'))) {
        const candidate = path.join(dir, ...WINDOWS_NPM_CLI_SEGMENTS);
        if (fs.existsSync(candidate)) {
          debugLogger.debug(
            `Resolved Windows npm-cli.js from ${key}: ${candidate}`,
          );
          return candidate;
        }
      }
    }
  }

  const execSibling = path.join(
    path.dirname(process.execPath),
    ...WINDOWS_NPM_CLI_SEGMENTS,
  );
  if (fs.existsSync(execSibling)) {
    debugLogger.debug(
      `Resolved Windows npm-cli.js alongside process.execPath: ${execSibling}`,
    );
    return execSibling;
  }

  debugLogger.debug('Resolved Windows npm-cli.js: <not found>');
  return null;
}

/**
 * Probes the NPM version and returns structured failure diagnostics so callers
 * like `/doctor` can distinguish not-found (`ENOENT`), timeout (`ETIMEDOUT`),
 * Windows `npm-cli.js` resolution failure, and other probe errors.
 */
export async function probeNpmVersion(): Promise<NpmVersionProbeResult> {
  const startedAt = Date.now();
  const direct = await probeVersion('npm');
  if (
    direct.version !== 'unknown' ||
    process.platform !== 'win32' ||
    (direct.errorCode !== 'ENOENT' && direct.errorCode !== 'EINVAL')
  ) {
    return direct;
  }
  const remainingTimeoutMs =
    VERSION_PROBE_TIMEOUT_MS - (Date.now() - startedAt);
  if (remainingTimeoutMs <= 0) {
    return { version: 'unknown', errorCode: 'ETIMEDOUT' };
  }
  const npmCliPath = resolveWindowsNpmCliPath();
  if (!npmCliPath) {
    return {
      version: 'unknown',
      errorCode: direct.errorCode,
      resolutionFailed: true,
    };
  }
  return probeVersion(
    process.execPath,
    [npmCliPath, '--version'],
    remainingTimeoutMs,
  );
}

/**
 * Gets the NPM version, handling cases where npm might not be available.
 * Returns 'unknown' if npm command fails, is not found, or exceeds the
 * version-probe timeout.
 */
export async function getNpmVersion(): Promise<string> {
  return (await probeNpmVersion()).version;
}

/**
 * Gets the Git version, handling cases where git might not be available.
 * Returns 'unknown' if git command fails, is not found, or exceeds the
 * version-probe timeout.
 */
export async function getGitVersion(): Promise<string> {
  return (await probeVersion('git')).version;
}
