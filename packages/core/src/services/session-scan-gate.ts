/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';

import { createDebugLogger } from '../utils/debugLogger.js';
import { getRetryDelayMs } from '../utils/retryPolicy.js';

// Same tag as the scanners so one debug log stream carries the whole story.
const debugLogger = createDebugLogger('SESSION_SCANNER');

const SCAN_TRANSIENT_FAILURE_THRESHOLD = 2;
const SCAN_TRANSIENT_COOLDOWN_MS = 60_000;
const SCAN_TRANSIENT_COOLDOWN_MAX_MS = 15 * 60_000;
const MAX_TRANSIENT_FAILURE_ENTRIES = 256;

interface TransientFailureState {
  consecutiveFailures: number;
  cooldownUntil: number;
  probeOwner?: symbol;
}

const transientFailureStates = new Map<string, TransientFailureState>();
let generationCounter = 0;
let evictedGenerationFloor = 0;
const keyGenerations = new Map<string, number>();

function recordGeneration(mapKey: string): void {
  const gen = ++generationCounter;
  if (keyGenerations.has(mapKey)) {
    keyGenerations.delete(mapKey);
  } else if (keyGenerations.size >= MAX_TRANSIENT_FAILURE_ENTRIES) {
    const oldest = keyGenerations.entries().next().value;
    if (oldest !== undefined) {
      keyGenerations.delete(oldest[0]);
      evictedGenerationFloor = Math.max(evictedGenerationFloor, oldest[1]);
    }
  }
  keyGenerations.set(mapKey, gen);
}

function currentGeneration(
  key: string,
  binary: string,
  subcommand: string,
): number {
  return Math.max(
    evictedGenerationFloor,
    keyGenerations.get(`k\0${key}`) ?? 0,
    keyGenerations.get(`b\0${binary}\0`) ?? 0,
    keyGenerations.get(`s\0${binary}\0${subcommand}\0`) ?? 0,
  );
}

function stateKey(
  binary: string,
  subcommand: string,
  targetDir: string,
): string {
  return `${binary}\0${subcommand}\0${targetDir ? path.resolve(targetDir) : ''}`;
}

function cooldownMsFor(consecutiveFailures: number): number {
  return getRetryDelayMs({
    attempt: consecutiveFailures - SCAN_TRANSIENT_FAILURE_THRESHOLD + 1,
    initialDelayMs: SCAN_TRANSIENT_COOLDOWN_MS,
    maxDelayMs: SCAN_TRANSIENT_COOLDOWN_MAX_MS,
  });
}

function setState(key: string, state: TransientFailureState): void {
  if (
    !transientFailureStates.has(key) &&
    transientFailureStates.size >= MAX_TRANSIENT_FAILURE_ENTRIES
  ) {
    const now = Date.now();
    for (const [k, entry] of transientFailureStates) {
      if (
        entry.probeOwner === undefined &&
        entry.cooldownUntil > 0 &&
        entry.cooldownUntil <= now
      ) {
        transientFailureStates.delete(k);
        if (transientFailureStates.size < MAX_TRANSIENT_FAILURE_ENTRIES) break;
      }
    }
    if (transientFailureStates.size >= MAX_TRANSIENT_FAILURE_ENTRIES) {
      for (const [k, entry] of transientFailureStates) {
        if (entry.probeOwner === undefined && entry.cooldownUntil === 0) {
          transientFailureStates.delete(k);
          break;
        }
      }
    }
    if (transientFailureStates.size >= MAX_TRANSIENT_FAILURE_ENTRIES) {
      for (const [k, entry] of transientFailureStates) {
        if (entry.probeOwner === undefined) {
          transientFailureStates.delete(k);
          break;
        }
      }
    }
    // Hard cap: when every slot is held by an in-flight probe, evict the oldest
    // entry unconditionally so the map stays bounded; its stale probe token
    // will safely no-op on settle/release.
    if (transientFailureStates.size >= MAX_TRANSIENT_FAILURE_ENTRIES) {
      const oldestKey = transientFailureStates.keys().next().value;
      if (oldestKey !== undefined) {
        transientFailureStates.delete(oldestKey);
      }
    }
  }
  transientFailureStates.set(key, state);
}

