/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonHostResourceLevel = 'ok' | 'warning' | 'critical';

export interface DaemonHostResourceFdSnapshot {
  open: number;
  softLimit: number | null;
  ratio: number | null;
  level: DaemonHostResourceLevel;
}

export interface DaemonHostResourceInotifySnapshot {
  daemonWatches: number;
  userWatches: number | null;
  maxUserWatches: number | null;
  ratio: number | null;
  level: DaemonHostResourceLevel;
}

export interface DaemonHostResourceProcessTreeSnapshot {
  processCount: number | null;
  totalRssBytes: number | null;
  availableBytes: number | null;
  ratio: number | null;
  level: DaemonHostResourceLevel;
}

export interface DaemonHostResourceAcpControlRpcSnapshot {
  windowMs: number;
  total: number;
  timeouts: number;
  timeoutRatio: number;
  level: DaemonHostResourceLevel;
}

export interface DaemonHostResourceLimitsSnapshot {
  enabled: boolean;
  sampledAtMs: number;
  fd: DaemonHostResourceFdSnapshot;
  inotify: DaemonHostResourceInotifySnapshot;
  processTree: DaemonHostResourceProcessTreeSnapshot;
  acpControlRpc: DaemonHostResourceAcpControlRpcSnapshot;
}
