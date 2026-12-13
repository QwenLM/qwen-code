/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect } from 'vitest';
import type {
  DaemonDiskSpaceMountSnapshot,
  DaemonDiskSpaceSnapshot,
  DaemonStatusReport,
  DaemonStatusReportIssue,
} from '@qwen-code/web-shell';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';

const baseReport = makeDaemonStatusReport();

const GIB = 1024 ** 3;
const DISK_ISSUE_MESSAGE =
  'Disk space critically low on /home/dev (420 MB free).';
const OVERLOAD_ISSUE_MESSAGE =
  'System overloaded: host load ratio 2.5, event loop p99 400 ms.';
const overloadIssue: DaemonStatusReportIssue = {
  code: 'system_overloaded',
  severity: 'warning',
  message: OVERLOAD_ISSUE_MESSAGE,
};

// The only error in these fixtures is the disk reading itself, so the toolbar
// badge tracks disk freshness alone (no unrelated full-only issue to mask it).
const criticalDiskIssue: DaemonStatusReportIssue = {
  code: 'daemon_disk_critical',
  severity: 'error',
  message: DISK_ISSUE_MESSAGE,
};

const criticalMount: DaemonDiskSpaceMountSnapshot = {
  deviceKey: 'dev:1',
  probePath: '/home/dev',
  paths: ['/home/dev/.qwen'],
  roles: ['qwen_home'],
  level: 'critical',
  reason: 'bytes',
  freeBytes: 420 * 1024 ** 2,
  totalBytes: 200 * GIB,
  freeRatio: (420 * 1024 ** 2) / (200 * GIB),
  freeInodes: null,
  totalInodes: null,
  freeInodeRatio: null,
  warnEnterBytes: 5 * GIB,
  warnExitBytes: 6 * GIB,
  critEnterBytes: 1 * GIB,
  critExitBytes: 1.5 * GIB,
  warnEnterInodes: null,
  warnExitInodes: null,
  critEnterInodes: null,
  critExitInodes: null,
};

// Warning-level reading on the same mount: inside [critExit, warnEnter), which
// is what the producer emits alongside a `daemon_disk_low` row.
const lowMount: DaemonDiskSpaceMountSnapshot = {
  ...criticalMount,
  level: 'warning',
  reason: 'bytes',
  freeBytes: 2.1 * GIB,
  freeRatio: (2.1 * GIB) / (200 * GIB),
};

const LOW_DISK_ISSUE_MESSAGE = 'Disk space low on /home/dev (2.1 GB free).';

// Post-recovery reading above warnExitBytes (6 GiB) on the same 200 GiB mount,
// matching what the real disk-space monitor emits once free space recovers.
const healthyMount: DaemonDiskSpaceMountSnapshot = {
  ...criticalMount,
  level: 'ok',
  reason: null,
  freeBytes: 20 * GIB,
  freeRatio: (20 * GIB) / (200 * GIB),
};

export type HookState = {
  report: DaemonStatusReport | undefined;
  loading: boolean;
  error: Error | undefined;
};

export {
  baseReport,
  GIB,
  DISK_ISSUE_MESSAGE,
  OVERLOAD_ISSUE_MESSAGE,
  overloadIssue,
  criticalDiskIssue,
  criticalMount,
  lowMount,
  LOW_DISK_ISSUE_MESSAGE,
  healthyMount,
};

export function fullWithCriticalDisk(generatedAt: string): DaemonStatusReport {
  return {
    ...baseReport,
    detail: 'full',
    generatedAt,
    status: 'error',
    issues: [criticalDiskIssue],
    runtime: {
      ...baseReport.runtime,
      diskSpace: {
        enabled: true,
        level: 'critical',
        sampledAtMs: Date.parse('2026-12-11T08:00:00.000Z'),
        mounts: [criticalMount],
      },
    },
  };
}

// A full report whose warning row and warning snapshot come from one reading,
// so the pair is one the producer can actually emit.
export function fullWithLowDisk(generatedAt: string): DaemonStatusReport {
  return {
    ...baseReport,
    detail: 'full',
    generatedAt,
    status: 'warning',
    issues: [
      {
        code: 'daemon_disk_low',
        severity: 'warning',
        message: LOW_DISK_ISSUE_MESSAGE,
      },
    ],
    runtime: {
      ...baseReport.runtime,
      diskSpace: {
        enabled: true,
        level: 'warning',
        sampledAtMs: Date.parse('2026-12-11T08:00:00.000Z'),
        mounts: [lowMount],
      },
    },
  };
}

export function summaryWithDisk(
  generatedAt: string,
  diskSpace: DaemonDiskSpaceSnapshot,
): DaemonStatusReport {
  for (const mount of diskSpace.mounts) {
    if (mount.level === 'ok') {
      // Pin fixture fidelity: a producer-emitted `ok` reading after recovery
      // must clear the byte (and measured inode) hysteresis exit thresholds.
      expect(mount.freeBytes).toBeGreaterThanOrEqual(mount.warnExitBytes);
      if (mount.freeInodes !== null && mount.warnExitInodes !== null) {
        expect(mount.freeInodes).toBeGreaterThanOrEqual(mount.warnExitInodes);
      }
    }
  }
  return {
    ...baseReport,
    generatedAt,
    runtime: { ...baseReport.runtime, diskSpace },
  };
}
