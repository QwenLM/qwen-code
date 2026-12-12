/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { getConfigHomeDir } from '../utils/paths.js';
import { runLogger } from '../utils/runLogger.js';
import { getTelemetryProcessInstanceId } from '../utils/process-instance.js';

const MARKER_SCHEMA_VERSION = 2;
type MarkerSchemaVersion = 1 | typeof MARKER_SCHEMA_VERSION;
const MARKER_FILE_PREFIX = 'run-';
const MARKER_FILE_SUFFIX = '.json';
const MAX_PREVIOUS_MARKERS_PER_START = 32;
const DEFAULT_MARKER_CLEANUP_TIMEOUT_MS = 250;

interface AbnormalExitMarker {
  schema_version: MarkerSchemaVersion;
  process_instance_id: string;
  session_id?: string;
  pid: number;
  started_at: string;
  last_error_class?: string;
  last_error_location?: string;
  last_error_handling_stage?:
    | 'uncaught_exception_observed'
    | 'unhandled_rejection_observed';
  last_error_observed_at?: string;
}

export interface AbnormalExitErrorHint {
  errorClass: string;
  errorLocation: string;
  handlingStage: 'uncaught_exception_observed' | 'unhandled_rejection_observed';
}

export interface AbnormalExitTrackerOptions {
  markerDir?: string;
  processInstanceId?: string;
  pid?: number;
  now?: () => number;
  isProcessAlive?: (pid: number) => boolean;
  markerCleanupTimeoutMs?: number;
}

export class AbnormalExitTracker {
  private readonly markerDir: string;
  private readonly processInstanceId: string;
  private readonly pid: number;
  private readonly now: () => number;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly markerCleanupTimeoutMs: number;
  private currentMarkerPath?: string;
  private currentMarker?: AbnormalExitMarker;
  private lastErrorHint?: Pick<
    AbnormalExitMarker,
    | 'last_error_class'
    | 'last_error_location'
    | 'last_error_handling_stage'
    | 'last_error_observed_at'
  >;
  private markerSetup?: Promise<void>;
  private markerUpdate: Promise<void> = Promise.resolve();
  private previousMarkerScan?: Promise<void>;
  private isCompleting = false;

  constructor(options: AbnormalExitTrackerOptions = {}) {
    this.markerDir =
      options.markerDir ??
      path.join(getConfigHomeDir(), 'tmp', 'telemetry', 'active-runs');
    this.processInstanceId =
      options.processInstanceId ?? getTelemetryProcessInstanceId();
    this.pid = options.pid ?? process.pid;
    this.now = options.now ?? Date.now;
    this.isProcessAlive = options.isProcessAlive ?? isProcessAlive;
    this.markerCleanupTimeoutMs = Math.max(
      options.markerCleanupTimeoutMs ?? DEFAULT_MARKER_CLEANUP_TIMEOUT_MS,
      0,
    );
  }

  initialize(config: Config): void {
    if (this.markerSetup) return;

    // Marker I/O and stale-run discovery are diagnostics only. Schedule them in
    // the background so a slow or unavailable filesystem cannot delay startup.
    this.markerSetup = this.prepareCurrentMarker(config).catch((error) => {
      this.logInitializationFailure(error);
    });
    this.previousMarkerScan = this.markerSetup
      .then(async () => {
        if (this.isCompleting) return;
        await this.reportPreviousUncleanExits();
      })
      .catch((error) => {
        this.logInitializationFailure(error);
      });
    void this.previousMarkerScan;
  }

  recordErrorHint(params: AbnormalExitErrorHint): void {
    this.lastErrorHint = {
      last_error_class: params.errorClass.slice(0, 128),
      last_error_location: params.errorLocation.slice(0, 128),
      last_error_handling_stage: params.handlingStage,
      last_error_observed_at: new Date(this.now()).toISOString(),
    };
    const markerSetup = this.markerSetup;
    if (!markerSetup) return;
    this.markerUpdate = this.markerUpdate
      .then(() => markerSetup)
      .then(() => this.persistLastErrorHint())
      .catch((error) => this.logMarkerUpdateFailure(error));
  }

