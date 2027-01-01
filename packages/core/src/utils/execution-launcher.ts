/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { isAbsolute } from 'node:path';

// Capture once, before any individual tool can supply its own environment.
// Both CLI and Serve reject this key from settings and every dotenv scope.
const launcher = process.env['QWEN_CODE_EXECUTION_LAUNCHER'];

/**
 * The host owns the launcher binary, identity change and environment policy.
 * Keep the original argv intact, including empty strings. Never retry a failed
 * launch as the current user (including when PTY falls back to pipes).
 */
export function executionLaunch(command: string, args: readonly string[]) {
  if (launcher === undefined) return { command, args: [...args] };
  if (process.platform !== 'linux' || !isAbsolute(launcher)) {
    throw new Error(
      'QWEN_CODE_EXECUTION_LAUNCHER requires an absolute launcher path on Linux.',
    );
  }
  return { command: launcher, args: [command, ...args] };
}

export const executionLauncherEnabled = launcher !== undefined;
