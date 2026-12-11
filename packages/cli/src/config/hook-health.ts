/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  CommandHookConfig,
  HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { isLegacyMillisecondHookTimeout } from '@qwen-code/qwen-code-core/hooks/hook-timeout.js';

/**
 * Read-only static health of one hook. Shared contract with the core and
 * daemon/Web Shell hooks management changes: the same codes and the same
 * severity ladder, so all three surfaces report one hook identically.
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

const INTERPRETERS: ReadonlySet<string> = new Set([
  'bash',
  'sh',
  'zsh',
  'node',
  'python',
  'python3',
]);

/** Quoted runs stay one token, so a script path with spaces survives. */
const TOKEN_PATTERN = /"([^"]*)"|'([^']*)'|(\S+)/g;

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  for (const match of command.matchAll(TOKEN_PATTERN)) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return tokens.filter((token) => token !== '');
}

function isMacOsOnlyPath(candidate: string): boolean {
  return (
    candidate.startsWith('/Users/') || candidate.includes('.app/Contents/')
  );
}

function isRunnableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The executable a command hook spawns, and the script an interpreter
 * invocation runs. Only absolute paths are probed: a bare name is resolved
 * through PATH at run time, which a static read cannot decide.
 */
function commandHookPaths(config: CommandHookConfig): {
  executable?: string;
  script?: string;
} {
  if (Array.isArray(config.args)) {
    return { executable: config.command };
  }
  const tokens = tokenizeCommand(config.command);
  const executable = tokens[0];
  if (executable === undefined) return {};
  if (!INTERPRETERS.has(path.basename(executable))) return { executable };
  return {
    executable,
    script: tokens.slice(1).find((token) => token.startsWith('/')),
  };
}

/**
 * Probes one hook without running anything: it stats paths and reads the
 * configured timeout, never spawns a process and never issues a request.
 *
 * The platform is a parameter so the darwin arm is reachable on a Linux test
 * runner.
 */
export function inspectHookHealth(
  config: HookConfig,
  platform: NodeJS.Platform = process.platform,
): HookHealthStatus {
  if (config.type !== HookType.Command) {
    return { status: 'ok' };
  }

  const { executable, script } = commandHookPaths(config);
  const macOsPath = [executable, script].find(
    (candidate): candidate is string =>
      candidate !== undefined && isMacOsOnlyPath(candidate),
  );

  // A macOS path that is absent here can never run, so it is broken rather
  // than a warning: `disable --broken` has to catch the reported case.
  if (
    macOsPath !== undefined &&
    platform !== 'darwin' &&
    !fs.existsSync(macOsPath)
  ) {
    return {
      status: 'broken',
      code: 'platform_path_mismatch',
      message: `"${macOsPath}" is a macOS path that does not exist on ${platform}.`,
    };
  }

  if (executable?.startsWith('/') && !isRunnableFile(executable)) {
    return {
      status: 'broken',
      code: 'missing_executable',
      message: `Executable "${executable}" is missing or not executable.`,
    };
  }

  if (script !== undefined && !fs.existsSync(script)) {
    return {
      status: 'broken',
      code: 'missing_script',
      message: `Script "${script}" does not exist.`,
    };
  }

  if (macOsPath !== undefined && platform !== 'darwin') {
    return {
      status: 'warning',
      code: 'platform_path_mismatch',
      message: `"${macOsPath}" is a macOS path; this session runs on ${platform}.`,
    };
  }

  if (
    typeof config.timeout === 'number' &&
    isLegacyMillisecondHookTimeout(config.timeout)
  ) {
    return {
      status: 'warning',
      code: 'legacy_ms_timeout',
      message: `timeout ${config.timeout} is read as milliseconds, not seconds. Set it to ${config.timeout / 1000} to keep this delay.`,
    };
  }

  return { status: 'ok' };
}