/**
 * Drops keys for a binary that has just been retired. Pass `subcommand` when a
 * subcommand-scoped helper retires so sibling subcommands keep their cooldowns.
 */
export function clearSessionScanGateForBinary(
  binary: string,
  subcommand?: string,
): void {
  const prefix =
    subcommand !== undefined ? `${binary}\0${subcommand}\0` : `${binary}\0`;
  for (const key of transientFailureStates.keys()) {
    if (key.startsWith(prefix)) {
      transientFailureStates.delete(key);
    }
  }
  recordGeneration(subcommand !== undefined ? `s\0${prefix}` : `b\0${prefix}`);
}

export function resetSessionScanGateForTesting(): void {
  transientFailureStates.clear();
  keyGenerations.clear();
  generationCounter = 0;
  evictedGenerationFloor = 0;
}

export type SessionScanOutcome =
  | 'healthy'
  | 'transient'
  | 'sigkill-empty'
  | 'unclassified';

export interface SessionScanAttempt {
  /**
   * True when this attempt is a post-cooldown recovery probe. The caller must
   * answer from its fallback immediately and let the scan finish detached.
   */
  readonly background: boolean;
  /** `detail` is a short, path-free cause (errno, signal, exit code). */
  settle(outcome: SessionScanOutcome, detail?: string): void;
  /** Releases probe ownership without recording a result (abort, sync throw). */
  release(): void;
}

/**
 * Decides whether a scan may run, and hands back the handle that settles it.
 *
 * Returns `undefined` when the caller must fall back without spawning: either a
 * cooldown is still active or a recovery probe is already in flight.
 */
