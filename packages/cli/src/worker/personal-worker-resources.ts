/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';

const SAMPLE_INTERVAL_MS = 10_000;
// A long gap (disconnect, suspend) would turn the next percentage into an
// average of that whole window, so drop the baseline instead.
const CPU_BASELINE_MAX_GAP_MS = 30_000;

interface WorkerResources {
  arch: string;
  cpuCount?: number;
  cpuPercent?: number;
  totalMemoryBytes?: number;
  availableMemoryBytes?: number;
  singleRootFreeBytes?: number;
}

const inFlightDiskReads = new Map<string, Promise<number | undefined>>();
// Deduplication is per path, so sibling directories of one hung mount would
// still pin one thread each; cap the outstanding reads and report unknown
// beyond it.
const MAX_CONCURRENT_DISK_READS = 2;

// A slow mount must not hold up presence or directory replies.
async function bestEffort<T>(read: () => Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 150).unref();
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function readDiskFreeBytes(directory: string) {
  try {
    const { bavail, bsize } = await fs.statfs(directory);
    const bytes = bavail * bsize;
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

export function diskFreeBytes(directory: string) {
  // statfs cannot be cancelled. Sharing the in-flight read keeps a hung mount
  // from stacking one pooled thread per sample attempt.
  let pending = inFlightDiskReads.get(directory);
  if (!pending) {
    if (inFlightDiskReads.size >= MAX_CONCURRENT_DISK_READS) {
      return Promise.resolve(undefined);
    }
    const read = readDiskFreeBytes(directory).finally(() =>
      inFlightDiskReads.delete(directory),
    );
    // Each new timeout race would retain callbacks until statfs settles.
    pending = bestEffort(() => read);
    inFlightDiskReads.set(directory, pending);
  }
  return pending;
}

async function memory() {
  const total = os.totalmem();
  const limit = process.constrainedMemory?.() ?? 0;
  const totalMemoryBytes = limit > 0 ? Math.min(total, limit) : total;
  // Keep the static total even when the runtime cannot report free memory.
  let available = process.availableMemory?.();
  if (process.platform === 'linux') {
    const info = await bestEffort(() => fs.readFile('/proc/meminfo', 'utf8'));
    const kb = info?.match(/^MemAvailable:\s+(\d+) kB/m)?.[1];
    if (kb) {
      const host = Number(kb) * 1024;
      available = limit > 0 ? Math.min(host, available ?? host) : host;
    }
  }
  return {
    totalMemoryBytes,
    ...(available === undefined
      ? {}
      : { availableMemoryBytes: Math.min(totalMemoryBytes, available) }),
  };
}

export class WorkerResourceSampler {
  #previous?: { count: number; total: number; idle: number };
  #nextSample = 0;
  #sampledAt?: number;
  #root?: string;
  #cached?: Promise<WorkerResources>;

  sample(roots: readonly string[]) {
    // Wall clock, not performance.now(): the latter stops during suspend, so a
    // post-resume heartbeat would resend the pre-suspend snapshot.
    const now = Date.now();
    if (this.#sampledAt !== undefined && now < this.#sampledAt) {
      // A backward jump freezes a wall-clock cache while the gateway keeps
      // restamping receipts, so the snapshot would look live forever.
      this.#previous = undefined;
      this.#cached = undefined;
      this.#nextSample = 0;
    } else if (
      this.#sampledAt !== undefined &&
      now - this.#sampledAt > CPU_BASELINE_MAX_GAP_MS
    ) {
      this.#previous = undefined;
    }
    const root = roots.length === 1 ? roots[0] : undefined;
    if (!this.#cached || now >= this.#nextSample || root !== this.#root) {
      this.#nextSample = now + SAMPLE_INTERVAL_MS;
      this.#root = root;
      this.#cached = this.#collect(root, now);
    }
    return this.#cached;
  }

  async #collect(root: string | undefined, sampledAt: number) {
    // Compare against the real sample time: a cache hit must not push the gap
    // window forward.
    this.#sampledAt = sampledAt;
    const result: WorkerResources = { arch: process.arch };
    const previous = this.#previous;
    this.#previous = undefined;
    try {
      const cpus = os.cpus();
      if (cpus.length) {
        // Percent is host-wide CPU time, so the count must be host-wide too.
        result.cpuCount = cpus.length;
        let total = 0;
        let idle = 0;
        for (const { times } of cpus) {
          total += times.user + times.nice + times.sys + times.irq + times.idle;
          idle += times.idle;
        }
        if (previous?.count === cpus.length) {
          const elapsed = total - previous.total;
          const resting = idle - previous.idle;
          if (elapsed > 0 && resting >= 0 && resting <= elapsed) {
            result.cpuPercent = Math.round(100 * (1 - resting / elapsed));
          }
        }
        this.#previous = { count: cpus.length, total, idle };
      }
    } catch {
      // CPU time counters may be unavailable in restricted environments.
    }
    const [mem, singleRootFreeBytes] = await Promise.all([
      memory().catch(() => undefined),
      root ? diskFreeBytes(root) : undefined,
    ]);
    return { ...result, ...mem, singleRootFreeBytes };
  }
}
