/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n, type WebShellLanguage } from '../../../i18n';
import {
  type CleanupIssue,
  type FleetStorage,
  isWorkerGatewayClientError,
} from './worker-gateway-client';

export interface ComputeNodesMessages {
  title: string;
  subtitle: string;
  fleetTitle: string;
  refresh: string;
  refreshing: string;
  pairDevice: string;
  loading: string;
  empty: string;
  loadFailed: string;
  summaryCounts: (online: number, total: number, draining: number) => string;
  statusOnline: string;
  statusDraining: string;
  statusOffline: string;
  statusRevoked: string;
  capacitySessions: (active: number | null | undefined, max: number) => string;
  capacityTurns: (active: number | null | undefined, max: number) => string;
  capacityWeight: (weight: number) => string;
  allowedRootsLabel: (roots: readonly string[]) => string;
  noCapacityReported: string;
  probe: string;
  probing: string;
  drain: string;
  drainingAction: string;
  runnerDesired: (enabled: boolean) => string;
  runnerReported: Record<'running' | 'stopped' | 'draining' | 'stale', string>;
  fleetSummary: (current: number, total: number) => string;
  fleetUsage: (
    cpu: string,
    used: string,
    available: string,
    disk: string,
  ) => string;
  slotCounts: (
    busy: number | string,
    idle: number | string,
    failed: number | string,
    unknown: number,
    draining: number | string,
  ) => string;
  idleHint: string;
  storageMode: Record<FleetStorage['mode'], string>;
  storageQuota: Record<FleetStorage['quota'], string>;
  storageRisk: Record<FleetStorage['risk'], string>;
  dockerFree: (bytes: string, inodes: number | string) => string;
  layerPeak: (bytes: string, inodes: number | string) => string;
  softInodes: (inodes: number) => string;
  busyRunner: (slot: number, id: number) => string;
  jobUnknown: string;
  jobElapsed: (time: string) => string;
  jobLogs: string;
  apiBudget: (remaining: number | string, reset: string) => string;
  cooldown: (time: string) => string;
  reserve: (time: string) => string;
  cleanupFailed: string;
  pendingCleanup: (count: string, issue?: string) => string;
  cleanupIssue: Record<CleanupIssue, string>;
  slotRetry: string;
  runnerCapacity: (
    cpu: number,
    ram: string,
    disk: string,
    slots: number,
  ) => string;
  enableRunner: string;
  drainRunner: string;
  enable: string;
  enablingAction: string;
  bindWorkspace: string;
  remove: string;
  confirmRemove: string;
  cancel: string;
  close: string;
  copied: string;
  nodeActionUnsupported: (action: string) => string;
  workspacesTitle: (count: number) => string;
  workspaceIsolationSession: string;
  workspaceIsolationWorkspace: string;
  effectiveModeFilesAndShell: string;
  effectiveModeFilesOnly: string;
  effectiveModeFilesAndShellHint: string;
  effectiveModeServerDisabledHint: string;
  effectiveModeServerDisabledInline: string;
  effectiveModeNodeDisabledHint: string;
  effectiveModeWorkspaceIsolationHint: string;
  sessionModeExternalFiles: string;
  sessionModeExternalFilesTooltip: string;
  sessionModeExternalShell: string;
  sessionModeExternalShellTooltip: string;
  sessionModeExternalShellDisabled: string;
  sessionModeExternalShellDisabledReason: string;
  // Placement preview
  placementTitle: string;
  placementDescription: string;
  placementWorkspacePlaceholder: string;
  placementCapabilitiesPlaceholder: string;
  placementPreviewButton: string;
  placementPreviewing: string;
  placementUnsupported: string;
  placementSelected: (nodeId: string) => string;
  placementSelectedTag: string;
  placementNoSelection: string;
  placementScore: (score: number) => string;
  placementIneligible: (reason: string) => string;
  placementEmptyCandidates: string;
  // Pairing dialog
  pairingTitle: string;
  pairingDescription: string;
  pairingTabDeviceCode: string;
  pairingTabEnrollmentToken: string;
  pairingDeviceCodeHint: string;
  pairingApproveSectionTitle: string;
  pairingUserCodeLabel: string;
  pairingUserCodePlaceholder: string;
  pairingDisplayNameLabel: string;
  pairingDisplayNamePlaceholder: string;
  pairingApprove: string;
  pairingApproving: string;
  pairingDeny: string;
  pairingDenying: string;
  pairingApprovedFeedback: (displayName: string) => string;
  pairingDeniedFeedback: string;
  pairingExpiresIn: (countdown: string) => string;
  pairingExpired: string;
  pairingInvalid: string;
  enrollmentTokenDescription: string;
  registrationSteps: readonly [string, string, string];
  gatewayAddress: string;
  gatewayHint: string;
  loopbackTunnelTitle: string;
  loopbackTunnelDescription: (port: number) => string;
  loopbackTunnelCopyCommand: string;
  invalidEnrollmentToken: string;
  invalidSettings: string;
  waitingForWorker: string;
  waitingForConnection: string;
  checkFailed: string;
  editSettings: string;
  retry: string;
  enrollmentGenerate: string;
  enrollmentGenerating: string;
  enrollmentCommandLabel: string;
  enrollmentCopyToken: string;
  enrollmentCopyCommand: string;
  // Workspace bind dialog
  workspaceBindTitle: (nodeName: string) => string;
  workspaceBindDescription: string;
  workspaceAllowedRootsHint: string;
  workspacePathHint: string;
  workspacePathLabel: string;
  workspacePathPlaceholder: string;
  workspaceDisplayNameLabel: string;
  workspaceDisplayNamePlaceholder: string;
  workspaceIsolationLabel: string;
  workspaceIsolationSessionHint: string;
  workspaceIsolationWorkspaceHint: string;
  workspaceCreateSummary: (
    nodeName: string,
    path: string,
    isolationLabel: string,
  ) => string;
  workspaceProbe: string;
  workspaceProbing: string;
  workspaceCreate: string;
  workspaceCreating: string;
  workspaceProbeAllowed: (canonicalPath?: string) => string;
  workspaceProbeBlocked: (reason: string) => string;
  workspaceCreatedFeedback: (workspaceId: string, mountRoot: string) => string;
  // Main workspace creation dialog personal-worker browser
  locationLabel: string;
  locationManagedHost: string;
  locationNodeLabel: (
    displayName: string,
    platform: string,
    status: string,
  ) => string;
  remoteDirectoryBrowseLoading: string;
  remoteDirectoryBrowseEmpty: string;
  remoteDirectoryBrowseTruncated: string;
  remoteDirectoryBrowseUnsupported: string;
  remoteDirectoryUp: string;
  remoteDirectoryCurrent: string;
  remoteDirectoryNodeOffline: string;
  remoteDirectoryNoRoots: string;
  remoteDirectoryWorkspaceUnavailable: string;
  personalWorkerNodesRetryLabel: string;
  existingWorkspaceDifferentIsolation: (existingLabel: string) => string;
  // Friendly error messages
  errDevicePairingDisabled: string;
  errInvalidPairingCode: string;
  errPairingNotFound: string;
  errPairingConsumed: string;
  errPairingConflict: string;
  errPairingRateLimited: string;
  errWorkerOffline: string;
  errRunnerChanged: string;
  errRunnerPoolUnavailable: string;
  errWorkerRevoked: string;
  errLocalPolicyDenied: string;
  errManagementUnauthorized: string;
  errActorRequired: string;
  errNetwork: string;
  errGatewayRequestFailed: string;
  errTimeout: string;
}

