/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { envReferencePattern } from '../utils/envVarResolver.js';
import { describeHookTimeout } from './hook-timeout.js';
import {
  EXEC_FORM_PROJECT_DIR_PLACEHOLDER,
  HookType,
  type CommandHookConfig,
  type HookConfig,
} from './types.js';

export type HookHealthLevel = 'ok' | 'warning' | 'broken';

export type HookHealthCode =
  | 'missing_executable'
  | 'missing_script'
  | 'platform_path_mismatch'
  | 'legacy_ms_timeout';

/**
 * Read-only local health diagnosis of a configured hook. Never executes the
 * hook and never writes: the probes are filesystem existence checks and text
 * inspection only, so a listing can render them without side effects.
 */
export interface HookHealthStatus {
  status: HookHealthLevel;
  code?: HookHealthCode;
  message?: string;
}

const SCRIPT_INTERPRETERS = new Set([
  'bash',
  'sh',
  'zsh',
  'node',
  'python',
  'python3',
]);

// Positively known no-argument / fixed-arity flags per interpreter. Any other
// flag fails closed (returns no script) so unknown value-taking flags such as
// `bash --init-file <rc>` are never misread as the script path.
const SHELL_NO_ARG_SHORT_FLAGS = /^[+-][aefhmnuvxlp]+$/;
const SHELL_NO_ARG_LONG_FLAGS = new Set([
  '--noprofile',
  '--norc',
  '--posix',
  '--login',
  '--restricted',
  '--verbose',
]);
const PYTHON_NO_ARG_SHORT_FLAGS = /^-[BEIOsSuvqP]+$/;
const NODE_NO_ARG_FLAGS = new Set([
  '--experimental-strip-types',
  '--no-warnings',
  '--enable-source-maps',
  '--trace-warnings',
  '--preserve-symlinks',
  '--expose-gc',
  '--no-deprecation',
]);

const ENV_NO_ARG_FLAGS = new Set([
  '-i',
  '--ignore-environment',
  '-0',
  '--null',
  '-v',
  '--debug',
]);
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir']);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Static, read-only health check for a configured hook. Never executes the
 * hook or makes network calls. Non-command hooks always report `{ status: 'ok' }`.
 */
export function inspectHookHealth(config: HookConfig): HookHealthStatus {
  if (config.type !== HookType.Command) {
    return { status: 'ok' };
  }

  const command = config.command;
  const args = Array.isArray(config.args)
    ? config.args.filter((arg): arg is string => typeof arg === 'string')
    : undefined;
  const text = formatCommandText(command, args);

  const pathProblem =
    args !== undefined
      ? inspectExecForm(config, args, text)
      : inspectShellForm(command, text);
  if (pathProblem) {
    return pathProblem;
  }

  const timeoutProblem = inspectTimeout(config);
  if (timeoutProblem) {
    return timeoutProblem;
  }

  return { status: 'ok' };
}

function formatCommandText(command: string, args?: string[]): string {
  return args && args.length > 0 ? `${command} ${args.join(' ')}` : command;
}

function inspectExecForm(
  config: CommandHookConfig,
  args: string[],
  text: string,
): HookHealthStatus | undefined {
  const command = config.command;
  const platformProblem = inspectInvocationPlatformPaths(command, args, text);
  if (platformProblem) {
    return platformProblem;
  }
  return inspectInvocationMissingPaths(command, args, config);
}

function inspectShellForm(
  command: string,
  text: string,
): HookHealthStatus | undefined {
  if (hasUnsupportedShellConstruct(command)) {
    return undefined;
  }
  const segments = shellCommandSegments(command);
  if (!segments) {
    return undefined;
  }

  for (const segment of segments) {
    const split = splitSegmentHead(segment);
    if (!split) continue;
    const platformProblem = inspectInvocationPlatformPaths(
      split.head,
      split.rest,
      text,
    );
    if (platformProblem) {
      return platformProblem;
    }
  }

  for (const segment of segments) {
    const split = splitSegmentHead(segment);
    if (!split) continue;
    const missingProblem = inspectInvocationMissingPaths(
      split.head,
      split.rest,
    );
    if (missingProblem) {
      return missingProblem;
    }
  }
  return undefined;
}

