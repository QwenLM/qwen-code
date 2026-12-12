/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  CommandHookConfig,
  HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { describeHookTimeout } from '@qwen-code/qwen-code-core/hooks/hook-timeout.js';

/**
 * Read-only local health diagnosis of a configured hook. Never executes the
 * hook and never writes: the probes are filesystem existence checks and text
 * inspection only, so a listing can render them without side effects.
 */
export interface HookHealthStatus {
  status: 'ok' | 'warning' | 'broken';
  code?:
    | 'missing_executable'
    | 'missing_script'
    | 'platform_path_mismatch'
    | 'legacy_ms_timeout';
  message?: string;
}

/** Interpreters whose first non-flag absolute-path argument is a script. */
const SCRIPT_INTERPRETERS = new Set([
  'bash',
  'sh',
  'zsh',
  'node',
  'python',
  'python3',
]);

/**
 * Interpreter flags that switch the invocation from "run a script file" to
 * inline code or module execution, so later positional args are not script
 * paths.
 */
const INLINE_CODE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  bash: new Set(['-c']),
  sh: new Set(['-c']),
  zsh: new Set(['-c']),
  node: new Set(['-e', '--eval', '-p', '--print']),
  python: new Set(['-c', '-m']),
  python3: new Set(['-c', '-m']),
};

/**
 * Interpreter flags that consume the next argument as their own value rather
 * than a script path (so `bash -o errexit /abs/script.sh` probes the script,
 * not `errexit`).
 */
const VALUE_TAKING_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  bash: new Set(['-o', '+o']),
  sh: new Set(['-o', '+o']),
  zsh: new Set(['-o', '+o']),
  node: new Set(['-r', '--require', '--import', '--loader', '--conditions']),
  python: new Set(['-W', '-X']),
  python3: new Set(['-W', '-X']),
};

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Matches a macOS `/Users/...` path token without false-positiving on URLs
 * (`https://example.com/Users/me`) or POSIX-slash Windows drive paths
 * (`C:/Users/alice/...`).
 */
