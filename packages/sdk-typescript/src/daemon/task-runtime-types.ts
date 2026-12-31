/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonSessionProcessTaskLifecycleStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DaemonSessionShellTaskStatus {
  kind: 'shell';
  /** Older daemons do not distinguish foreground shells in task snapshots. */
  isBackgrounded?: boolean;
  id: string;
  label: string;
  description: string;
  status: DaemonSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  command: string;
  cwd: string;
  pid?: number;
  exitCode?: number;
  signal?: string | number;
  error?: string;
  toolUseId?: string;
}

export interface DaemonSessionMonitorRecentEvent {
  at: number;
  line: string;
}

export interface DaemonSessionMonitorTaskStatus {
  kind: 'monitor';
  id: string;
  label: string;
  description: string;
  status: DaemonSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  command: string;
  cwd?: string;
  pid?: number;
  eventCount: number;
  lastEventTime: number;
  maxEvents?: number;
  idleTimeoutMs?: number;
  droppedLines: number;
  recentEvents?: DaemonSessionMonitorRecentEvent[];
  exitCode?: number;
  error?: string;
  ownerAgentId?: string;
  toolUseId?: string /** Set when the task is an MCP event subscription, not a shell command. */;
  source?: { type: 'mcp_events'; server: string; event: string };
}

export interface DaemonSessionShellChildProcess {
  pid: number;
  command: string;
  state?: string;
}

/**
 * On-demand detail for one shell task. `memoryBytes` is the resident memory
 * of the shell's process tree (shared pages counted once per process);
 * `outputTail` is the last few KB of the captured stdout/stderr.
 */
export interface DaemonSessionShellTaskRuntime {
  memoryBytes?: number;
  processState?: string;
  cpuTimeMs?: number;
  childProcesses?: DaemonSessionShellChildProcess[];
  childProcessCount?: number;
  processSampledAt?: number;
  outputRedirectedTarget?: string;
  outputBytes?: number;
  outputModifiedAt?: number;
  outputAgeMs?: number;
  outputTail?: string;
  outputTailTruncated?: boolean;
  outputError?: string;
}

export interface DaemonSessionTaskRuntimeOptions {
  /** Optional bounded tail size in bytes (capped server-side at 64 KiB). */
  tailBytes?: number;
}

export interface DaemonSessionTaskRuntimeStatus {
  v: 1;
  sessionId: string;
  taskId: string;
  /** Null when the task is unknown/evicted or is not a shell task. */
  runtime: DaemonSessionShellTaskRuntime | null;
  /** Reconstructed terminal shell task metadata when evicted from memory. */
  task?: DaemonSessionShellTaskStatus;
}
