/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hooks management contract shared with the hooks-core PR (PR 1) and the
 * CLI TUI PR (PR 3): the stable `hookKey` algorithm and the read-only static
 * health check. Implemented here in the serve layer so the daemon management
 * API compiles and passes gates on its own; once PR 1 lands, these two
 * functions can delegate to the core exports without a wire change.
 */

import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import * as path from 'node:path';
import { EXEC_FORM_PROJECT_DIR_PLACEHOLDER } from '@qwen-code/qwen-code-core/utils/exec-hook-config.js';
import { isLegacyMillisecondHookTimeout } from '@qwen-code/qwen-code-core/hooks/hook-timeout.js';
import type { ServeHookHealthStatus } from '@qwen-code/acp-bridge/status';
import {
  computeHookKey,
  type HookContractConfig,
} from '@qwen-code/serve/support/runtime/hooks-key.js';

// The key contract is lifecycle-free and shared with the ACP child listing,
// so it lives in the serve package's support layer (#19476); re-exported here
// for the serve surface.
export { computeHookKey, type HookContractConfig };

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function executableExists(
  command: string,
  workspaceCwd: string,
  hasCustomPath = false,
): boolean {
  const direct = /[\\/]/.test(command);
  // Hook env is redacted. A bare name on a custom PATH cannot be ruled out.
  if (!direct && hasCustomPath) return true;
  const searchPath = process.env['PATH'] ?? '';
  if (process.platform === 'win32') {
    // Match resolveWindowsHookExecutable: exec form does not use cmd's
    // PATHEXT (.cmd/.bat) or implicitly search the untrusted workspace.
    const base = command.endsWith('.') ? command : command + '.';
    const names = [base + 'com', base + 'exe'];
    if (direct || /\..+/.test(command)) names.unshift(command);
    if (direct)
      return names.some((name) => isFile(path.resolve(workspaceCwd, name)));
    for (const [, entry] of searchPath.matchAll(
      /(?:^|;)((?:"[^"]*"|'[^']*')[^;]*|[^;]+)/g,
    )) {
      const dir = entry.replace(/^(['"])(.*)\1$/, '$2');
      if (
        dir &&
        names.some((name) => isFile(path.resolve(workspaceCwd, dir, name)))
      )
        return true;
    }
    return false;
  }
  if (direct) return isExecutableFile(path.resolve(workspaceCwd, command));
  return searchPath
    .split(path.delimiter)
    .some((dir) => isExecutableFile(path.resolve(workspaceCwd, dir, command)));
}

/**
 * Cross-platform path smell: a Windows drive/UNC path on POSIX, or a POSIX
 * absolute path on Windows. Deliberately conservative so shell escaping
 * backslashes are not flagged.
 */
function platformPathMismatch(command: string): boolean {
  if (process.platform === 'win32') return command.startsWith('/');
  return /^[A-Za-z]:[\\/]/.test(command) || command.startsWith('\\\\');
}

const SCRIPT_EXTENSIONS = /\.(?:sh|bash|zsh|js|mjs|cjs|py|rb|ps1)$/i;
// Anchored at the command start: an interpreter name mid-command (e.g.
// `echo node x.js`) is an argument, not a script invocation, and probing it
// would flag healthy hooks as broken.
const INTERPRETER_RE =
  /^(?:bash|sh|zsh|dash|node|python3?|ruby|perl|pwsh|powershell)(?:\.exe)?$/;
// Short flags that take no value across the interpreters above. Any other
// flag (inline code like -c/-e, stdin like -s, long flags, value-taking
// flags like bash -O / ruby -E / python -W) stops the probe: guessing which
// token after it is a script would flag healthy hooks such as `bash -c '…'`
// as broken. `-e` is deliberately absent: errexit for shells but inline code
// for node/perl/ruby; `-s` reads stdin for shells; `-O`/`-E` take a shopt
// name / encoding, so a following token is not a script path.
const BOOLEAN_FLAG_RE = /^-[uxnvB]+$/;

function interpreterScript(args: Iterable<unknown>): string | undefined {
  for (const arg of args) {
    if (typeof arg !== 'string') break;
    if (!arg.startsWith('-')) return arg;
    if (arg !== '--inspect' && !BOOLEAN_FLAG_RE.test(arg)) break;
  }
  return undefined;
}

const SHELL_PROJECT_DIR =
  /\$(?:\{(?:QWEN|CLAUDE|GEMINI)_PROJECT_DIR\}|(?:QWEN|CLAUDE|GEMINI)_PROJECT_DIR\b)/g;

/** Stop at shell syntax we cannot statically interpret, never skip past it. */
function* shellWords(command: string): Generator<string, void> {
  const words = /[ \t]*("[^"]*"|'[^']*'|[^\s"';|&<>]+)(?=\s|$|[;|&<>])/gy;
  for (const [, word] of command.matchAll(words)) {
    const value = word.replace(/^["']|["']$/g, '');
    if (
      !value ||
      /^[~#]/.test(value) ||
      /[`*?[%()]/.test(value) ||
      (process.platform !== 'win32' && value.includes('\\'))
    )
      return;
    const literal = value.replace(SHELL_PROJECT_DIR, '');
    if (/[${}]/.test(literal) || (word.startsWith("'") && value.includes('$')))
      return;
    yield value;
  }
}

function shellScript(command: string): string | undefined {
  const words = shellWords(command.trimStart());
  const first = words.next().value;
  if (!first) return undefined;
  if (INTERPRETER_RE.test(path.basename(first)))
    return interpreterScript(words);
  return SCRIPT_EXTENSIONS.test(first) && /[\\/]/.test(first)
    ? first
    : undefined;
}

/**
 * Read-only static health. Never executes the hook. Command hooks are
 * probed for a missing executable/script, a cross-platform path, and a
 * legacy millisecond timeout; other types have no static check today.
 */
export function checkHookHealth(
  config: HookContractConfig,
  workspaceCwd: string,
): ServeHookHealthStatus {
  if (config.type !== 'command') return { status: 'ok' };
  const command = typeof config.command === 'string' ? config.command : '';
  const legacyWarning: ServeHookHealthStatus | undefined =
    typeof config.timeout === 'number' &&
    isLegacyMillisecondHookTimeout(config.timeout)
      ? {
          status: 'warning',
          code: 'legacy_ms_timeout',
          message: `timeout ${config.timeout} is read as legacy milliseconds; hook timeouts are seconds`,
        }
      : undefined;

  if (platformPathMismatch(command)) {
    return {
      status: 'broken',
      code: 'platform_path_mismatch',
      message: `command path looks like it targets another platform: ${command}`,
    };
  }

  // The serve wire redacts exec-form args, so commandText (emitted only for
  // exec form) marks it there; settings-side callers still pass args.
  const exec = Array.isArray(config.args) || config.commandText !== undefined;
  let script: string | undefined;
  if (exec) {
    const executable = command.replace(
      EXEC_FORM_PROJECT_DIR_PLACEHOLDER,
      () => workspaceCwd,
    );
    if (
      !executable ||
      !executableExists(executable, workspaceCwd, config.hasCustomPath)
    ) {
      return {
        status: 'broken',
        code: 'missing_executable',
        message: `executable not found: ${command || '(empty)'}`,
      };
    }
    if (
      Array.isArray(config.args) &&
      INTERPRETER_RE.test(path.basename(executable))
    ) {
      script = interpreterScript(config.args);
    }
  } else {
    script = shellScript(command);
  }

  if (script) {
    const expanded = script.replace(
      exec ? EXEC_FORM_PROJECT_DIR_PLACEHOLDER : SHELL_PROJECT_DIR,
      () => workspaceCwd,
    );
    if (!isFile(path.resolve(workspaceCwd, expanded))) {
      return {
        status: 'broken',
        code: 'missing_script',
        message: `script not found: ${script}`,
      };
    }
  }
  return legacyWarning ?? { status: 'ok' };
}
