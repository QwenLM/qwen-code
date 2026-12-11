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

import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import * as path from 'node:path';
import { isLegacyMillisecondHookTimeout } from '@qwen-code/qwen-code-core/hooks/hook-timeout.js';
import type { ServeHookHealthStatus } from '@qwen-code/acp-bridge/status';

/** The config fields the key and health contract reads. */
export interface HookContractConfig {
  type: string;
  command?: unknown;
  args?: unknown;
  url?: unknown;
  prompt?: unknown;
  id?: unknown;
  name?: unknown;
  timeout?: unknown;
}

/**
 * Stable management key:
 * `v1:<eventName>:<matcher || '*'>:<sha256(canonicalJson).slice(0, 16)>`.
 * The canonical JSON is fixed by the shared contract; field order matters.
 */
export function computeHookKey(
  eventName: string,
  matcher: string | undefined,
  config: HookContractConfig,
): string {
  let canonical: string;
  switch (config.type) {
    case 'command':
      canonical = Array.isArray(config.args)
        ? JSON.stringify({
            type: 'command',
            command: config.command,
            args: config.args,
          })
        : JSON.stringify({ type: 'command', command: config.command });
      break;
    case 'http':
      canonical = JSON.stringify({ type: 'http', url: config.url });
      break;
    case 'prompt':
      canonical = JSON.stringify({ type: 'prompt', prompt: config.prompt });
      break;
    case 'function':
      canonical = JSON.stringify({
        type: 'function',
        id: config.id ?? config.name ?? 'unknown',
      });
      break;
    default:
      canonical = JSON.stringify({ type: config.type });
  }
  const digest = createHash('sha256').update(canonical).digest('hex');
  return `v1:${eventName}:${matcher || '*'}:${digest.slice(0, 16)}`;
}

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
// flags) stops the probe: guessing which token after it is a script would
// flag healthy hooks such as `bash -c '…'` as broken. `-e` is deliberately
// absent: errexit for shells but inline code for node/perl/ruby; `-s` reads
// stdin for shells, so a following token is not a script path.
const BOOLEAN_FLAG_RE = /^-[uxnvBEO]+$/;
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

  if (Array.isArray(config.args)) {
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