function splitSegmentHead(
  segment: string[],
): { head: string; rest: string[] } | undefined {
  const headIndex = segment.findIndex(
    (token) => !ENV_ASSIGNMENT_RE.test(token),
  );
  if (headIndex === -1) return undefined;
  return {
    head: segment[headIndex],
    rest: segment.slice(headIndex + 1),
  };
}

function inspectInvocationPlatformPaths(
  head: string,
  rest: string[],
  text: string,
): HookHealthStatus | undefined {
  const headPlatform = platformPathProblem(head, text);
  if (headPlatform) {
    return headPlatform;
  }
  const unwrapped = unwrapEnvCommand(head, rest);
  if (!unwrapped) {
    return undefined;
  }
  if (unwrapped.executable !== head) {
    const unwrappedPlatform = platformPathProblem(unwrapped.executable, text);
    if (unwrappedPlatform) {
      return unwrappedPlatform;
    }
  }
  const script = findInterpreterScriptArg(unwrapped.executable, unwrapped.args);
  if (script) {
    const scriptPlatform = platformPathProblem(script, text);
    if (scriptPlatform) {
      return scriptPlatform;
    }
  }
  return undefined;
}

function inspectInvocationMissingPaths(
  head: string,
  rest: string[],
  exec?: CommandHookConfig,
): HookHealthStatus | undefined {
  const unwrapped = unwrapEnvCommand(head, rest);
  // An interpreter or env wrapper can consume leading arguments. Only use
  // display metadata when it identifies a unique matching argument.
  const canProbe = (token: string): boolean => {
    if (!exec)
      return isProbeableAbsolutePath(token) && !hasShellGlobOrBrace(token);
    if (!token.includes('$')) return isProbeableAbsolutePath(token);
    if (token === head)
      return isProbeableAbsolutePath(token, exec.commandForDisplay);
    const index = rest.indexOf(token);
    const split = unwrapped?.split;
    if (split && split.words.includes(token)) {
      // The same path outside -S may have a different original spelling.
      // Match the word inside the split argument before looking at the rest.
      const raw = exec.argsForDisplay?.[split.index];
      if (!raw || raw.replace(/\$\$/g, '$') !== rest[split.index]) return false;
      const words = shellCommandSegments(raw)?.[0];
      const word = split.words.indexOf(token);
      return (
        word === split.words.lastIndexOf(token) &&
        isProbeableAbsolutePath(token, words?.[word])
      );
    }
    return (
      index >= 0 &&
      index === rest.lastIndexOf(token) &&
      isProbeableAbsolutePath(token, exec.argsForDisplay?.[index])
    );
  };

  if (canProbe(head) && !existsSync(head)) {
    return {
      status: 'broken',
      code: 'missing_executable',
      message: `Executable not found: ${head}`,
    };
  }
  if (!unwrapped) {
    return undefined;
  }
  if (
    unwrapped.executable !== head &&
    canProbe(unwrapped.executable) &&
    !existsSync(unwrapped.executable)
  ) {
    return {
      status: 'broken',
      code: 'missing_executable',
      message: `Executable not found: ${unwrapped.executable}`,
    };
  }
  const script = findInterpreterScriptArg(unwrapped.executable, unwrapped.args);
  if (script && canProbe(script) && !existsSync(script)) {
    return {
      status: 'broken',
      code: 'missing_script',
      message: `Script not found: ${script}`,
    };
  }
  return undefined;
}

function platformPathProblem(
  candidate: string,
  text: string,
): HookHealthStatus | undefined {
  if (!hasMacPlatformPath(candidate)) {
    return undefined;
  }
  return {
    status: 'broken',
    code: 'platform_path_mismatch',
    message: `Hook references a macOS path on ${process.platform}: ${text}`,
  };
}

function hasMacPlatformPath(candidate: string): boolean {
  if (process.platform === 'darwin') {
    return false;
  }
  if (!candidate || candidate.includes('$') || candidate.includes('`')) {
    return false;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(candidate)) {
    return false;
  }
  // Windows drive paths such as `C:/Users/...` are native Windows paths, not macOS.
  if (/^[A-Za-z]:[\\/]/.test(candidate)) {
    return false;
  }
  return (
    candidate.startsWith('/Users/') ||
    candidate === '/Users' ||
    (candidate.startsWith('/') && candidate.includes('.app/Contents/'))
  );
}

