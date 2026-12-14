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
/**
 * One sweep of `PATH` candidates must not block the shared extension host for
 * the sum of every probe's timeout: several unresponsive wrappers each burn
 * `PROBE_TIMEOUT_MS` (#19329). The budget stays above one probe so a single
 * slow `--version` still fits.
 */
const PROBE_BUDGET_MS = 6_000;
/** Extra places to look when a GUI launch gives the extension a minimal PATH. */
const FALLBACK_NODE_PATHS = ['/usr/local/bin/node', '/usr/bin/node'];

const cachedNodeExecutables = new Map<string, string>();

/**
 * Returns the Node executable the bundled CLI should run under.
 *
 * sharp's prebuilt Linux binaries are incompatible with Electron: the module
 * loads, then segfaults on a libuv worker thread as soon as an image is
 * processed, which kills the agent mid-turn (#19263). Under Electron on Linux
 * a system Node that satisfies the CLI's engine requirement is preferred, and
 * the host binary is used only when no suitable Node exists.
 */
export function getCliNodeExecutable(cwd: string): string {
  if (process.platform !== 'linux' || !process.versions['electron']) {
    return process.execPath;
  }

  // Version-manager shims can choose a different Node for each workspace.
  const cached = cachedNodeExecutables.get(cwd);
  // Re-resolve if a cached Node was uninstalled mid-session.
  if (cached !== undefined && toRealPath(cached)) {
    return cached;
  }
  const executable = resolveCliNodeExecutable(cwd);
  cachedNodeExecutables.set(cwd, executable);
  return executable;
}

/** Test-only: forget the resolved runtime so the next call resolves again. */
export function resetCliNodeExecutableForTesting(): void {
  cachedNodeExecutables.clear();
}

function resolveCliNodeExecutable(cwd: string): string {
  const hostExecutable = toRealPath(process.execPath);
  const deadline = Date.now() + PROBE_BUDGET_MS;
  let budgetExhausted = false;
  const probed = new Set<string>();
  for (const candidate of nodeCandidates()) {
    const realPath = toRealPath(candidate);
    // Skips missing files and any alias of the Electron binary itself, which
    // would open an IDE window instead of printing a version.
    if (!realPath || realPath === hostExecutable) {
      continue;
    }
    // A merged-/usr distro exposes one node through several candidate strings
    // (e.g. `/bin/node` and `/usr/bin/node`); probing the same file twice can
    // burn the whole budget and skip a healthy Node later in PATH.
    if (probed.has(realPath)) {
      continue;
    }

    // The hard-coded fallbacks are trusted absolute paths, not PATH wrappers,
    // so they are always probed (each bounded by the per-probe timeout) even
    // after the aggregate PATH budget is spent. Otherwise a GUI launch with a
    // minimal PATH would skip them and fall back to the Electron binary the
    // resolver exists to avoid (#19263).
    let timeoutMs: number;
    if (FALLBACK_NODE_PATHS.includes(candidate)) {
      timeoutMs = PROBE_TIMEOUT_MS;
    } else {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        budgetExhausted = true;
        continue;
      }
      timeoutMs = Math.min(PROBE_TIMEOUT_MS, remaining);
    }

    // A full-timeout probe is conclusive whether it answered or not; a clipped
    // one only when it answered. A clipped probe that timed out must not
    // suppress the fallback's full-timeout retry for the same file on a
    // merged-/usr distro.
    const version = probeNodeVersion(candidate, cwd, timeoutMs);
    if (timeoutMs === PROBE_TIMEOUT_MS || version !== undefined) {
      probed.add(realPath);
    }
    if (version && Number.parseInt(version, 10) >= MIN_NODE_MAJOR) {
      // Return the absolute path that was validated, not the raw candidate:
      // a relative PATH entry would otherwise reach the spawn sites and be
      // resolved against the workspace cwd instead of the host cwd.
      logger.log(
        `[runtime] Running the bundled CLI with ${realPath} (Node ${version})`,
      );
      return realPath;
    }
  }

  logger.warn(
    budgetExhausted
      ? `[runtime] Node probe budget (${PROBE_BUDGET_MS}ms) exhausted before the PATH sweep finished; falling back to the Electron binary, where image processing can crash the agent (#19263).`
      : `[runtime] No system Node >= ${MIN_NODE_MAJOR} found; falling back to the Electron binary, where image processing can crash the agent (#19263).`,
  );
  return process.execPath;
}

function nodeCandidates(): string[] {
  const fromPath = (process.env['PATH'] ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, 'node'))
    // A relative entry (e.g. `.`) would produce a bare `node` that the spawn
    // sites resolve against the workspace, not the validated host-cwd file.
    .filter((file) => path.isAbsolute(file));
  return [...new Set([...fromPath, ...FALLBACK_NODE_PATHS])];
}

function probeNodeVersion(
  executable: string,
  cwd: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): string | undefined {
  try {
    const stdout = execFileSync(executable, ['--version'], {
      cwd,
      timeout: timeoutMs,
      // SIGTERM can be trapped, so the default would let a stubborn wrapper
      // hang the extension host past the timeout.
      killSignal: 'SIGKILL',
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