  async complete(): Promise<void> {
    this.isCompleting = true;

    // Bound even local marker I/O so diagnostics cannot indefinitely delay an
    // exit path that calls runExitCleanup() without its outer timeout wrapper.
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timeoutId = setTimeout(
        () => resolve('timeout'),
        this.markerCleanupTimeoutMs,
      );
      timeoutId.unref?.();
    });
    const cleanup = this.removeCurrentMarker().then(() => 'completed' as const);

    try {
      const result = await Promise.race([cleanup, timeout]);
      if (result === 'timeout') {
        runLogger.debug(
          `[telemetry] Abnormal-exit marker cleanup exceeded ${this.markerCleanupTimeoutMs}ms; continuing shutdown`,
        );
      }
    } catch (error) {
      runLogger.debug(
        '[telemetry] Failed to complete abnormal-exit marker cleanup:',
        error instanceof Error ? error.message : error,
      );
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  private async removeCurrentMarker(): Promise<void> {
    // Only wait for this process' marker write. The potentially slower
    // previous-run scan is deliberately excluded from the shutdown path.
    await this.markerSetup?.catch(() => {});
    await this.markerUpdate.catch(() => {});
    const markerPath = this.currentMarkerPath;
    this.currentMarkerPath = undefined;
    this.currentMarker = undefined;
    if (!markerPath) return;

    await fs.unlink(markerPath).catch((error) => {
      if (getErrorCode(error) !== 'ENOENT') {
        runLogger.debug(
          '[telemetry] Failed to remove abnormal-exit marker:',
          error instanceof Error ? error.message : error,
        );
      }
    });
  }

  private async prepareCurrentMarker(config: Config): Promise<void> {
    await fs.mkdir(this.markerDir, { recursive: true, mode: 0o700 });
    if (this.isCompleting) return;
    await this.writeCurrentMarker(config);
  }

  private async reportPreviousUncleanExits(): Promise<void> {
    const directory = await fs.opendir(this.markerDir);
    let markerCount = 0;
    for await (const entry of directory) {
      if (this.isCompleting) return;
      if (
        !entry.isFile() ||
        !entry.name.startsWith(MARKER_FILE_PREFIX) ||
        !entry.name.endsWith(MARKER_FILE_SUFFIX) ||
        entry.name ===
          `${MARKER_FILE_PREFIX}${this.processInstanceId}${MARKER_FILE_SUFFIX}`
      ) {
        continue;
      }
      if (markerCount >= MAX_PREVIOUS_MARKERS_PER_START) return;
      markerCount++;

      const markerPath = path.join(this.markerDir, entry.name);
      const marker = await readMarker(markerPath);
      if (this.isCompleting) return;
      if (!marker) {
        await fs.unlink(markerPath).catch(() => {});
        continue;
      }
      if (
        marker.process_instance_id === this.processInstanceId ||
        this.isProcessAlive(marker.pid)
      ) {
        continue;
      }

      runLogger.debug('[diagnostics] Previous unclean exit detected:', marker);
      await fs.unlink(markerPath).catch(() => {});
    }
  }

  private async writeCurrentMarker(config: Config): Promise<void> {
    const marker: AbnormalExitMarker = {
      schema_version: MARKER_SCHEMA_VERSION,
      process_instance_id: this.processInstanceId,
      session_id: config.getSessionId(),
      pid: this.pid,
      started_at: new Date(this.now()).toISOString(),
      ...this.lastErrorHint,
    };
    const markerPath = path.join(
      this.markerDir,
      `${MARKER_FILE_PREFIX}${this.processInstanceId}${MARKER_FILE_SUFFIX}`,
    );
    await fs.writeFile(markerPath, `${JSON.stringify(marker)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });

    if (this.isCompleting) {
      await fs.unlink(markerPath).catch(() => {});
      return;
    }
    this.currentMarkerPath = markerPath;
    this.currentMarker = marker;
  }

  private async persistLastErrorHint(): Promise<void> {
    if (this.isCompleting || !this.currentMarkerPath || !this.currentMarker) {
      return;
    }
    const marker = { ...this.currentMarker, ...this.lastErrorHint };
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      // Open the existing inode instead of replacing the path. If shutdown
      // unlinks the marker concurrently, this write cannot recreate it.
      handle = await fs.open(this.currentMarkerPath, 'r+');
      await handle.truncate(0);
      await handle.writeFile(`${JSON.stringify(marker)}\n`, 'utf8');
      this.currentMarker = marker;
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') throw error;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private logMarkerUpdateFailure(error: unknown): void {
    runLogger.debug(
      '[telemetry] Failed to record abnormal-exit error hint:',
      error instanceof Error ? error.message : error,
    );
  }

  private logInitializationFailure(error: unknown): void {
    runLogger.debug(
      '[telemetry] Failed to initialize abnormal-exit tracking:',
      error instanceof Error ? error.message : error,
    );
  }
}

async function readMarker(
  markerPath: string,
): Promise<AbnormalExitMarker | undefined> {
  try {
    const value = JSON.parse(await fs.readFile(markerPath, 'utf8')) as unknown;
    if (!isAbnormalExitMarker(value)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function isAbnormalExitMarker(value: unknown): value is AbnormalExitMarker {
  if (typeof value !== 'object' || value === null) return false;
  const { schema_version, process_instance_id, session_id, pid, started_at } =
    value as Record<string, unknown>;
  return (
    (schema_version === 1 || schema_version === MARKER_SCHEMA_VERSION) &&
    typeof process_instance_id === 'string' &&
    process_instance_id.length > 0 &&
    (session_id === undefined || typeof session_id === 'string') &&
    typeof pid === 'number' &&
    Number.isInteger(pid) &&
    pid > 0 &&
    typeof started_at === 'string' &&
    Number.isFinite(Date.parse(started_at)) &&
    isOptionalString((value as Record<string, unknown>)['last_error_class']) &&
    isOptionalString(
      (value as Record<string, unknown>)['last_error_location'],
    ) &&
    isOptionalErrorHandlingStage(
      (value as Record<string, unknown>)['last_error_handling_stage'],
    ) &&
    isOptionalIsoDate(
      (value as Record<string, unknown>)['last_error_observed_at'],
    )
  );
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalErrorHandlingStage(value: unknown): boolean {
  return (
    value === undefined ||
    value === 'uncaught_exception_observed' ||
    value === 'unhandled_rejection_observed'
  );
}

function isOptionalIsoDate(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'string' && Number.isFinite(Date.parse(value)))
  );
}

function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return getErrorCode(error) !== 'ESRCH';
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : undefined;
}

const abnormalExitTracker = new AbnormalExitTracker();

export function initializeAbnormalExitTracking(config: Config): void {
  abnormalExitTracker.initialize(config);
}

export function completeAbnormalExitTracking(): Promise<void> {
  return abnormalExitTracker.complete();
}

export function recordAbnormalExitErrorHint(
  params: AbnormalExitErrorHint,
): void {
  abnormalExitTracker.recordErrorHint(params);
}