export const COMPUTE_NODES_MESSAGES_EN: ComputeNodesMessages = {
  title: 'Remote compute nodes',
  subtitle: 'Paired worker devices, live capacity, and placement preview',
  fleetTitle: 'GitHub Actions',
  refresh: 'Refresh nodes',
  refreshing: 'Refreshing…',
  pairDevice: 'Pair device',
  loading: 'Loading remote compute nodes…',
  empty:
    'No worker devices paired yet. Pair a device to run remote workspaces.',
  loadFailed: 'Failed to load remote compute nodes',
  summaryCounts: (online, total, draining) =>
    draining > 0
      ? `${online}/${total} online · ${draining} draining`
      : `${online}/${total} online`,
  statusOnline: 'Online',
  statusDraining: 'Draining',
  statusOffline: 'Offline',
  statusRevoked: 'Revoked',
  capacitySessions: (active, max) => `${active ?? 0}/${max} sessions`,
  capacityTurns: (active, max) => `${active ?? 0}/${max} turns`,
  capacityWeight: (weight) => `w=${weight}`,
  allowedRootsLabel: (roots) => `Roots: ${roots.join(', ')}`,
  noCapacityReported: 'Capacity telemetry not reported by gateway',
  probe: 'Probe',
  probing: 'Probing…',
  drain: 'Drain',
  drainingAction: 'Draining…',
  runnerDesired: (enabled) => (enabled ? 'Runner enabled' : 'Runner disabled'),
  runnerReported: {
    running: 'Reported: running',
    stopped: 'Reported: stopped',
    draining: 'Reported: draining',
    stale: 'Report expired',
  },
  runnerCapacity: (cpu, ram, disk, slots) =>
    `${cpu} CPU · ${ram} RAM · ${disk} free disk · Slots: ${slots}`,
  fleetSummary: (current, total) =>
    `Fleet totals · Current reports: ${current}/${total}`,
  fleetUsage: (cpu, used, available, disk) =>
    `CPU usage: ${cpu} · RAM used: ${used} · Available: ${available} · Disk total: ${disk}`,
  slotCounts: (busy, idle, failed, unknown, draining) =>
    `Busy: ${busy} · Idle: ${idle} · Failed: ${failed} · Unknown: ${unknown} · Draining (overlapping): ${draining}`,
  idleHint: 'Idle slots may not be schedulable. — means unknown.',
  storageMode: {
    observe: 'Observe only',
    soft: 'Soft budget',
    hard: 'Hard quota requested',
  },
  storageQuota: {
    unknown: 'Quota unknown',
    unsupported: 'Quota unsupported',
    configured: 'Docker quota configured (enforcement untested)',
  },
  storageRisk: {
    none: 'No storage risk reported',
    reserve: 'Low host reserve',
    budget: 'Budget exceeded',
    quota: 'Quota error',
    cleanup: 'Cleanup failed',
    sampling: 'Storage sampling failed · Replenishment stopped',
    unknown: 'Storage risk unknown',
  },
  dockerFree: (bytes, inodes) =>
    `Docker host free: ${bytes} · ${inodes} inodes`,
  layerPeak: (bytes, inodes) =>
    `Writable layer peak: ${bytes} · ${inodes} inodes`,
  softInodes: (inodes) => `Soft budget: ${inodes} inodes`,
  busyRunner: (slot, id) => `Slot ${slot} · Runner #${id} busy`,
  jobUnknown: 'Job name, PR/branch, elapsed time and logs: unknown',
  jobElapsed: (time) => `Elapsed: ${time}`,
  jobLogs: 'GitHub logs',
  apiBudget: (remaining, reset) =>
    `GitHub API · Estimated remaining: ${remaining} · Reset in: ${reset}`,
  cooldown: (time) =>
    `Rate limit: replenishment and cleanup API calls paused · Retry in ${time}`,
  reserve: (time) => `Cleanup reserve: replenishment paused · Retry in ${time}`,
  cleanupFailed: 'Cleanup incomplete · Retrying',
  pendingCleanup: (count, issue) =>
    `Pending cleanup: ${count}${issue ? ` · ${issue}` : ''}`,
  cleanupIssue: {
    identity: 'Unverified owner',
    access: 'Access or visibility error',
    timeout: 'Timed out',
    local: 'Local error',
    remote: 'Remote error',
  },
  slotRetry: 'Last report: slot replenishment in backoff',
  enableRunner: 'Enable runner',
  drainRunner: 'Drain runner',
  enable: 'Enable',
  enablingAction: 'Enabling…',
  bindWorkspace: 'Bind workspace',
  remove: 'Remove',
  confirmRemove: 'Confirm remove',
  cancel: 'Cancel',
  close: 'Close',
  copied: 'Copied',
  nodeActionUnsupported: (action) =>
    `${action} is not enabled on this worker gateway yet.`,
  workspacesTitle: (count) => `Bound external workspaces (${count})`,
  workspaceIsolationSession: 'session',
  workspaceIsolationWorkspace: 'workspace',
  effectiveModeFilesAndShell: 'Files + Shell (approval required)',
  effectiveModeFilesOnly: 'Files only',
  effectiveModeFilesAndShellHint:
    'Bound external workspaces can edit files and run foreground Shell commands on this node. Every remote Shell command requires approval (default or auto-edit; never yolo).',
  effectiveModeServerDisabledHint:
    'This node supports Shell (fg-shell/1), but External Workspace Shell is off on this server. Bound workspaces run in Files only mode until QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true is enabled.',
  effectiveModeServerDisabledInline:
    'Server External Workspace Shell is off — bound workspaces run in Files only mode (set QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true to enable).',
  effectiveModeNodeDisabledHint:
    'This node does not advertise Shell (fg-shell/1). Bound external workspaces run in Files only mode.',
  effectiveModeWorkspaceIsolationHint:
    'Workspace isolation allows file operations only. Foreground Shell requires session isolation.',
  sessionModeExternalFiles: 'External · Files only',
  sessionModeExternalFilesTooltip:
    'This external workspace session runs in Files only mode (remote Shell is not enabled).',
  sessionModeExternalShell: 'External · Files + Shell',
  sessionModeExternalShellTooltip:
    'This external workspace session supports files and foreground Shell commands (approval required).',
  sessionModeExternalShellDisabled: 'External · Shell unavailable',
  sessionModeExternalShellDisabledReason:
    'This session cannot start a new turn while Shell is unavailable. Check the worker’s Shell capability and the server policy.',
  placementTitle: 'Placement preview',
  placementDescription:
    'Inspect how the gateway scores eligible nodes before scheduling a session.',
  placementWorkspacePlaceholder: 'Workspace ID (optional)',
  placementCapabilitiesPlaceholder: 'Capabilities, comma-separated (optional)',
  placementPreviewButton: 'Preview placement',
  placementPreviewing: 'Previewing…',
  placementUnsupported:
    'Placement preview is not enabled on this worker gateway. Node status, pairing, and workspace binding remain available.',
  placementSelected: (nodeId) => `Selected node: ${nodeId}`,
  placementSelectedTag: 'Selected',
  placementNoSelection: 'No eligible node selected',
  placementScore: (score) => `score ${score.toFixed(3)}`,
  placementIneligible: (reason) => `ineligible: ${reason}`,
  placementEmptyCandidates: 'No candidate nodes returned.',
  pairingTitle: 'Add compute node',
  pairingDescription:
    'Run a command on the worker, then bind a workspace when it comes online.',
  pairingTabDeviceCode: 'Device code',
  pairingTabEnrollmentToken: 'Enrollment token',
  pairingDeviceCodeHint:
    'Start pairing by running qwen worker connect --server <gateway-address> on the remote device (use a gateway address reachable from that device), then enter and approve the code shown in its terminal. The CLI claims the pairing session and stores the device credentials.',
  pairingApproveSectionTitle: 'Approve or deny a device code',
  pairingUserCodeLabel: 'User code',
  pairingUserCodePlaceholder: 'ABCD-EFGH',
  pairingDisplayNameLabel: 'Device name (optional)',
  pairingDisplayNamePlaceholder: 'MacBook Pro / Build Box',
  pairingApprove: 'Approve',
  pairingApproving: 'Approving…',
  pairingDeny: 'Deny',
  pairingDenying: 'Denying…',
  pairingApprovedFeedback: (displayName) =>
    `Approved pairing for "${displayName}".`,
  pairingDeniedFeedback: 'Pairing request denied.',
  pairingExpiresIn: (countdown) => `Expires in ${countdown}`,
  pairingExpired: 'Expired',
  pairingInvalid:
    'This pairing is no longer valid. Go back to setup to pair again.',
  registrationSteps: ['Set up', 'Run command', 'Bind workspace'],
  gatewayAddress: 'Worker gateway URL',
  gatewayHint:
    'Use an HTTPS gateway reachable from the worker, or bridge a loopback gateway via an SSH reverse tunnel.',
  loopbackTunnelTitle: 'Connecting a remote machine?',
  loopbackTunnelDescription: (port) =>
    `This gateway uses a loopback address (port ${port}). Replace user@remote-host with the worker’s SSH login and run this command on the gateway host. Keep the tunnel open.`,
  loopbackTunnelCopyCommand: 'Copy SSH command',
  invalidEnrollmentToken:
    'The gateway returned an invalid enrollment token. Generate a new token and try again.',
  invalidSettings:
    'Enter a gateway URL (HTTPS or loopback HTTP) and an absolute project directory. Windows enrollment arguments (path or URL) cannot contain quotes, $, % or backticks.',
  waitingForWorker: 'Waiting for registration…',
  waitingForConnection: 'Registered. Waiting for the worker to connect…',
  checkFailed:
    'Cannot check registration. Retry or close and refresh the node list to bind manually.',
  editSettings: 'Back to setup',
  retry: 'Retry',
  enrollmentTokenDescription:
    'Run this command on the worker with Qwen Code installed. It contains a one-time token. Do not share it.',
  enrollmentGenerate: 'Generate enrollment token',
  enrollmentGenerating: 'Generating…',
  enrollmentCommandLabel: 'Quick-start command',
  enrollmentCopyToken: 'Copy token',
  enrollmentCopyCommand: 'Copy command',
  workspaceBindTitle: (nodeName) => `Bind workspace on ${nodeName}`,
  workspaceBindDescription:
    'Create a workspace from an existing directory on the remote worker.',
  workspaceAllowedRootsHint: 'Allowed roots (tap to fill):',
  workspacePathHint:
    'Enter a path under an allowed root. Probe to verify it; Create re-checks the directory before materializing.',
  workspacePathLabel: 'Remote directory path',
  workspacePathPlaceholder: '/path/to/repository',
  workspaceDisplayNameLabel: 'Workspace display name (optional)',
  workspaceDisplayNamePlaceholder: 'my-project',
  workspaceIsolationLabel: 'Isolation class',
  workspaceIsolationSessionHint:
    'Session isolation allows file operations. Foreground Shell requires worker support, server enablement and approval.',
  workspaceIsolationWorkspaceHint:
    'Workspace isolation supports file operations only, without foreground Shell.',
  workspaceCreateSummary: (nodeName, path, isolationLabel) =>
    `Will create on ${nodeName}: ${path} (${isolationLabel})`,
  workspaceProbe: 'Probe directory',
  workspaceProbing: 'Probing…',
  workspaceCreate: 'Create workspace',
  workspaceCreating: 'Creating…',
  workspaceProbeAllowed: (canonicalPath) =>
    canonicalPath
      ? `Directory verified and allowed: ${canonicalPath}`
      : 'Directory verified and allowed.',
  workspaceProbeBlocked: (reason) => {
    switch (reason) {
      case 'outside_allowed_roots':
        return 'This path is outside the worker’s allowed roots. Choose an allowed root or one of its subdirectories.';
      case 'not_found':
      case 'path_not_found':
        return 'Directory not found. Check the path and try again.';
      case 'not_a_directory':
        return 'This path is not a directory. Choose a folder.';
      case 'invalid_path':
        return 'Enter an absolute path to a directory on this worker.';
      case 'path_unreadable':
      case 'directory_unreadable':
        return 'The worker cannot read this path. Check its permissions.';
      case 'no_allowed_roots_configured':
        return 'This worker has no allowed roots configured.';
      case 'path_unsupported':
        return 'This path type is not supported, or the directory path exceeds 1024 characters.';
      case 'local_policy_denied':
        return 'The worker’s local policy does not allow access to this directory.';
      case 'path_too_long':
      case 'path_exceeds_1024_characters':
        return 'The directory path must be 1024 characters or fewer.';
      default:
        return `Directory unavailable: ${reason}`;
    }
  },
  workspaceCreatedFeedback: (workspaceId, mountRoot) =>
    `Workspace created: ${workspaceId} (${mountRoot})`,
  locationLabel: 'Location',
  locationManagedHost: 'Managed host (this computer)',
  locationNodeLabel: (displayName, platform, status) =>
    platform
      ? `${displayName} (${platform} · ${status})`
      : `${displayName} (${status})`,
  remoteDirectoryBrowseLoading: 'Loading remote directories…',
  remoteDirectoryBrowseEmpty: 'No subdirectories in this folder.',
  remoteDirectoryBrowseTruncated:
    'Only part of the subdirectories are shown. Enter a path manually and probe to select it.',
  remoteDirectoryBrowseUnsupported:
    'Directory browsing is not supported by this worker or gateway. Enter a path and probe it instead.',
  remoteDirectoryUp: 'Up',
  remoteDirectoryCurrent: 'Current directory',
  remoteDirectoryNodeOffline:
    'This device is offline. Reconnect it before browsing or creating a workspace.',
  remoteDirectoryNoRoots: 'This device has no allowed roots configured.',
  remoteDirectoryWorkspaceUnavailable:
    'Workspace was registered, but it is not yet ready for sessions.',
  personalWorkerNodesRetryLabel: 'Retry',
  existingWorkspaceDifferentIsolation: (existingLabel) =>
    `This directory is already bound to a workspace using isolation "${existingLabel}". Select "${existingLabel}" to reuse it or choose another directory.`,
  errDevicePairingDisabled:
    'Device code pairing is disabled on this gateway. Use an enrollment token instead.',
  errInvalidPairingCode: 'Pairing code must contain 8 valid characters.',
  errPairingNotFound: 'Pairing code was not found or has expired.',
  errPairingConsumed: 'This pairing session has already been claimed.',
  errPairingConflict: 'Pairing state changed concurrently. Please try again.',
  errPairingRateLimited: 'Too many pairing requests. Please wait and retry.',
  errWorkerOffline: 'The worker device is currently offline.',
  errRunnerChanged:
    'The runner report expired or changed. Refresh nodes and review the settings before enabling.',
  errRunnerPoolUnavailable:
    'This node or pool is already paired elsewhere. Disable the node, restore the original repository and pool ID if needed, and wait for it to report stopped; or pair a new node with a new pool ID.',
  errWorkerRevoked: 'This worker has been revoked. Refresh nodes.',
  errLocalPolicyDenied: 'The worker host policy rejected this directory path.',
  errManagementUnauthorized:
    'Management authentication is required for this worker gateway.',
  errActorRequired: 'Tenant or actor identity headers are missing.',
  errNetwork: 'Could not reach the worker gateway.',
  errGatewayRequestFailed:
    'The worker gateway could not complete the request. Please try again.',
  errTimeout: 'The worker gateway request timed out. Please try again.',
};

