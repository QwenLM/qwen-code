/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { AbnormalExitTracker } from './abnormal-exit-tracker.js';
import { runLogger } from '../utils/runLogger.js';

const NOW = Date.parse('2026-07-29T01:00:00.000Z');

function marker(
  processInstanceId: string,
  pid: number,
  startedAt = '2026-07-29T00:00:00.000Z',
  errorHint: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    schema_version: 1,
    process_instance_id: processInstanceId,
    session_id: `session-${processInstanceId}`,
    pid,
    started_at: startedAt,
    ...errorHint,
  });
}

describe('AbnormalExitTracker', () => {
  let markerDir: string;
  const config = {
    getSessionId: () => 'current-session',
  } as unknown as Config;

  beforeEach(async () => {
    markerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-abnormal-exit-'));
    vi.spyOn(runLogger, 'debug').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(markerDir, { recursive: true, force: true });
  });

  it('reports dead previous runs, preserves live runs, and tracks the current run', async () => {
    await fs.writeFile(
      path.join(markerDir, 'run-dead-process.json'),
      marker('dead-process', 111),
    );
    await fs.writeFile(
      path.join(markerDir, 'run-live-process.json'),
      marker('live-process', 222),
    );
    const tracker = new AbnormalExitTracker({
      markerDir,
      processInstanceId: 'current-process',
      pid: 333,
      now: () => NOW,
      isProcessAlive: (pid) => pid === 222,
    });

    expect(tracker.initialize(config)).toBeUndefined();

    await vi.waitFor(() => {
      expect(runLogger.debug).toHaveBeenCalledWith(
        '[diagnostics] Previous unclean exit detected:',
        expect.objectContaining({
          process_instance_id: 'dead-process',
          session_id: 'session-dead-process',
          started_at: '2026-07-29T00:00:00.000Z',
          schema_version: 1,
        }),
      );
    });
    await expect(
      fs.access(path.join(markerDir, 'run-dead-process.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.access(path.join(markerDir, 'run-live-process.json')),
    ).resolves.toBeUndefined();
    await expect(
      fs.readFile(path.join(markerDir, 'run-current-process.json'), 'utf8'),
    ).resolves.toContain('"session_id":"current-session"');

    await tracker.complete();

    await expect(
      fs.access(path.join(markerDir, 'run-current-process.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('carries the last process-level error hint into the next-start diagnosis', async () => {
    await fs.writeFile(
      path.join(markerDir, 'run-dead-process.json'),
      marker('dead-process', 111, '2026-07-29T00:00:00.000Z', {
        schema_version: 2,
        last_error_class: 'TypeError',
        last_error_location: 'gemini.uncaughtException',
        last_error_handling_stage: 'uncaught_exception_observed',
        last_error_observed_at: '2026-07-29T00:30:00.000Z',
      }),
    );
    const tracker = new AbnormalExitTracker({
      markerDir,
      processInstanceId: 'current-process',
      pid: 333,
      now: () => NOW,
      isProcessAlive: () => false,
    });

    tracker.initialize(config);

    await vi.waitFor(() => {
      expect(runLogger.debug).toHaveBeenCalledWith(
        '[diagnostics] Previous unclean exit detected:',
        expect.objectContaining({
          process_instance_id: 'dead-process',
          schema_version: 2,
          last_error_class: 'TypeError',
          last_error_location: 'gemini.uncaughtException',
          last_error_handling_stage: 'uncaught_exception_observed',
          last_error_observed_at: '2026-07-29T00:30:00.000Z',
        }),
      );
    });
    await tracker.complete();
  });

  it('persists the last process-level error hint without a local path', async () => {
    const tracker = new AbnormalExitTracker({
      markerDir,
      processInstanceId: 'current-process',
      pid: 333,
      now: () => NOW,
    });
    tracker.initialize(config);

    await vi.waitFor(async () => {
      await expect(
        fs.access(path.join(markerDir, 'run-current-process.json')),
      ).resolves.toBeUndefined();
    });
    tracker.recordErrorHint({
      errorClass: 'TypeError',
      errorLocation: 'gemini.uncaughtException',
      handlingStage: 'uncaught_exception_observed',
    });

    await vi.waitFor(async () => {
      const persisted = JSON.parse(
        await fs.readFile(
          path.join(markerDir, 'run-current-process.json'),
          'utf8',
        ),
      ) as Record<string, unknown>;
      expect(persisted).toMatchObject({
        schema_version: 2,
        last_error_class: 'TypeError',
        last_error_location: 'gemini.uncaughtException',
        last_error_handling_stage: 'uncaught_exception_observed',
      });
    });
    await tracker.complete();
  });

  it('serializes marker updates and keeps the latest error hint', async () => {
    const tracker = new AbnormalExitTracker({
      markerDir,
      processInstanceId: 'current-process',
      pid: 333,
      now: () => NOW,
    });
    tracker.initialize(config);

    tracker.recordErrorHint({
      errorClass: 'TypeError',
      errorLocation: 'gemini.uncaughtException',
      handlingStage: 'uncaught_exception_observed',
    });
    tracker.recordErrorHint({
      errorClass: 'RangeError',
      errorLocation: 'gemini.unhandledRejection',
      handlingStage: 'unhandled_rejection_observed',
    });

    await vi.waitFor(async () => {
      const persisted = JSON.parse(
        await fs.readFile(
          path.join(markerDir, 'run-current-process.json'),
          'utf8',
        ),
      ) as Record<string, unknown>;
      expect(persisted).toMatchObject({
        schema_version: 2,
        last_error_class: 'RangeError',
        last_error_location: 'gemini.unhandledRejection',
        last_error_handling_stage: 'unhandled_rejection_observed',
      });
    });
    await tracker.complete();
  });

  it('does not leave a marker when completion races initialization', async () => {
    const tracker = new AbnormalExitTracker({
      markerDir,
      processInstanceId: 'current-process',
      pid: 333,
    });

    tracker.initialize(config);
    await tracker.complete();

    await expect(fs.readdir(markerDir)).resolves.toEqual([]);
  });

  it('bounds completion when marker setup never settles', async () => {
    const tracker = new AbnormalExitTracker({
      markerDir,
      processInstanceId: 'current-process',
      pid: 333,
      markerCleanupTimeoutMs: 1,
    });
    Reflect.set(tracker, 'markerSetup', new Promise<void>(() => {}));

    await expect(tracker.complete()).resolves.toBeUndefined();
  });

  it('bounds the number of previous markers processed per start', async () => {
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        fs.writeFile(
          path.join(markerDir, `run-dead-${index}.json`),
          marker(`dead-${index}`, 1_000 + index),
        ),
      ),
    );
    const tracker = new AbnormalExitTracker({
      markerDir,
      processInstanceId: 'current-process',
      pid: 333,
      isProcessAlive: () => false,
    });

    tracker.initialize(config);

    await vi.waitFor(() => {
      expect(runLogger.debug).toHaveBeenCalledTimes(32);
    });
    await tracker.complete();
  });
});
