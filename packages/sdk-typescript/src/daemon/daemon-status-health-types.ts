/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonStatusReport,
  DaemonStatusReportIssue,
  DaemonStatusReportLevel,
} from './types.js';

/**
 * Lightweight response returned by `GET /daemon/status?detail=health`.
 * Keeps the full issue rollup and health-critical runtime signals while
 * omitting static configuration (`capabilities`, `limits`, `workspaces`,
 * `security`) and metrics series.
 */
export interface DaemonStatusHealthReport {
  v: 1;
  detail: 'health';
  generatedAt: string;
  status: DaemonStatusReportLevel;
  issues: DaemonStatusReportIssue[];
  daemon: {
    pid: number;
    uptimeMs: number;
    qwenCodeVersion?: string;
    runId?: string;
  };
  runtime: {
    loading?: boolean;
    error?: string;
    activity: NonNullable<DaemonStatusReport['runtime']['activity']>;
    memory?: {
      pressure: NonNullable<
        NonNullable<DaemonStatusReport['runtime']['memory']>['pressure']
      >;
    };
    loadAdmission?: DaemonStatusReport['runtime']['loadAdmission'];
    hostMemory?: DaemonStatusReport['runtime']['hostMemory'];
    diskSpace?: DaemonStatusReport['runtime']['diskSpace'];
    hostResources?: DaemonStatusReport['runtime']['hostResources'];
  };
}