export function admitSessionScan(
  binary: string,
  subcommand: string,
  targetDir: string,
): SessionScanAttempt | undefined {
  const key = stateKey(binary, subcommand, targetDir);
  const existing = transientFailureStates.get(key);
  const observedGeneration = generationCounter;
  let probeToken: symbol | undefined;

  if (existing) {
    const now = Date.now();
    if (existing.probeOwner !== undefined || existing.cooldownUntil > now) {
      debugLogger.debug(
        `session-scan cooldown short-circuit (${subcommand} ${targetDir}, ${existing.probeOwner !== undefined ? 'probe in flight' : `${existing.cooldownUntil - now}ms remaining`})`,
      );
      return undefined;
    }
    if (existing.cooldownUntil > 0) {
      probeToken = Symbol('scan-probe');
      existing.probeOwner = probeToken;
    }
  }

  let settled = false;
  const clearProbeOwner = (): void => {
    if (probeToken === undefined) return;
    const current = transientFailureStates.get(key);
    if (current?.probeOwner === probeToken) {
      current.probeOwner = undefined;
    }
  };

  const release = (): void => {
    settled = true;
    clearProbeOwner();
  };

  const settle = (outcome: SessionScanOutcome, detail?: string): void => {
    if (settled) return;
    settled = true;
    const cause = detail ? ` (${detail})` : '';
    if (outcome === 'healthy') {
      const cur = transientFailureStates.get(key);
      if (probeToken !== undefined) {
        if (cur?.probeOwner === probeToken) {
          transientFailureStates.delete(key);
          debugLogger.debug(
            `session-scan cooldown cleared (${subcommand} ${targetDir}) after healthy probe`,
          );
        }
      } else if (
        cur !== undefined &&
        cur.probeOwner === undefined &&
        cur.cooldownUntil === 0 &&
        currentGeneration(key, binary, subcommand) <= observedGeneration
      ) {
        transientFailureStates.delete(key);
      }
      return;
    }

    if (outcome === 'transient' || outcome === 'sigkill-empty') {
      const cur = transientFailureStates.get(key);
      // Probes must still own their slot; foreground attempts must still match
      // the generation watermark they observed, so a concurrent wave or a stale
      // pre-cooldown/pre-clear call cannot skip rungs or resurrect cleared state.
      if (
        probeToken !== undefined
          ? cur?.probeOwner !== probeToken
          : currentGeneration(key, binary, subcommand) > observedGeneration ||
            (cur !== undefined &&
              (cur.probeOwner !== undefined || cur.cooldownUntil > 0))
      ) {
        return;
      }
      clearProbeOwner();
      const latest = transientFailureStates.get(key);
      if (outcome === 'sigkill-empty') {
        const previousFailures = latest?.consecutiveFailures ?? 0;
        // Empty-output SIGKILL is owned by the binary-wide 5-minute retirement
        // window, not the exponential ladder: keep prior ladder credit intact
        // while arming only the 60s base cooldown once at threshold so the next
        // kill still lands inside the 5-minute streak window.
        const consecutiveFailures =
          previousFailures >= SCAN_TRANSIENT_FAILURE_THRESHOLD
            ? previousFailures
            : previousFailures + 1;
        const shouldCooldown =
          consecutiveFailures >= SCAN_TRANSIENT_FAILURE_THRESHOLD;
        setState(key, {
          consecutiveFailures,
          cooldownUntil: shouldCooldown
            ? Date.now() + SCAN_TRANSIENT_COOLDOWN_MS
            : (latest?.cooldownUntil ?? 0),
        });
        if (shouldCooldown) {
          recordGeneration(`k\0${key}`);
          debugLogger.debug(
            `session-scan cooldown armed for ${SCAN_TRANSIENT_COOLDOWN_MS}ms (${subcommand} ${targetDir}) after empty-output SIGKILL (base cooldown, ladder preserved)${cause}`,
          );
        }
        return;
      }
      const consecutiveFailures = (latest?.consecutiveFailures ?? 0) + 1;
      const shouldCooldown =
        consecutiveFailures >= SCAN_TRANSIENT_FAILURE_THRESHOLD;
      const cooldownMs = shouldCooldown
        ? cooldownMsFor(consecutiveFailures)
        : 0;
      setState(key, {
        consecutiveFailures,
        cooldownUntil: shouldCooldown
          ? Date.now() + cooldownMs
          : (latest?.cooldownUntil ?? 0),
      });
      if (shouldCooldown) {
        recordGeneration(`k\0${key}`);
        debugLogger.debug(
          `session-scan cooldown armed for ${cooldownMs}ms (${subcommand} ${targetDir}) after ${consecutiveFailures} consecutive transient failures${cause}`,
        );
      }
      return;
    }

    // An unclassified exit only re-arms when this attempt was the recovery
    // probe; an ordinary call must not arm a cooldown on an unknown exit code.
    if (probeToken === undefined) return;
    const owner = transientFailureStates.get(key);
    // Require exact ownership (not just absence of another owner) so a probe
    // whose key was cleared or replaced cannot resurrect a cooldown.
    if (owner?.probeOwner !== probeToken) {
      return;
    }
    clearProbeOwner();
    const latest = transientFailureStates.get(key);
    // Climb the ladder here too: a helper that keeps failing with an unknown
    // exit must back off like any other repeated failure, not retry forever at
    // the first rung.
    const consecutiveFailures = Math.max(
      (latest?.consecutiveFailures ?? 0) + 1,
      SCAN_TRANSIENT_FAILURE_THRESHOLD,
    );
    const cooldownMs = cooldownMsFor(consecutiveFailures);
    setState(key, {
      consecutiveFailures,
      cooldownUntil: Date.now() + cooldownMs,
    });
    recordGeneration(`k\0${key}`);
    debugLogger.debug(
      `session-scan cooldown re-armed for ${cooldownMs}ms (${subcommand} ${targetDir}) after unclassified probe failure${cause}`,
    );
  };

  return { background: probeToken !== undefined, settle, release };
}