function hasUnsupportedShellConstruct(command: string): boolean {
  return (
    command.includes('<<') ||
    command.includes('$(') ||
    command.includes('`') ||
    command.includes('<(') ||
    command.includes('>(')
  );
}

function hasShellGlobOrBrace(command: string): boolean {
  return /[*?[\]{}]/.test(command);
}

function inspectTimeout(
  config: CommandHookConfig,
): HookHealthStatus | undefined {
  const described = describeHookTimeout(HookType.Command, config.timeout);
  if (described.source !== 'legacy-milliseconds') {
    return undefined;
  }
  return {
    status: 'warning',
    code: 'legacy_ms_timeout',
    message: `Timeout ${described.timeoutMs} looks like milliseconds; command hook timeouts are in seconds.`,
  };
}

// Only use the raw spelling as evidence about the actual invocation.
// Display metadata must never become a filesystem path to probe.
export function hasLiteralHookDollars(token: string, raw?: string): boolean {
  return (
    typeof raw === 'string' &&
    raw.includes('$$') &&
    !raw.replace(/\$\$/g, '').match(envReferencePattern(false)) &&
    raw.replace(/\$\$/g, '$') === token
  );
}

function isProbeableAbsolutePath(token: string, raw?: string): boolean {
  if (!token || token.includes('`')) return false;
  // Project-directory substitutions still happen at execution.
  if (
    token.includes('$') &&
    (!hasLiteralHookDollars(token, raw) ||
      token.match(EXEC_FORM_PROJECT_DIR_PLACEHOLDER))
  )
    return false;
  if (path.isAbsolute(token)) {
    return true;
  }
  return process.platform === 'win32' && path.win32.isAbsolute(token);
}

function commandBasename(token: string): string {
  const normalized = token.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const base = slash === -1 ? normalized : normalized.slice(slash + 1);
  return base.toLowerCase().replace(/\.exe$/, '');
}

/**
 * Unwrap `env [options] [VAR=VAL ...] <command> [args...]`, including `-S`.
 * Returns `undefined` (fail closed) on unrecognized flags or malformed `-S`.
 */
function unwrapEnvCommand(
  executable: string,
  args: string[],
):
  | {
      executable: string;
      args: string[];
      split?: { index: number; words: string[] };
    }
  | undefined {
  if (commandBasename(executable) !== 'env') {
    return { executable, args };
  }
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--') {
      i++;
      break;
    }
    if (arg === '-S' || arg === '--split-string') {
      const splitSpec = args[i + 1];
      if (!splitSpec || hasUnsupportedShellConstruct(splitSpec)) {
        return undefined;
      }
      const splitSegments = shellCommandSegments(splitSpec);
      if (!splitSegments || splitSegments.length !== 1) {
        return undefined;
      }
      const split = splitSegmentHead(splitSegments[0]);
      if (!split) {
        return undefined;
      }
      return {
        executable: split.head,
        args: [...split.rest, ...args.slice(i + 2)],
        split: { index: i + 1, words: splitSegments[0] },
      };
    }
    if (ENV_NO_ARG_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (ENV_VALUE_FLAGS.has(arg)) {
      if (i + 1 >= args.length) {
        return undefined;
      }
      i += 2;
      continue;
    }
    if (arg.startsWith('--unset=') || arg.startsWith('--chdir=')) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) {
      return undefined;
    }
    if (ENV_ASSIGNMENT_RE.test(arg)) {
      i++;
      continue;
    }
    break;
  }
  if (i >= args.length) {
    return undefined;
  }
  return { executable: args[i], args: args.slice(i + 1) };
}

/**
 * Returns the script-path argument for a known script interpreter, failing
 * closed (`undefined`) on any unrecognized flag.
 */
