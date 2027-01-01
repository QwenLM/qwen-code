/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

/**
 * OSC 7577 Program Resume Protocol encoder.
 *
 * Wire format:
 *   Register: ESC ] 7577 ; pid=<PID>:time=<UNIX_SEC>:argv=<B64_ARGS>[:cwd=<B64_CWD>]:mac=<SHA256_HEX> ST
 *   Clear:    ESC ] 7577 ; pid=<PID>:time=<UNIX_SEC>:clear=1:mac=<SHA256_HEX> ST
 *
 * Each argv element and cwd is UTF-8 encoded as standard base64 and MUST NOT
 * contain control characters (C0, DEL, C1). The MAC is plain SHA-256 over
 * `<body>:<token>` formatted as 64 lowercase hex characters.
 * Always terminated with ST (ESC \) to match OSC 7501.
 */

import { createHash } from 'node:crypto';
import { OSC, OSC_PREFIX, ST } from './osc.js';

export const OSC7577_TOKEN_ENV = 'OSC7577_TOKEN';

/** Protocol limits for argv and cwd reporting. */
export const PROGRAM_RESUME_MAX_ARGV = 64;
export const PROGRAM_RESUME_MAX_ARGV_BYTES = 2048;
export const PROGRAM_RESUME_MAX_CWD_BYTES = 2048;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/;

export interface FormatProgramResumeOptions {
  readonly argv: readonly string[];
  readonly token: string;
  readonly cwd?: string;
  readonly pid?: number;
  readonly time?: number;
}

export interface FormatClearProgramResumeOptions {
  readonly token: string;
  readonly pid?: number;
  readonly time?: number;
}

function sequence(body: string): string {
  return `${OSC_PREFIX}${OSC.PROGRAM_RESUME};${body}${ST}`;
}

function hasControlChars(text: string): boolean {
  return CONTROL_CHARS_RE.test(text);
}

function encodeBase64Utf8(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function resolvePid(pid?: number): number {
  return pid !== undefined && Number.isInteger(pid) && pid > 0
    ? pid
    : process.pid;
}

function resolveUnixTime(time?: number): number {
  return time !== undefined && Number.isFinite(time)
    ? Math.floor(time)
    : Math.floor(Date.now() / 1000);
}

/**
 * Computes the OSC 7577 MAC: lowercase hex SHA-256 of `<body>:<token>`.
 */
export function computeProgramResumeMac(body: string, token: string): string {
  return createHash('sha256').update(`${body}:${token}`, 'utf8').digest('hex');
}

/**
 * Encodes an OSC 7577 resume registration sequence.
 * Returns undefined if token or argv is invalid or exceeds protocol limits.
 */
export function formatProgramResume(
  options: FormatProgramResumeOptions,
): string | undefined {
  const { argv, token, cwd } = options;
  if (!token || argv.length === 0 || argv.length > PROGRAM_RESUME_MAX_ARGV) {
    return undefined;
  }
  if (!argv[0]) {
    return undefined;
  }

  const encodedArgs: string[] = [];
  for (const arg of argv) {
    if (hasControlChars(arg)) {
      return undefined;
    }
    encodedArgs.push(encodeBase64Utf8(arg));
  }

  const encodedArgv = encodedArgs.join(',');
  if (encodedArgv.length > PROGRAM_RESUME_MAX_ARGV_BYTES) {
    return undefined;
  }

  const pairs = [
    `pid=${resolvePid(options.pid)}`,
    `time=${resolveUnixTime(options.time)}`,
    `argv=${encodedArgv}`,
  ];

  if (cwd && !hasControlChars(cwd)) {
    const encodedCwd = encodeBase64Utf8(cwd);
    if (encodedCwd.length <= PROGRAM_RESUME_MAX_CWD_BYTES) {
      pairs.push(`cwd=${encodedCwd}`);
    }
  }

  const body = pairs.join(':');
  const mac = computeProgramResumeMac(body, token);
  return sequence(`${body}:mac=${mac}`);
}

/**
 * Encodes an OSC 7577 clear sequence (`clear=1`) for normal intentional exits.
 */
export function formatClearProgramResume(
  options: FormatClearProgramResumeOptions,
): string | undefined {
  const { token } = options;
  if (!token) {
    return undefined;
  }
  const body = `pid=${resolvePid(options.pid)}:time=${resolveUnixTime(options.time)}:clear=1`;
  const mac = computeProgramResumeMac(body, token);
  return sequence(`${body}:mac=${mac}`);
}
