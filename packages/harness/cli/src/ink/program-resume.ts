/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { writeSync } from 'node:fs';
import { BRAND_FIXED_ENV_PREFIX } from '@qwen-code/core';
import { hasUnknownOscPrintingBug } from './program-status.js';
import {
  formatClearProgramResume,
  formatProgramResume,
  OSC7577_TOKEN_ENV,
} from './termio/programResume.js';

export const ENV_PROGRAM_RESUME = `${BRAND_FIXED_ENV_PREFIX}PROGRAM_RESUME`;

/**
 * OSC 7577 process-level state.
 *
 * Terminals supporting OSC 7577 inject a per-PTY secret into `OSC7577_TOKEN`.
 * We capture it into module-private memory at startup and immediately delete
 * it from `process.env` so child processes (shell tools, MCP servers, hooks)
 * cannot inherit it and forge resume commands.
 */
let capturedToken: string | undefined;
let reported = false;
const transcriptPersistedListeners = new Set<() => void>();

/**
 * Captures `OSC7577_TOKEN` into private memory and scrubs it from `env`.
 * Safe to call multiple times: the first non-empty token wins, while any
 * lingering env value is always removed.
 */
export function captureProgramResumeToken(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[OSC7577_TOKEN_ENV];
  if (OSC7577_TOKEN_ENV in env) {
    delete env[OSC7577_TOKEN_ENV];
  }
  if (!capturedToken && typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      capturedToken = trimmed;
    }
  }
  return capturedToken !== undefined;
}

export function isProgramResumeEnabled(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout?.isTTY),
): boolean {
  if (!capturedToken) return false;
  if (env[ENV_PROGRAM_RESUME] === '0') return false;
  if (!isTTY) return false;
  if (hasUnknownOscPrintingBug(env)) return false;
  return true;
}

export function buildProgramResumeSequence(options: {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly pid?: number;
  readonly time?: number;
}): string | undefined {
  if (!capturedToken) return undefined;
  return formatProgramResume({
    argv: options.argv,
    cwd: options.cwd,
    pid: options.pid,
    time: options.time,
    token: capturedToken,
  });
}

export function markProgramResumeReported(value: boolean): void {
  reported = value;
}

/**
 * Subscribes to first-turn transcript persistence notifications so active
 * sessions upgrade from bare `[BRAND_CLI_BIN]` to `--resume <sessionId>` as
 * soon as the transcript file is materialized on disk.
 */
export function subscribeProgramResumeTranscriptPersisted(
  listener: () => void,
): () => void {
  transcriptPersistedListeners.add(listener);
  return () => {
    transcriptPersistedListeners.delete(listener);
  };
}

export function notifyProgramResumeTranscriptPersisted(): void {
  if (transcriptPersistedListeners.size === 0) return;
  for (const listener of [...transcriptPersistedListeners]) {
    listener();
  }
}

/**
 * Synchronously writes an OSC 7577 `clear=1` sequence during an intentional
 * user quit (`exitReason === 'user_quit'`).
 *
 * Must NOT be called on SIGTERM, SIGHUP, TTY loss, or crashes so the host
 * terminal retains the last reported resume command across restarts.
 */
export function clearProgramResumeOnUserQuit(
  write?: (sequence: string) => void,
): boolean {
  const token = capturedToken;
  const wasReported = reported;
  // Disarm immediately so pending async checks or React renders during
  // shutdown can never emit a late registration after `user_quit` begins.
  capturedToken = undefined;
  reported = false;
  transcriptPersistedListeners.clear();
  if (!wasReported || !token) return false;
  const seq = formatClearProgramResume({ token });
  if (!seq) return false;

  if (write) {
    write(seq);
    return true;
  }

  if (!process.stdout?.isTTY) {
    return false;
  }

  /* eslint-disable custom-rules/no-sync-fs -- process exiting; async writes would be dropped */
  try {
    writeSync(1, seq);
    return true;
  } catch {
    return false;
  }
  /* eslint-enable custom-rules/no-sync-fs */
}

export function resetProgramResumeForTesting(): void {
  capturedToken = undefined;
  reported = false;
  transcriptPersistedListeners.clear();
}
