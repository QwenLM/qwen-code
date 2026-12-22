/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeStderrLineSafe } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { HostedSuspensionStats } from './hosted-harness-session/session-state.js';

export const HOSTED_HARNESS_HEALTH_FILE_ENV = 'QWEN_HOSTED_HARNESS_HEALTH_FILE';
export const HOSTED_HARNESS_HEALTH_FILENAME = 'hosted-harness-health.json';
export const HOSTED_HARNESS_HEALTH_FORMAT = 'qwen-hosted-harness-health/1';

export type HostedHarnessHealthState = 'ACCEPTING' | 'QUIESCING' | 'DRAINED';
export type HostedHarnessPollHealth =
  | 'starting'
  | 'ok'
  | 'refused'
  | 'failed'
  | 'stalled';

export interface HostedHarnessHealthRecord {
  readonly format: typeof HOSTED_HARNESS_HEALTH_FORMAT;
  readonly pid: number;
  readonly instanceId: string;
  readonly bootId: string;
  readonly state: HostedHarnessHealthState;
  readonly pollStatus: HostedHarnessPollHealth;
  readonly startedAt: number;
  readonly lastPollAt: number | null;
  readonly updatedAt: number;
  readonly suspension?: HostedSuspensionStats;
}

export function resolveHostedHarnessHealthFile(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env[HOSTED_HARNESS_HEALTH_FILE_ENV]?.trim();
  if (configured) return configured;
  const runtimeDir = env['QWEN_RUNTIME_DIR']?.trim();
  return path.join(runtimeDir || os.tmpdir(), HOSTED_HARNESS_HEALTH_FILENAME);
}

/**
 * Atomically maintains the listener-less Hosted Harness health status file
 * consumed by Kubernetes startup/liveness/readiness probes and local fixtures.
 */
export class HostedHarnessHealthReporter {
  private readonly startedAt: number;
  private pollStatus: HostedHarnessPollHealth = 'starting';
  private lastPollAt: number | null = null;
  private dirCreated = false;
  private reportedError = false;
  private removed = false;

  constructor(
    readonly filePath: string,
    private readonly instanceId: string,
    private readonly bootId: string,
    private readonly readState: () => HostedHarnessHealthState,
    private readonly now: () => number = () => Date.now(),
    private readonly readSuspension?: () => HostedSuspensionStats,
  ) {
    this.startedAt = this.now();
  }

  record(
    pollStatus?: HostedHarnessPollHealth,
    options?: { readonly polled?: boolean },
  ): HostedHarnessHealthRecord {
    const timestamp = this.now();
    if (pollStatus !== undefined) {
      this.pollStatus = pollStatus;
    }
    if (options?.polled) {
      this.lastPollAt = timestamp;
    }
    const record: HostedHarnessHealthRecord = {
      format: HOSTED_HARNESS_HEALTH_FORMAT,
      pid: process.pid,
      instanceId: this.instanceId,
      bootId: this.bootId,
      state: this.readState(),
      pollStatus: this.pollStatus,
      startedAt: this.startedAt,
      lastPollAt: this.lastPollAt,
      updatedAt: timestamp,
      ...(this.readSuspension ? { suspension: this.readSuspension() } : {}),
    };
    if (this.removed) return record;
    this.writeAtomic(record);
    return record;
  }

  remove(): void {
    this.removed = true;
    try {
      rmSync(this.filePath, { force: true });
    } catch {
      // Best-effort cleanup on shutdown.
    }
  }

  private writeAtomic(record: HostedHarnessHealthRecord): void {
    const tmpPath = `${this.filePath}.tmp.${process.pid}`;
    try {
      if (!this.dirCreated) {
        mkdirSync(path.dirname(this.filePath), { recursive: true });
        this.dirCreated = true;
      }
      writeFileSync(tmpPath, `${JSON.stringify(record)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(tmpPath, this.filePath);
      this.reportedError = false;
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore temp-file cleanup failure.
      }
      if (!this.reportedError) {
        this.reportedError = true;
        writeStderrLineSafe(
          `qwen serve: could not write Hosted Harness health file ${this.filePath}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
}
