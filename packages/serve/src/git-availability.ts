/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync } from 'node:child_process';

let cached: boolean | undefined;
let inFlight: Promise<boolean> | undefined;
let generation = 0;

/**
 * Starts a non-blocking probe of the daemon host's `git` binary once and
 * caches the result for both async callers and synchronous fallbacks.
 */
export function primeGitAvailability(): Promise<boolean> {
  if (cached !== undefined) return Promise.resolve(cached);
  if (inFlight !== undefined) return inFlight;
  const runGeneration = generation;
  inFlight = new Promise<boolean>((resolve) => {
    execFile(
      'git',
      ['--version'],
      { timeout: 3000, windowsHide: true },
      (error) => {
        const available = error === null;
        if (generation === runGeneration) {
          cached = available;
          inFlight = undefined;
        }
        resolve(available);
      },
    );
  });
  return inFlight;
}

export function getGitAvailability(): Promise<boolean> {
  return primeGitAvailability();
}

/**
 * Probes the daemon host's `git` binary once. Sandboxed or minimal hosts may
 * not ship one, and the Web Shell must hide cloning rather than offer an
 * affordance that always fails.
 */
export function isGitAvailable(): boolean {
  if (cached !== undefined) return cached;
  try {
    execFileSync('git', ['--version'], {
      stdio: 'ignore',
      timeout: 3000,
      windowsHide: true,
    });
    cached = true;
  } catch {
    cached = false;
  }
  return cached;
}

export function resetGitAvailabilityForTesting(): void {
  generation += 1;
  cached = undefined;
  inFlight = undefined;
}
