/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
  HostedHarnessHealthReporter,
  resolveHostedHarnessHealthFile,
  type HostedHarnessHealthRecord,
  type HostedHarnessHealthState,
} from './hosted-harness-health.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Hosted Harness health reporter', () => {
  it('resolves health file precedence from explicit env, runtime dir, then tmpdir', () => {
    expect(
      resolveHostedHarnessHealthFile({
        QWEN_HOSTED_HARNESS_HEALTH_FILE: '/custom/health.json',
        QWEN_RUNTIME_DIR: '/runtime',
      }),
    ).toBe('/custom/health.json');
    expect(
      resolveHostedHarnessHealthFile({
        QWEN_RUNTIME_DIR: '/runtime',
      }),
    ).toBe(path.join('/runtime', HOSTED_HARNESS_HEALTH_FILENAME));
    expect(resolveHostedHarnessHealthFile({})).toBe(
      path.join(os.tmpdir(), HOSTED_HARNESS_HEALTH_FILENAME),
    );
  });

  it('writes atomic JSON state transitions and removes the file on shutdown', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-harness-health-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'nested', HOSTED_HARNESS_HEALTH_FILENAME);
    let state: HostedHarnessHealthState = 'ACCEPTING';
    let clock = 1_764_260_000_000;
    const reporter = new HostedHarnessHealthReporter(
      filePath,
      'harness-pod-0',
      '11111111-1111-4111-8111-111111111111',
      () => state,
      () => clock,
    );

    const read = (): HostedHarnessHealthRecord =>
      JSON.parse(readFileSync(filePath, 'utf8')) as HostedHarnessHealthRecord;

    reporter.record('starting');
    expect(read()).toEqual({
      format: HOSTED_HARNESS_HEALTH_FORMAT,
      pid: process.pid,
      instanceId: 'harness-pod-0',
      bootId: '11111111-1111-4111-8111-111111111111',
      state: 'ACCEPTING',
      pollStatus: 'starting',
      startedAt: 1_764_260_000_000,
      lastPollAt: null,
      updatedAt: 1_764_260_000_000,
    });

    clock += 5_000;
    reporter.record('ok', { polled: true });
    expect(read()).toMatchObject({
      state: 'ACCEPTING',
      pollStatus: 'ok',
      lastPollAt: 1_764_260_005_000,
      updatedAt: 1_764_260_005_000,
    });

    clock += 2_000;
    state = 'QUIESCING';
    reporter.record();
    expect(read()).toMatchObject({
      state: 'QUIESCING',
      pollStatus: 'ok',
      lastPollAt: 1_764_260_005_000,
      updatedAt: 1_764_260_007_000,
    });

    reporter.remove();
    expect(existsSync(filePath)).toBe(false);
    // Further records after remove do not recreate the file.
    reporter.record('failed');
    expect(existsSync(filePath)).toBe(false);
  });

  it('writes the cumulative suspension snapshot when configured', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-harness-health-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, HOSTED_HARNESS_HEALTH_FILENAME);
    const snapshot = {
      cleanSuspensions: 3,
      revertedAttempts: 1,
      eligibilityFailures: 0,
      blockedTeardowns: 0,
      reconciledGates: 0,
      openBusyRefusals: 0,
      coldOpens: 2,
      coldOpenTotalMs: 180,
      coldOpenStoreMs: 75,
      mcpReadyMs: 0,
      approvalColdOpens: 1,
      approvalColdOpenTotalMs: 120,
      approvalColdOpenStoreMs: 45,
      approvalRecoveryStarts: 1,
      approvalRecoveryStartMs: 30,
      parkRefusals: { team_lead_profile: 2 },
    };
    const reporter = new HostedHarnessHealthReporter(
      filePath,
      'harness-pod-1',
      '22222222-2222-4222-8222-222222222222',
      () => 'ACCEPTING',
      () => 1_764_260_100_000,
      () => snapshot,
    );

    reporter.record('ok', { polled: true });
    const parsed = JSON.parse(
      readFileSync(filePath, 'utf8'),
    ) as HostedHarnessHealthRecord;
    expect(parsed.suspension).toEqual(snapshot);
  });
});