const MACOS_USERS_PATH_RE = /(?:^|[\s"'(;|&])\/Users\//;
const MACOS_APP_CONTENTS_PATH_RE =
  /^\/.+\.app\/Contents\/|(?:^|[\s"'(;|&])\/[^\s]*\.app\/Contents\//;

const OK: HookHealthStatus = { status: 'ok' };

function hasUncertainShellSyntax(text: string): boolean {
  if (/<<-?\s*['"]?[A-Za-z_][\w-]*/.test(text)) return true;
  if (text.includes('$(') || text.includes('`')) return true;
  return ['*', '?', '[', ']', '{', '}'].some((token) => text.includes(token));
}

export function inspectHookHealth(config: HookConfig): HookHealthStatus {
  if (config.type !== HookType.Command) return OK;

  const pathProblem = inspectCommandPaths(config);
  if (pathProblem) return pathProblem;

  // Match the runner's timeout reading, including numeric string values.
  if (
    describeHookTimeout(HookType.Command, config.timeout).source ===
    'legacy-milliseconds'
  ) {
    return {
      status: 'warning',
      code: 'legacy_ms_timeout',
      message:
        `Timeout ${config.timeout} is interpreted as legacy milliseconds; ` +
        'use seconds (for example 10) for new configurations.',
    };
  }
  return OK;
}

function inspectCommandPaths(
  config: CommandHookConfig,
): HookHealthStatus | undefined {
  const command = typeof config.command === 'string' ? config.command : '';
  const args = Array.isArray(config.args)
    ? config.args.filter((arg): arg is string => typeof arg === 'string')
    : undefined;
  const text = args ? [command, ...args].join(' ') : command;

  if (args) {
    // Exec form: arguments are passed directly to execFile without shell
    // expansion, so glob/brace characters in args do not make the executable
    // or script path uncertain.
    const platformProblem = platformPathProblem(command, text);
    if (platformProblem) return platformProblem;
    if (isProbeableAbsolutePath(command) && !existsSync(command)) {
      return {
        status: 'broken',
        code: 'missing_executable',
        message: `Executable not found: ${command}`,
      };
    }
    const unwrapped = unwrapEnvCommand(command, args);
    const unwrappedPlatformProblem = platformPathProblem(
      unwrapped.executable,
      text,
    );
    if (unwrappedPlatformProblem) return unwrappedPlatformProblem;
    if (
      unwrapped.executable !== command &&
      isProbeableAbsolutePath(unwrapped.executable) &&
      !existsSync(unwrapped.executable)
    ) {
      return {
        status: 'broken',
        code: 'missing_executable',
        message: `Executable not found: ${unwrapped.executable}`,
      };
    }
    const script = findInterpreterScriptArg(
      unwrapped.executable,
      unwrapped.args,
    );
    if (script) {
      const scriptPlatformProblem = platformPathProblem(script, text);
      if (scriptPlatformProblem) return scriptPlatformProblem;
      if (!existsSync(script)) {
        return {
          status: 'broken',
          code: 'missing_script',
          message: `Script not found: ${script}`,
        };
      }
    }
    for (const arg of unwrapped.args) {
      const argPlatformProblem = platformPathProblem(arg, text);
      if (argPlatformProblem) return argPlatformProblem;
    }
    return undefined;
  }

  // Shell form: globs, heredocs and command substitutions require runtime
  // expansion we cannot evaluate safely and read-only.
  if (hasUncertainShellSyntax(command)) return undefined;

  // Split into unquoted command segments (stripping shell operators like `;`,
  // `&&`, `||`, `|`, and redirection targets) so a healthy
  // `bash /tmp/real.sh; echo ok` is never misread as `/tmp/real.sh;`.
  const segments = shellCommandSegments(command);
  for (const segment of segments) {
    let idx = 0;
    while (idx < segment.length && ENV_ASSIGNMENT_RE.test(segment[idx])) {
      idx++;
    }
    const head = segment[idx];
    if (!head) continue;
    const platformProblem = platformPathProblem(head, text);
    if (platformProblem) return platformProblem;
    if (isProbeableAbsolutePath(head) && !existsSync(head)) {
      return {
        status: 'broken',
        code: 'missing_executable',
        message: `Executable not found: ${head}`,
      };
    }
    const unwrapped = unwrapEnvCommand(head, segment.slice(idx + 1));
    const unwrappedPlatformProblem = platformPathProblem(
      unwrapped.executable,
      text,
    );
    if (unwrappedPlatformProblem) return unwrappedPlatformProblem;
    if (
      unwrapped.executable !== head &&
      isProbeableAbsolutePath(unwrapped.executable) &&
      !existsSync(unwrapped.executable)
    ) {
      return {
        status: 'broken',
        code: 'missing_executable',
        message: `Executable not found: ${unwrapped.executable}`,
      };
    }
    const script = findInterpreterScriptArg(
      unwrapped.executable,
      unwrapped.args,
    );
    if (script) {
      const scriptPlatformProblem = platformPathProblem(script, text);
      if (scriptPlatformProblem) return scriptPlatformProblem;
      if (!existsSync(script)) {
        return {
          status: 'broken',
          code: 'missing_script',
          message: `Script not found: ${script}`,
        };
      }
    }
    for (const arg of unwrapped.args) {
      const argPlatformProblem = platformPathProblem(arg, text);
      if (argPlatformProblem) return argPlatformProblem;
    }
  }
  return undefined;
}

function platformPathProblem(
  candidate: string,
  text: string,
): HookHealthStatus | undefined {
  if (
    process.platform === 'darwin' ||
    (!MACOS_USERS_PATH_RE.test(candidate) &&
      !MACOS_APP_CONTENTS_PATH_RE.test(candidate))
  ) {
    return undefined;
  }
  return {
    status: 'broken',
    code: 'platform_path_mismatch',
    message: `Command references a macOS-style path on ${process.platform}: ${text}`,
  };
}

/**
 * Unwrap `/usr/bin/env [-S] [KEY=VAL ...] <cmd> <args...>` so hooks written as
 * `env bash /abs/script.sh` or `/usr/bin/env python3 /abs/script.py` probe the
 * underlying command and script.
 */
function unwrapEnvCommand(
  executable: string,
  args: readonly string[],
  allowSplit = true,
): { executable: string; args: readonly string[] } {
  if (path.basename(executable) !== 'env') return { executable, args };
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--') {
      i++;
      break;
    }
    if (allowSplit && (arg === '-S' || arg === '--split-string')) {
      const segments = shellCommandSegments(args[i + 1] ?? '');
      const splitTokens = [...(segments[0] ?? []), ...args.slice(i + 2)];
      if (splitTokens.length === 0) return { executable: '', args: [] };
      return unwrapEnvCommand('env', splitTokens, false);
    }
    if (arg === '-u' || arg === '-C' || arg === '--chdir') {
      i += 2;
      continue;
    }
    if (arg.startsWith('-') || ENV_ASSIGNMENT_RE.test(arg)) {
      i++;
      continue;
    }
    break;
  }
  if (i >= args.length) return { executable, args };
  return { executable: args[i], args: args.slice(i + 1) };
}

/**
 * Only probe literal absolute paths: unexpanded shell variables (`$VAR`,
 * `${VAR}`, `` `cmd` ``) and exec-form project-dir placeholders are resolved
 * at runtime, not on disk as literal text.
 */
function isProbeableAbsolutePath(candidate: string): boolean {
  if (!path.isAbsolute(candidate) && !path.win32.isAbsolute(candidate)) {
    return false;
  }
  if (candidate.includes('$') || candidate.includes('`')) {
    return false;
  }
  return true;
}

function findInterpreterScriptArg(
  executable: string,
  args: readonly string[],
): string | undefined {
  const interpreter = path.basename(executable);
  if (!SCRIPT_INTERPRETERS.has(interpreter)) return undefined;
  const inlineFlags = INLINE_CODE_FLAGS[interpreter];
  const valueFlags = VALUE_TAKING_FLAGS[interpreter];

  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!endOfOptions) {
      if (arg === '--') {
        endOfOptions = true;
        continue;
      }
      if (inlineFlags?.has(arg)) {
        return undefined;
      }
      if (
        arg.startsWith('--') &&
        [...(inlineFlags ?? [])].some(
          (flag) => flag.startsWith('--') && arg.startsWith(`${flag}=`),
        )
      ) {
        return undefined;
      }
      if (valueFlags?.has(arg)) {
        i++;
        continue;
      }
      if (arg.startsWith('-') && arg.length > 1) {
        // Combined short flags such as `-ec` (bash), `-pe` (node) or `-uc`
        // (python): if any bundled letter is an inline-code flag, the next
        // token is inline code, not a script file.
        if (
          !arg.startsWith('--') &&
          inlineFlags &&
          [...inlineFlags].some(
            (flag) =>
              flag.length === 2 &&
              flag.startsWith('-') &&
              arg.slice(1).includes(flag[1]!),
          )
        ) {
          return undefined;
        }
        continue;
      }
    }
    return isProbeableAbsolutePath(arg) ? arg : undefined;
  }
  return undefined;
}

type ShellToken =
  | { kind: 'word'; value: string }
  | { kind: 'sep' }
  | { kind: 'redir' };

/**
 * Split a shell command into per-command word lists, honoring single/double
 * quotes and backslash escapes outside single quotes. Unquoted separators
 * (`;`, `&&`, `||`, `|`, `&`, `(`, `)`, newlines) start a new command
 * segment, and redirection targets (`>`, `>>`, `<`, `2>`) are dropped so
 * they are never mistaken for executables or scripts.
 */
function shellCommandSegments(command: string): string[][] {
  const tokens = tokenizeShell(command);
  const segments: string[][] = [];
  let current: string[] = [];
  let skipNextWord = false;

  for (const token of tokens) {
    if (token.kind === 'sep') {
      skipNextWord = false;
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    } else if (token.kind === 'redir') {
      skipNextWord = true;
    } else if (skipNextWord) {
      skipNextWord = false;
    } else {
      current.push(token.value);
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let current = '';
  let quote: string | undefined;

  const flushWord = () => {
    if (current) {
      tokens.push({ kind: 'word', value: current });
      current = '';
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      } else if (
        quote === '"' &&
        ch === '\\' &&
        i + 1 < command.length &&
        '"\\$`'.includes(command[i + 1])
      ) {
        current += command[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (process.platform !== 'win32' && ch === '\\' && i + 1 < command.length) {
      current += command[++i];
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')') {
      flushWord();
      tokens.push({ kind: 'sep' });
      continue;
    }
    if (ch === '&' || ch === '|') {
      flushWord();
      if (command[i + 1] === ch) i++;
      tokens.push({ kind: 'sep' });
      continue;
    }
    if (ch === '>' || ch === '<') {
      // Drop leading fd digits (for example `2>` in `2>/dev/null`).
      if (/^\d+$/.test(current)) {
        current = '';
      } else {
        flushWord();
      }
      if (command[i + 1] === ch || command[i + 1] === '&') {
        i++;
        // `2>&1` has its target inline; do not eat the next command word.
        if (command[i] === '&' && /\d/.test(command[i + 1] ?? '')) {
          while (i + 1 < command.length && /\d/.test(command[i + 1])) i++;
          continue;
        }
      }
      tokens.push({ kind: 'redir' });
      continue;
    }
    if (/\s/.test(ch)) {
      flushWord();
      continue;
    }
    current += ch;
  }
  flushWord();
  return tokens;
}
