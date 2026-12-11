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
import { isLegacyMillisecondHookTimeout } from '@qwen-code/qwen-code-core/hooks/hook-timeout.js';

// Mirrors the core hooks change's health probe verbatim so all three
// surfaces report one hook identically; once that change lands this module
// becomes a re-export of its core export.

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

/** Interpreters whose first absolute-path argument is treated as a script. */
const SCRIPT_INTERPRETERS = new Set([
  'bash',
  'sh',
  'zsh',
  'node',
  'python',
  'python3',
]);

const OK: HookHealthStatus = { status: 'ok' };

export function inspectHookHealth(config: HookConfig): HookHealthStatus {
  if (config.type !== HookType.Command) return OK;

  const pathProblem = inspectCommandPaths(config);
  if (pathProblem) return pathProblem;

  if (
    typeof config.timeout === 'number' &&
    isLegacyMillisecondHookTimeout(config.timeout)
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
  const args = Array.isArray(config.args) ? config.args : undefined;
  const text = args ? [command, ...args].join(' ') : command;

  // macOS-style paths synced or injected onto another platform are the
  // signature failure this diagnosis exists for; report them before the
  // existence probes, which would only see the symptom (missing file).
  if (
    process.platform !== 'darwin' &&
    (text.includes('/Users/') || text.includes('.app/Contents/'))
  ) {
    return {
      status: 'broken',
      code: 'platform_path_mismatch',
      message: `Command references a macOS-style path on ${process.platform}: ${command}`,
    };
  }

  if (args) {
    // Exec form: the command itself is the executable.
    if (path.isAbsolute(command) && !existsSync(command)) {
      return {
        status: 'broken',
        code: 'missing_executable',
        message: `Executable not found: ${command}`,
      };
    }
    const script = args.find((arg) => path.isAbsolute(arg));
    if (script && isInterpreter(command) && !existsSync(script)) {
      return {
        status: 'broken',
        code: 'missing_script',
        message: `Script not found: ${script}`,
      };
    }
    return undefined;
  }

  // Shell form: probe the leading executable and interpreter script
  // references anywhere in the command line (`cd x && bash /abs/script.sh`).
  const tokens = shellTokens(command);
  const first = tokens[0];
  if (first && path.isAbsolute(first) && !existsSync(first)) {
    return {
      status: 'broken',
      code: 'missing_executable',
      message: `Executable not found: ${first}`,
    };
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i];
    const next = tokens[i + 1];
    if (isInterpreter(token) && path.isAbsolute(next) && !existsSync(next)) {
      return {
        status: 'broken',
        code: 'missing_script',
        message: `Script not found: ${next}`,
      };
    }
  }
  return undefined;
}

function isInterpreter(token: string): boolean {
  return SCRIPT_INTERPRETERS.has(path.basename(token));
}

/**
 * Whitespace split honoring single and double quotes, so a quoted absolute
 * script path (`bash "/abs/path with spaces/script.sh"`) is probed as one
 * path. Empty quoted arguments carry no path and are dropped.
 */
function shellTokens(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: string | undefined;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}