function findInterpreterScriptArg(
  executable: string,
  args: string[],
): string | undefined {
  const base = commandBasename(executable);
  if (!SCRIPT_INTERPRETERS.has(base)) {
    return undefined;
  }
  const isShell = base === 'bash' || base === 'sh' || base === 'zsh';
  const isPython = base === 'python' || base === 'python3';

  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (afterDoubleDash) {
      return arg;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!arg.startsWith('-') && !(isShell && arg.startsWith('+'))) {
      return arg;
    }
    if (isShell) {
      if (arg === '-o' || arg === '+o') {
        if (i + 1 >= args.length) {
          return undefined;
        }
        i++;
        continue;
      }
      if (
        SHELL_NO_ARG_SHORT_FLAGS.test(arg) ||
        SHELL_NO_ARG_LONG_FLAGS.has(arg)
      ) {
        continue;
      }
      return undefined;
    }
    if (isPython) {
      if (PYTHON_NO_ARG_SHORT_FLAGS.test(arg)) {
        continue;
      }
      return undefined;
    }
    if (NODE_NO_ARG_FLAGS.has(arg)) {
      continue;
    }
    return undefined;
  }
  return undefined;
}

type ShellToken =
  | { kind: 'word'; value: string }
  | { kind: 'sep' }
  | { kind: 'redir' };

/**
 * Splits a shell command line into simple command segments (`;` / `&&` / `||`
 * / `|` / newline), dropping redirection targets. Returns `undefined` (fail
 * closed) on unclosed quotes or malformed/dangling redirections.
 */
function shellCommandSegments(command: string): string[][] | undefined {
  const tokens = tokenizeShell(command);
  if (!tokens) {
    return undefined;
  }
  const segments: string[][] = [];
  let current: string[] = [];
  let expectRedirTarget = false;
  for (const token of tokens) {
    if (token.kind === 'sep') {
      if (expectRedirTarget) {
        return undefined;
      }
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      continue;
    }
    if (token.kind === 'redir') {
      if (expectRedirTarget) {
        return undefined;
      }
      expectRedirTarget = true;
      continue;
    }
    if (expectRedirTarget) {
      expectRedirTarget = false;
      continue;
    }
    current.push(token.value);
  }
  if (expectRedirTarget) {
    return undefined;
  }
  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

function tokenizeShell(command: string): ShellToken[] | undefined {
  const tokens: ShellToken[] = [];
  let current = '';
  let hasQuote = false;
  let quote: '"' | "'" | undefined;

  const flush = () => {
    if (current.length > 0 || hasQuote) {
      tokens.push({ kind: 'word', value: current });
      current = '';
      hasQuote = false;
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      } else if (
        ch === '\\' &&
        quote === '"' &&
        i + 1 < command.length &&
        process.platform !== 'win32'
      ) {
        if (command[i + 1] === '\n') {
          i++;
        } else {
          current += command[++i];
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasQuote = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length && process.platform !== 'win32') {
      if (command[i + 1] === '\n') {
        i++;
      } else {
        current += command[++i];
      }
      continue;
    }
    if (ch === '#' && current.length === 0 && !hasQuote) {
      while (i < command.length && command[i] !== '\n') {
        i++;
      }
      if (i < command.length && command[i] === '\n') {
        tokens.push({ kind: 'sep' });
      }
      continue;
    }
    if (ch === '\n' || ch === ';') {
      flush();
      tokens.push({ kind: 'sep' });
      continue;
    }
    if (ch === '&' && command[i + 1] === '>') {
      flush();
      i++;
      if (command[i + 1] === '>') {
        i++;
      }
      tokens.push({ kind: 'redir' });
      continue;
    }
    if (ch === '|' || ch === '&') {
      flush();
      if (command[i + 1] === ch) {
        i++;
      }
      tokens.push({ kind: 'sep' });
      continue;
    }
    if (ch === '>' || ch === '<') {
      if (command[i + 1] === '(') {
        return undefined;
      }
      if (ch === '<' && command[i + 1] === '<') {
        return undefined;
      }
      // Drop unquoted fd number immediately preceding a redirection (`2>/dev/null`).
      if (!hasQuote && /^\d+$/.test(current)) {
        current = '';
      } else {
        flush();
      }
      if (command[i + 1] === ch || (ch === '<' && command[i + 1] === '>')) {
        i++;
        tokens.push({ kind: 'redir' });
      } else if (command[i + 1] === '&') {
        i++;
        const afterAmp = command[i + 1];
        if (afterAmp && /[\d-]/.test(afterAmp)) {
          while (i + 1 < command.length && /[\d-]/.test(command[i + 1])) {
            i++;
          }
        } else {
          tokens.push({ kind: 'redir' });
        }
      } else {
        tokens.push({ kind: 'redir' });
      }
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
  }
  if (quote) {
    return undefined;
  }
  flush();
  return tokens;
}
