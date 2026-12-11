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

/** A bare executable name resolves through PATH; a path resolves directly. */
function executableExists(command: string, workspaceCwd: string): boolean {
  if (command.includes('/') || command.includes('\\')) {
    return isExecutableFile(path.resolve(workspaceCwd, command));
  }
  const dirs = (process.env['PATH'] ?? '').split(path.delimiter);
  return dirs.some(
    (dir) => dir !== '' && isExecutableFile(path.join(dir, command)),
  );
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
const INTERPRETER_PREFIX_RE =
  /^\s*(?:bash|sh|zsh|dash|node|python3?|ruby|perl|pwsh|powershell)\s+/;
// Short flags that take no value across the interpreters above. Any other
// flag (inline code like -c/-e, stdin like -s, long flags, value-taking
// flags like bash -O / ruby -E / python -W) stops the probe: guessing which
// token after it is a script would flag healthy hooks such as `bash -c '…'`
// as broken. `-e` is deliberately absent: errexit for shells but inline code
// for node/perl/ruby; `-s` reads stdin for shells; `-O`/`-E` take a shopt
// name / encoding, so a following token is not a script path.
const BOOLEAN_FLAG_RE = /^-[uxnvB]+$/;
const COMMAND_TOKEN_RE = /"[^"]*"|'[^']+'|[^\s;|&]+/g;

/** Script paths a shell-form command references, best-effort and read-only. */
function referencedScripts(command: string): string[] {
  const scripts: string[] = [];
  const prefix = INTERPRETER_PREFIX_RE.exec(command);
  if (prefix) {
    COMMAND_TOKEN_RE.lastIndex = prefix[0].length;
    let token: RegExpExecArray | null;
    while ((token = COMMAND_TOKEN_RE.exec(command))) {
      const unquoted = token[0].replace(/^["']|["']$/g, '');
      if (unquoted.startsWith('-')) {
        if (BOOLEAN_FLAG_RE.test(unquoted)) continue;
        break;
      }
      if (unquoted) scripts.push(unquoted);
      break;
    }
  }
  const firstToken = command.trim().split(/\s+/)[0] ?? '';
  const unquoted = firstToken.replace(/^["']|["']$/g, '');
  if (
    SCRIPT_EXTENSIONS.test(unquoted) &&
    (unquoted.includes('/') || unquoted.includes('\\'))
  ) {
    scripts.push(unquoted);
  }
  return scripts;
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
  if (Array.isArray(config.args) || config.commandText !== undefined) {
    if (!command || !executableExists(command, workspaceCwd)) {
      return {
        status: 'broken',
        code: 'missing_executable',
        message: `executable not found: ${command || '(empty)'}`,
      };
    }
    return legacyWarning ?? { status: 'ok' };
  }

  for (const script of referencedScripts(command)) {
    if (!isFile(path.resolve(workspaceCwd, script))) {
      return {
        status: 'broken',
        code: 'missing_script',
        message: `script not found: ${script}`,
      };
    }
  }
  return legacyWarning ?? { status: 'ok' };
}
