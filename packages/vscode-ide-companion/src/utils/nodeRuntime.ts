/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { logger } from './logger.js';

/** Root `package.json` declares `engines.node` as `>=22.0.0`. */
const MIN_NODE_MAJOR = 22;
const PROBE_TIMEOUT_MS = 3_000;
/** Extra places to look when a GUI launch gives the extension a minimal PATH. */
const FALLBACK_NODE_PATHS = ['/usr/local/bin/node', '/usr/bin/node'];

let cachedNodeExecutable: string | undefined;

/**
 * Returns the Node executable the bundled CLI should run under.
 *
 * sharp's prebuilt Linux binaries are incompatible with Electron: the module
 * loads, then segfaults on a libuv worker thread as soon as an image is
 * processed, which kills the agent mid-turn (#19263). Under Electron on Linux
 * a system Node that satisfies the CLI's engine requirement is preferred, and
 * the host binary is used only when no suitable Node exists.
 */
export function getCliNodeExecutable(): string {
  cachedNodeExecutable ??= resolveCliNodeExecutable();
  return cachedNodeExecutable;
}

/** Test-only: forget the resolved runtime so the next call resolves again. */
export function resetCliNodeExecutableForTesting(): void {
  cachedNodeExecutable = undefined;
}

function resolveCliNodeExecutable(): string {
  if (process.platform !== 'linux' || !process.versions['electron']) {
    return process.execPath;
  }

  const hostExecutable = toRealPath(process.execPath);
  for (const candidate of nodeCandidates()) {
    const realPath = toRealPath(candidate);
    // Skips missing files and any alias of the Electron binary itself, which
    // would open an IDE window instead of printing a version.
    if (!realPath || realPath === hostExecutable) {
      continue;
    }
    const version = probeNodeVersion(candidate);
    if (version && Number.parseInt(version, 10) >= MIN_NODE_MAJOR) {
      logger.log(
        `[runtime] Running the bundled CLI with ${candidate} (Node ${version})`,
      );
      return candidate;
    }
  }

  logger.warn(
    `[runtime] No system Node >= ${MIN_NODE_MAJOR} found; falling back to the Electron binary, where image processing can crash the agent (#19263).`,
  );
  return process.execPath;
}

function nodeCandidates(): string[] {
  const fromPath = (process.env['PATH'] ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, 'node'));
  return [...new Set([...fromPath, ...FALLBACK_NODE_PATHS])];
}

function probeNodeVersion(executable: string): string | undefined {
  try {
    const stdout = execFileSync(executable, ['--version'], {
      timeout: PROBE_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return /^v(\d+\.\d+\.\d+)/.exec(stdout.trim())?.[1];
  } catch {
    return undefined;
  }
}

function toRealPath(file: string): string | undefined {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}
