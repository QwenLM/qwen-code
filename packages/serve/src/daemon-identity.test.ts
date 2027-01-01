/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonDiscoveryRecord } from './daemon-discovery.js';
import {
  DAEMON_UPDATE_PROCESS_STARTED_AT_ENV,
  consumeExecveProcessStartedAt,
  formatExecveProcessStartedAt,
  listenerIdentityVerified,
  parseExecveProcessStartedAt,
  processStartMatchesRecord,
} from './daemon-identity.js';

function sampleRecord(
  overrides: Partial<DaemonDiscoveryRecord> = {},
): DaemonDiscoveryRecord {
  return {
    v: 1,
    pid: 4242,
    port: 4170,
    hostname: '127.0.0.1',
    url: 'http://127.0.0.1:4170',
    workspaces: ['/tmp/ws'],
    primaryWorkspace: '/tmp/ws',
    startedAt: '2026-12-23T01:00:00.000Z',
    auth: 'bearer',
    ...overrides,
  };
}

describe('daemon-identity execve process start time handoff', () => {
  it('formats, parses, and consumes a PID-bound ISO timestamp once', () => {
    const nowMs = Date.parse('2026-12-23T01:30:00.000Z');
    const original = '2026-12-23T01:00:00.000Z';
    const encoded = formatExecveProcessStartedAt(4242, original);
    expect(encoded).toBe('4242:2026-12-23T01:00:00.000Z');

    const env: NodeJS.ProcessEnv = {
      [DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]: encoded,
    };
    expect(consumeExecveProcessStartedAt(env, 4242, nowMs)).toBe(original);
    expect(env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]).toBeUndefined();
    expect(consumeExecveProcessStartedAt(env, 4242, nowMs)).toBeUndefined();
  });

  it('rejects mismatched PIDs, non-ISO timestamps, and future timestamps while still deleting the env var', () => {
    const nowMs = Date.parse('2026-12-23T01:30:00.000Z');
    expect(
      parseExecveProcessStartedAt('9999:2026-12-23T01:00:00.000Z', 4242, nowMs),
    ).toBeUndefined();
    expect(parseExecveProcessStartedAt('4242:0', 4242, nowMs)).toBeUndefined();
    expect(
      parseExecveProcessStartedAt('4242:not-a-date', 4242, nowMs),
    ).toBeUndefined();
    expect(
      parseExecveProcessStartedAt('4242:2026-12-23T01:31:00.000Z', 4242, nowMs),
    ).toBeUndefined();

    const env: NodeJS.ProcessEnv = {
      [DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]: '9999:2026-12-23T01:00:00.000Z',
    };
    expect(consumeExecveProcessStartedAt(env, 4242, nowMs)).toBeUndefined();
    expect(env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]).toBeUndefined();
  });

  it('keeps identity valid after >10m in-place execve update and still rejects a recycled PID', () => {
    const originalStartMs = Date.parse('2026-12-23T01:00:00.000Z');
    const updatedServiceStartIso = '2026-12-23T01:25:00.000Z';
    const recycledProcessStartMs = Date.parse('2026-12-23T01:26:00.000Z');

    // Control: overwriting startedAt with the new service time (>10m after OS
    // process start) breaks verification for the original PID.
    expect(
      processStartMatchesRecord(updatedServiceStartIso, originalStartMs),
    ).toBe(false);

    // Fix: retaining original process start in startedAt + recording the new
    // image boot time in serviceStartedAt keeps the original PID verifiable.
    const record = sampleRecord({
      startedAt: new Date(originalStartMs).toISOString(),
      serviceStartedAt: updatedServiceStartIso,
    });
    expect(
      listenerIdentityVerified(
        record,
        undefined,
        () => true,
        () => originalStartMs,
      ),
    ).toBe(true);

    // PID reuse guard remains intact: a different process started later on the
    // same PID is rejected.
    expect(
      listenerIdentityVerified(
        record,
        undefined,
        () => true,
        () => recycledProcessStartMs,
      ),
    ).toBe(false);
  });
});