export const COMPUTE_NODES_MESSAGES_ZH: ComputeNodesMessages = {
  title: '远端计算节点',
  subtitle: '已配对的 Worker 设备、实时容量与选机预览',
  fleetTitle: 'GitHub Actions',
  refresh: '刷新节点',
  refreshing: '刷新中…',
  pairDevice: '配对设备',
  loading: '正在加载远端计算节点…',
  empty: '暂未配对远端设备。点击「配对设备」接入主机并挂载工作区。',
  loadFailed: '加载远端计算节点失败',
  summaryCounts: (online, total, draining) =>
    draining > 0
      ? `${online}/${total} 在线 · ${draining} 排空中`
      : `${online}/${total} 在线`,
  statusOnline: '在线',
  statusDraining: '排空中',
  statusOffline: '离线',
  statusRevoked: '已吊销',
  capacitySessions: (active, max) => `${active ?? 0}/${max} 会话`,
  capacityTurns: (active, max) => `${active ?? 0}/${max} 轮次`,
  capacityWeight: (weight) => `权重 ${weight}`,
  allowedRootsLabel: (roots) => `允许根目录：${roots.join(', ')}`,
  noCapacityReported: '当前网关未上报容量指标',
  probe: '探活',
  probing: '探活中…',
  drain: '排空',
  drainingAction: '排空中…',
  runnerDesired: (enabled) => (enabled ? 'Runner 已启用' : 'Runner 已禁用'),
  runnerReported: {
    running: '上报：运行中',
    stopped: '上报：已停止',
    draining: '上报：排空中',
    stale: '报告已过期',
  },
  runnerCapacity: (cpu, ram, disk, slots) =>
    `${cpu} 核 CPU · ${ram} 内存 · ${disk} 可用磁盘 · ${slots} 个槽位`,
  fleetSummary: (current, total) => `资源汇总 · 有效报告：${current}/${total}`,
  fleetUsage: (cpu, used, available, disk) =>
    `CPU 使用率：${cpu} · 已用内存：${used} · 可用内存：${available} · 磁盘总量：${disk}`,
  slotCounts: (busy, idle, failed, unknown, draining) =>
    `占用 ${busy} · 空闲 ${idle} · 异常 ${failed} · 未知 ${unknown} · 排空中（含前述槽位）：${draining}`,
  idleHint: '空闲不代表可调度。— 表示未知。',
  storageMode: { observe: '仅观测', soft: '软预算', hard: '请求硬配额' },
  storageQuota: {
    unknown: '配额未知',
    unsupported: '不支持配额',
    configured: 'Docker 配额已配置（未实测强制执行）',
  },
  storageRisk: {
    none: '未报告存储风险',
    reserve: '主机预留不足',
    budget: '超出预算',
    quota: '配额异常',
    cleanup: '清理失败',
    sampling: '存储采样失败，已停止补位',
    unknown: '存储风险未知',
  },
  dockerFree: (bytes, inodes) =>
    `Docker 主机可用：${bytes} · ${inodes} 个 inode`,
  layerPeak: (bytes, inodes) => `可写层峰值：${bytes} · ${inodes} 个 inode`,
  softInodes: (inodes) => `软预算：${inodes} 个 inode`,
  busyRunner: (slot, id) => `槽位 ${slot} · Runner #${id} 占用中`,
  jobUnknown: '作业名称、PR/分支、执行时长和日志：未知',
  jobElapsed: (time) => `已执行：${time}`,
  jobLogs: 'GitHub 日志',
  apiBudget: (remaining, reset) =>
    `GitHub API · 预计剩余：${remaining} · 距重置：${reset}`,
  cooldown: (time) => `限流：补位与清理 API 已暂停 · ${time} 后可重试`,
  reserve: (time) => `为清理预留配额，暂停补位 · ${time} 后可重试`,
  cleanupFailed: '清理未完成，将重试',
  pendingCleanup: (count, issue) =>
    `待清理：${count}${issue ? ` · ${issue}` : ''}`,
  cleanupIssue: {
    identity: '归属未确认',
    access: '访问或可见性异常',
    timeout: '超时',
    local: '本地错误',
    remote: '远端错误',
  },
  slotRetry: '上次报告：槽位补位处于退避等待中',
  enableRunner: '启用 Runner',
  drainRunner: '排空 Runner',
  enable: '启用',
  enablingAction: '启用中…',
  bindWorkspace: '绑定工作区',
  remove: '移除',
  confirmRemove: '确认移除',
  cancel: '取消',
  close: '关闭',
  copied: '已复制',
  nodeActionUnsupported: (action) =>
    `当前 Worker 网关暂未开启「${action}」接口。`,
  workspacesTitle: (count) => `已绑定外部工作区（${count}）`,
  workspaceIsolationSession: '会话隔离',
  workspaceIsolationWorkspace: '工作区隔离',
  effectiveModeFilesAndShell: '文件 + Shell（需审批）',
  effectiveModeFilesOnly: '仅文件',
  effectiveModeFilesAndShellHint:
    '绑定后的外部工作区可在此节点编辑文件并运行前台 Shell 命令。每条远程 Shell 命令均需审批（default 或 auto-edit，不支持 yolo）。',
  effectiveModeServerDisabledHint:
    '该节点支持 Shell（fg-shell/1），但当前服务端未开启外部工作区 Shell。绑定工作区将以「仅文件」模式运行，需设置 QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true 后才可启用。',
  effectiveModeServerDisabledInline:
    '服务端未开启外部工作区 Shell，绑定工作区当前仅支持文件操作（设置 QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true 后可启用）。',
  effectiveModeNodeDisabledHint:
    '该节点未上报 Shell（fg-shell/1）能力，绑定后的外部工作区将以「仅文件」模式运行。',
  effectiveModeWorkspaceIsolationHint:
    '工作区隔离（workspace）仅支持文件操作。使用前台 Shell 需要会话隔离（session）。',
  sessionModeExternalFiles: '外部工作区 · 仅文件',
  sessionModeExternalFilesTooltip:
    '此外部工作区会话运行于仅文件模式（未启用远程 Shell）。',
  sessionModeExternalShell: '外部工作区 · 文件 + Shell',
  sessionModeExternalShellTooltip:
    '此外部工作区会话支持文件操作与前台 Shell 命令（需审批）。',
  sessionModeExternalShellDisabled: '外部工作区 · Shell 不可用',
  sessionModeExternalShellDisabledReason:
    '当前会话无法使用 Shell，暂时无法提交新回合。请检查节点的 Shell 能力和服务端策略。',
  placementTitle: '容量选机预览',
  placementDescription:
    '在实际调度会话前预览网关对各候选节点的打分与过滤结果。',
  placementWorkspacePlaceholder: '工作区 ID（可选）',
  placementCapabilitiesPlaceholder: '所需能力，逗号分隔（可选）',
  placementPreviewButton: '预览选机',
  placementPreviewing: '预览中…',
  placementUnsupported:
    '当前 Worker 网关暂未开启容量选机预览；节点列表、设备配对与工作区绑定仍可正常使用。',
  placementSelected: (nodeId) => `命中节点：${nodeId}`,
  placementSelectedTag: '已选中',
  placementNoSelection: '暂无可调度节点',
  placementScore: (score) => `评分 ${score.toFixed(3)}`,
  placementIneligible: (reason) => `不可调度：${reason}`,
  placementEmptyCandidates: '网关未返回候选节点。',
  pairingTitle: '添加计算节点',
  pairingDescription: '在目标机器上运行命令，设备上线后即可绑定工作区。',
  pairingTabDeviceCode: '设备码配对',
  pairingTabEnrollmentToken: '注册令牌',
  pairingDeviceCodeHint:
    '请在远端设备执行 qwen worker connect --server <网关地址>（使用远端设备可访问的网关地址）发起配对，然后在下方填入并批准终端显示的配对码。设备凭据由 CLI 完成认领并保存。',
  pairingApproveSectionTitle: '批准或拒绝设备配对码',
  pairingUserCodeLabel: '设备配对码',
  pairingUserCodePlaceholder: 'ABCD-EFGH',
  pairingDisplayNameLabel: '设备名称（可选）',
  pairingDisplayNamePlaceholder: 'MacBook Pro / 编译机',
  pairingApprove: '批准',
  pairingApproving: '批准中…',
  pairingDeny: '拒绝',
  pairingDenying: '拒绝中…',
  pairingApprovedFeedback: (displayName) =>
    `已批准设备「${displayName}」配对。`,
  pairingDeniedFeedback: '已拒绝该设备配对请求。',
  pairingExpiresIn: (countdown) => `${countdown} 后过期`,
  pairingExpired: '已过期',
  pairingInvalid: '配对已失效，请返回设置重新配对。',
  registrationSteps: ['设置节点', '执行命令', '绑定工作区'],
  gatewayAddress: 'Worker 网关地址',
  gatewayHint:
    '请使用远端可访问的 HTTPS 网关地址，或通过 SSH 反向隧道转发本机回环地址。',
  loopbackTunnelTitle: '需要连接远端机器？',
  loopbackTunnelDescription: (port) =>
    `网关使用回环地址（端口 ${port}）。请将 user@remote-host 替换为远端 Worker 的 SSH 用户名和主机地址，在网关所在机器上执行命令，并保持隧道连接。`,
  loopbackTunnelCopyCommand: '复制 SSH 命令',
  invalidEnrollmentToken: '网关返回的注册令牌无效，请重新生成后再试。',
  invalidSettings:
    '请填写 HTTPS 或本机回环 HTTP 网关地址，以及项目目录的绝对路径。Windows 注册参数（路径或 URL）不能包含引号、$、% 或反引号。',
  waitingForWorker: '等待设备注册…',
  waitingForConnection: '设备已注册，等待上线…',
  checkFailed: '无法查询注册状态。请重试，或关闭后刷新节点列表并手动绑定。',
  editSettings: '返回设置',
  retry: '重试',
  enrollmentTokenDescription:
    '在已安装 Qwen Code 的目标机器上执行以下命令。命令含一次性令牌，请勿分享。',
  enrollmentGenerate: '生成一次性令牌',
  enrollmentGenerating: '生成中…',
  enrollmentCommandLabel: '一键启动命令',
  enrollmentCopyToken: '复制令牌',
  enrollmentCopyCommand: '复制命令',
  workspaceBindTitle: (nodeName) => `在 ${nodeName} 上绑定工作区`,
  workspaceBindDescription: '使用远程 Worker 上已有的目录创建工作区。',
  workspaceAllowedRootsHint: '允许的根目录（点击填入）：',
  workspacePathHint:
    '请输入允许根目录下的路径。可先探测校验；创建时会再次校验目录。',
  workspacePathLabel: '远端目录路径',
  workspacePathPlaceholder: '/path/to/repository',
  workspaceDisplayNameLabel: '工作区名称（可选）',
  workspaceDisplayNamePlaceholder: 'my-project',
  workspaceIsolationLabel: '隔离级别',
  workspaceIsolationSessionHint:
    '会话隔离支持文件操作。前台 Shell 需节点支持、服务端开启，并逐条审批命令。',
  workspaceIsolationWorkspaceHint:
    '工作区隔离仅支持文件操作，不支持前台 Shell。',
  workspaceCreateSummary: (nodeName, path, isolationLabel) =>
    `将在 ${nodeName} 的 ${path} 创建工作区（${isolationLabel}）`,
  workspaceProbe: '探测目录',
  workspaceProbing: '探测中…',
  workspaceCreate: '创建外部工作区',
  workspaceCreating: '创建中…',
  workspaceProbeAllowed: (canonicalPath) =>
    canonicalPath
      ? `目录校验通过且策略允许：${canonicalPath}`
      : '目录校验通过且策略允许。',
  workspaceProbeBlocked: (reason) => {
    switch (reason) {
      case 'outside_allowed_roots':
        return '该目录超出 Worker 允许的范围，请选择允许的根目录或其子目录。';
      case 'not_found':
      case 'path_not_found':
        return '目录不存在，请检查路径。';
      case 'not_a_directory':
        return '该路径不是目录，请选择文件夹。';
      case 'invalid_path':
        return '请输入该 Worker 上的绝对目录路径。';
      case 'path_unreadable':
      case 'directory_unreadable':
        return 'Worker 无法读取该路径，请检查权限。';
      case 'no_allowed_roots_configured':
        return '该 Worker 未配置允许的根目录。';
      case 'path_unsupported':
        return '暂不支持该路径类型，或目录路径超过 1024 个字符。';
      case 'local_policy_denied':
        return 'Worker 的本地策略不允许访问该目录。';
      case 'path_too_long':
      case 'path_exceeds_1024_characters':
        return '目录路径不能超过 1024 个字符。';
      default:
        return `目录不可用：${reason}`;
    }
  },
  workspaceCreatedFeedback: (workspaceId, mountRoot) =>
    `外部工作区已创建：${workspaceId}（${mountRoot}）`,
  locationLabel: '执行位置',
  locationManagedHost: '本机托管主机（当前电脑）',
  locationNodeLabel: (displayName, platform, status) =>
    platform
      ? `${displayName}（${platform} · ${status}）`
      : `${displayName}（${status}）`,
  remoteDirectoryBrowseLoading: '正在加载远端目录…',
  remoteDirectoryBrowseEmpty: '该目录下没有子目录。',
  remoteDirectoryBrowseTruncated:
    '仅显示部分子目录，可手动输入路径并探测以选中目录。',
  remoteDirectoryBrowseUnsupported:
    '当前 Worker 或网关暂不支持目录浏览，可手动输入路径并探测。',
  remoteDirectoryUp: '上一级',
  remoteDirectoryCurrent: '当前目录',
  remoteDirectoryNodeOffline:
    '该设备当前离线，请重新连接后再浏览目录或创建工作区。',
  remoteDirectoryNoRoots: '该设备未配置允许访问的根目录。',
  remoteDirectoryWorkspaceUnavailable: '工作区已注册，但尚未就绪以创建会话。',
  personalWorkerNodesRetryLabel: '重试',
  existingWorkspaceDifferentIsolation: (existingLabel) =>
    `此目录已有工作区。请选择“${existingLabel}”复用该工作区，或选择其他目录。`,
  errDevicePairingDisabled: '当前网关已关闭设备码配对，请改用一次性注册令牌。',
  errInvalidPairingCode: '配对码必须包含 8 位有效字符。',
  errPairingNotFound: '未找到该配对码或已过期。',
  errPairingConsumed: '该配对会话已被使用。',
  errPairingConflict: '配对状态已变更，请重试。',
  errPairingRateLimited: '配对请求过于频繁，请稍后重试。',
  errWorkerOffline: '目标 Worker 设备当前离线。',
  errRunnerChanged: 'Runner 报告已过期或已变更。请刷新节点并核对配置后再启用。',
  errRunnerPoolUnavailable:
    '节点或资源池已有其他绑定。请停用节点，必要时恢复原仓库和池 ID，并等待它上报已停止；或使用新池 ID 配对新节点。',
  errWorkerRevoked: '该 Worker 已被撤销，请刷新节点。',
  errLocalPolicyDenied: '远端设备本地安全策略拒绝访问该目录。',
  errManagementUnauthorized: '访问 Worker 网关管理接口需要有效的管理凭据。',
  errActorRequired: '缺少租户或操作者身份请求头。',
  errNetwork: '无法连接到 Worker 网关。',
  errGatewayRequestFailed: 'Worker 网关未能完成请求，请重试。',
  errTimeout: 'Worker 网关请求超时，请重试。',
};

