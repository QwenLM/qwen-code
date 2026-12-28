/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** How long a stopped group gets to exit before it is killed. */
const LEFTOVER_KILL_DELAY_MS = 200;

/**
 * Stops what an exited command left running in its process group, and tells
 * whether there was anything. SIGTERM first, so a part that holds a lock can
 * release it, then SIGKILL for what is left. Pids are handed out in sequence,
 * so the group's id is not reused within that time. A part that moved to its
 * own group or session (`setsid`, GNU `timeout`) is out of reach, and Windows
 * has no group to signal.
 */
export function stopLeftovers(pgid: number): boolean {
  if (process.platform === 'win32') return false;
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch {
    return false; // Gone already.
  }
  stoppingGroups.add(pgid);
  if (stoppingGroups.size === 1) process.once('exit', killStoppingGroups);
  setTimeout(() => {
    if (!stoppingGroups.delete(pgid)) return;
    if (stoppingGroups.size === 0) {
      process.removeListener('exit', killStoppingGroups);
    }
    killGroup(pgid);
  }, LEFTOVER_KILL_DELAY_MS).unref();
  return true;
}

/** Groups sent SIGTERM whose SIGKILL is still due. */
const stoppingGroups = new Set<number>();

/** A process that exits first (a headless run ending with its last gate)
 * sends the SIGKILLs still due, or a part that ignored SIGTERM outlives it. */
function killStoppingGroups(): void {
  for (const pgid of stoppingGroups) killGroup(pgid);
  stoppingGroups.clear();
}

function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, 0);
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // Gone.
  }
}