export function getComputeNodesMessages(
  language: WebShellLanguage,
): ComputeNodesMessages {
  return language === 'zh-CN' || language === 'zh-TW'
    ? COMPUTE_NODES_MESSAGES_ZH
    : COMPUTE_NODES_MESSAGES_EN;
}

export function useComputeNodesMessages(): ComputeNodesMessages {
  const { language } = useI18n();
  return getComputeNodesMessages(language);
}

export function formatWorkerGatewayError(
  error: unknown,
  copy: ComputeNodesMessages,
  fallback?: string,
): string {
  if (isWorkerGatewayClientError(error)) {
    switch (error.code) {
      case 'personal_worker_device_pairing_disabled':
        return copy.errDevicePairingDisabled;
      case 'invalid_pairing_code':
        return copy.errInvalidPairingCode;
      case 'personal_worker_pairing_not_found':
        return copy.errPairingNotFound;
      case 'personal_worker_pairing_consumed':
        return copy.errPairingConsumed;
      case 'personal_worker_pairing_conflict':
        return copy.errPairingConflict;
      case 'personal_worker_pairing_rate_limited':
        return copy.errPairingRateLimited;
      case 'personal_worker_offline':
        return copy.errWorkerOffline;
      case 'runner_changed':
        return copy.errRunnerChanged;
      case 'runner_pool_unavailable':
        return copy.errRunnerPoolUnavailable;
      case 'worker_revoked':
        return copy.errWorkerRevoked;
      case 'local_policy_denied':
        return copy.errLocalPolicyDenied;
      case 'management_unauthorized':
        return copy.errManagementUnauthorized;
      case 'actor_required':
      case 'invalid_tenant':
        return copy.errActorRequired;
      case 'network_error':
        return `${copy.errNetwork} (${error.message})`;
      case 'worker_gateway_timeout':
        return copy.errTimeout;
      case 'worker_gateway_request_failed':
        return copy.errGatewayRequestFailed;
      default:
        return error.message || fallback || copy.loadFailed;
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback ?? copy.loadFailed;
}
