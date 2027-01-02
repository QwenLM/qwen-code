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
  sessionModeExternalUserControls: (controls: {
    terminal: boolean;
    userShell: boolean;
    filePreview: boolean;
  }) => string;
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
  errGatewayUnavailable: string;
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
  effectiveModeFilesAndShell: 'Files + Shell',
  effectiveModeFilesOnly: 'Files only',
  effectiveModeFilesAndShellHint:
    'Bound external workspaces can edit files and run foreground Shell commands on this node using the session’s approval policy.',
  effectiveModeServerDisabledHint:
    'This node supports Shell (fg-shell/1), but External Workspace Shell is off on this server. Bound workspaces run in Files only mode until QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true is enabled.',
  effectiveModeServerDisabledInline:
    'Server External Workspace Shell is off — bound workspaces run in Files only mode (set QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true to enable).',
  effectiveModeNodeDisabledHint:
    'This node does not advertise Shell (fg-shell/1). Bound external workspaces run in Files only mode.',
  effectiveModeWorkspaceIsolationHint:
    'Workspace isolation allows file operations only. Foreground Shell requires session isolation.',
  sessionModeExternalFiles: 'External · Agent files only',
  sessionModeExternalFilesTooltip:
    'Agent tools: files only (remote Shell is not enabled).',
  sessionModeExternalShell: 'External · Agent files + Shell',
  sessionModeExternalShellTooltip:
    'Agent tools: files and foreground Shell commands.',
  sessionModeExternalShellDisabled: 'External · Shell unavailable',
  sessionModeExternalShellDisabledReason:
    'This session cannot start a new turn while Shell is unavailable. Check the worker’s Shell capability and the server policy.',
  sessionModeExternalUserControls: ({ terminal, userShell, filePreview }) => {
    if (filePreview) {
      return `Your controls: read-only file preview. Interactive terminal: ${terminal ? 'available' : 'unavailable'}. Direct shell commands: ${userShell ? 'available' : 'unavailable'}.`;
    }
    if (terminal && userShell) {
      return 'Your controls: interactive terminal and direct shell commands available; file browser is unavailable.';
    }
    if (terminal) {
      return 'Your controls: interactive terminal available; file browser and direct shell commands are unavailable.';
    }
    if (userShell) {
      return 'Your controls: direct shell commands available; file browser and interactive terminal are unavailable.';
    }
    return 'Your controls: file browser, interactive terminal, and direct shell commands are unavailable.';
  },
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
    'Session isolation allows file operations. Foreground Shell requires worker support and server enablement, then follows the session approval policy.',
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
  errGatewayUnavailable:
    'The worker gateway is not running. Start it and try again.',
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
  effectiveModeFilesAndShell: '文件 + Shell',
  effectiveModeFilesOnly: '仅文件',
  effectiveModeFilesAndShellHint:
    '绑定后的外部工作区可在此节点编辑文件并按会话审批策略运行前台 Shell 命令。',
  effectiveModeServerDisabledHint:
    '该节点支持 Shell（fg-shell/1），但当前服务端未开启外部工作区 Shell。绑定工作区将以「仅文件」模式运行，需设置 QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true 后才可启用。',
  effectiveModeServerDisabledInline:
    '服务端未开启外部工作区 Shell，绑定工作区当前仅支持文件操作（设置 QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true 后可启用）。',
  effectiveModeNodeDisabledHint:
    '该节点未上报 Shell（fg-shell/1）能力，绑定后的外部工作区将以「仅文件」模式运行。',
  effectiveModeWorkspaceIsolationHint:
    '工作区隔离（workspace）仅支持文件操作。使用前台 Shell 需要会话隔离（session）。',
  sessionModeExternalFiles: '外部工作区 · 仅 Agent 文件',
  sessionModeExternalFilesTooltip:
    'Agent 工具：仅支持文件操作（未启用远程 Shell）。',
  sessionModeExternalShell: '外部工作区 · Agent 文件 + Shell',
  sessionModeExternalShellTooltip:
    'Agent 工具：支持文件操作与前台 Shell 命令。',
  sessionModeExternalShellDisabled: '外部工作区 · Shell 不可用',
  sessionModeExternalShellDisabledReason:
    '当前会话无法使用 Shell，暂时无法提交新回合。请检查节点的 Shell 能力和服务端策略。',
  sessionModeExternalUserControls: ({ terminal, userShell, filePreview }) => {
    if (filePreview) {
      return `当前界面：文件仅供只读预览。交互式终端：${terminal ? '可用' : '不可用'}。直接 Shell 命令：${userShell ? '可用' : '不可用'}。`;
    }
    if (terminal && userShell) {
      return '当前界面：支持交互式终端和直接 Shell 命令；不支持文件浏览。';
    }
    if (terminal) {
      return '当前界面：支持交互式终端；不支持文件浏览和直接 Shell 命令。';
    }
    if (userShell) {
      return '当前界面：支持直接 Shell 命令；不支持文件浏览和交互式终端。';
    }
    return '当前界面：不支持文件浏览、交互式终端和直接 Shell 命令。';
  },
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
    '会话隔离支持文件操作。前台 Shell 需节点支持、服务端开启，并按会话审批策略执行命令。',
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
  errGatewayUnavailable: 'Worker 网关未在运行，请启动后重试。',
  errTimeout: 'Worker 网关请求超时，请重试。',
};

export const COMPUTE_NODES_MESSAGES_ZH_TW: ComputeNodesMessages = {
  title: '遠端計算節點',
  subtitle: '已配對的 Worker 裝置、即時容量與選機預覽',
  fleetTitle: 'GitHub Actions',
  refresh: '重新整理節點',
  refreshing: '重新整理中…',
  pairDevice: '配對裝置',
  loading: '正在載入遠端計算節點…',
  empty: '暫未配對遠端裝置。點選「配對裝置」接入主機並掛載工作區。',
  loadFailed: '載入遠端計算節點失敗',
  summaryCounts: (online, total, draining) =>
    draining > 0
      ? `${online}/${total} 線上 · ${draining} 排空中`
      : `${online}/${total} 線上`,
  statusOnline: '線上',
  statusDraining: '排空中',
  statusOffline: '離線',
  statusRevoked: '已撤銷',
  capacitySessions: (active, max) => `${active ?? 0}/${max} 會話`,
  capacityTurns: (active, max) => `${active ?? 0}/${max} 輪次`,
  capacityWeight: (weight) => `權重 ${weight}`,
  allowedRootsLabel: (roots) => `允許根目錄：${roots.join(', ')}`,
  noCapacityReported: '當前閘道未上報容量指標',
  probe: '探活',
  probing: '探活中…',
  drain: '排空',
  drainingAction: '排空中…',
  runnerDesired: (enabled) => (enabled ? 'Runner 已啟用' : 'Runner 已禁用'),
  runnerReported: {
    running: '上報：執行中',
    stopped: '上報：已停止',
    draining: '上報：排空中',
    stale: '報告已過期',
  },
  runnerCapacity: (cpu, ram, disk, slots) =>
    `${cpu} 核 CPU · ${ram} 記憶體 · ${disk} 可用磁碟 · ${slots} 個槽位`,
  fleetSummary: (current, total) => `資源彙總 · 有效報告：${current}/${total}`,
  fleetUsage: (cpu, used, available, disk) =>
    `CPU 使用率：${cpu} · 已用記憶體：${used} · 可用記憶體：${available} · 磁碟總量：${disk}`,
  slotCounts: (busy, idle, failed, unknown, draining) =>
    `佔用 ${busy} · 空閒 ${idle} · 異常 ${failed} · 未知 ${unknown} · 排空中（含前述槽位）：${draining}`,
  idleHint: '空閒不代表可排程。— 表示未知。',
  storageMode: { observe: '僅觀測', soft: '軟預算', hard: '請求硬配額' },
  storageQuota: {
    unknown: '配額未知',
    unsupported: '不支援配額',
    configured: 'Docker 配額已配置（未實測強制執行）',
  },
  storageRisk: {
    none: '未報告儲存風險',
    reserve: '主機預留不足',
    budget: '超出預算',
    quota: '配額異常',
    cleanup: '清理失敗',
    sampling: '儲存取樣失敗，已停止補位',
    unknown: '儲存風險未知',
  },
  dockerFree: (bytes, inodes) =>
    `Docker 主機可用：${bytes} · ${inodes} 個 inode`,
  layerPeak: (bytes, inodes) => `可寫層峰值：${bytes} · ${inodes} 個 inode`,
  softInodes: (inodes) => `軟預算：${inodes} 個 inode`,
  busyRunner: (slot, id) => `槽位 ${slot} · Runner #${id} 佔用中`,
  jobUnknown: '作業名稱、PR/分支、執行時長和日誌：未知',
  jobElapsed: (time) => `已執行：${time}`,
  jobLogs: 'GitHub 日誌',
  apiBudget: (remaining, reset) =>
    `GitHub API · 預計剩餘：${remaining} · 距重置：${reset}`,
  cooldown: (time) => `限流：補位與清理 API 已暫停 · ${time} 後可重試`,
  reserve: (time) => `為清理預留配額，暫停補位 · ${time} 後可重試`,
  cleanupFailed: '清理未完成，將重試',
  pendingCleanup: (count, issue) =>
    `待清理：${count}${issue ? ` · ${issue}` : ''}`,
  cleanupIssue: {
    identity: '歸屬未確認',
    access: '存取或可見性異常',
    timeout: '逾時',
    local: '本機錯誤',
    remote: '遠端錯誤',
  },
  slotRetry: '上次報告：槽位補位處於退避等待中',
  enableRunner: '啟用 Runner',
  drainRunner: '排空 Runner',
  enable: '啟用',
  enablingAction: '啟用中…',
  bindWorkspace: '繫結工作區',
  remove: '移除',
  confirmRemove: '確認移除',
  cancel: '取消',
  close: '關閉',
  copied: '已複製',
  nodeActionUnsupported: (action) =>
    `當前 Worker 閘道暫未開啟「${action}」介面。`,
  workspacesTitle: (count) => `已繫結外部工作區（${count}）`,
  workspaceIsolationSession: '會話隔離',
  workspaceIsolationWorkspace: '工作區隔離',
  effectiveModeFilesAndShell: '檔案 + Shell',
  effectiveModeFilesOnly: '僅檔案',
  effectiveModeFilesAndShellHint:
    '繫結後的外部工作區可在此節點編輯檔案並依會話審批策略執行前臺 Shell 命令。',
  effectiveModeServerDisabledHint:
    '該節點支援 Shell（fg-shell/1），但當前服務端未開啟外部工作區 Shell。繫結工作區將以「僅檔案」模式執行，需設定 QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true 後才可啟用。',
  effectiveModeServerDisabledInline:
    '服務端未開啟外部工作區 Shell，繫結工作區當前僅支援檔案操作（設定 QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true 後可啟用）。',
  effectiveModeNodeDisabledHint:
    '該節點未上報 Shell（fg-shell/1）能力，繫結後的外部工作區將以「僅檔案」模式執行。',
  effectiveModeWorkspaceIsolationHint:
    '工作區隔離（workspace）僅支援檔案操作。使用前臺 Shell 需要會話隔離（session）。',
  sessionModeExternalFiles: '外部工作區 · 僅 Agent 檔案',
  sessionModeExternalFilesTooltip:
    'Agent 工具：僅支援檔案操作（未啟用遠端 Shell）。',
  sessionModeExternalShell: '外部工作區 · Agent 檔案 + Shell',
  sessionModeExternalShellTooltip:
    'Agent 工具：支援檔案操作與前臺 Shell 命令。',
  sessionModeExternalShellDisabled: '外部工作區 · Shell 不可用',
  sessionModeExternalShellDisabledReason:
    '當前會話無法使用 Shell，暫時無法提交新回合。請檢查節點的 Shell 能力和服務端策略。',
  sessionModeExternalUserControls: ({ terminal, userShell, filePreview }) => {
    if (filePreview) {
      return `當前介面：檔案僅供唯讀預覽。互動式終端機：${terminal ? '可用' : '不可用'}。直接 Shell 命令：${userShell ? '可用' : '不可用'}。`;
    }
    if (terminal && userShell) {
      return '當前介面：支援互動式終端機和直接 Shell 命令；不支援檔案瀏覽。';
    }
    if (terminal) {
      return '當前介面：支援互動式終端機；不支援檔案瀏覽和直接 Shell 命令。';
    }
    if (userShell) {
      return '當前介面：支援直接 Shell 命令；不支援檔案瀏覽和互動式終端機。';
    }
    return '當前介面：不支援檔案瀏覽、互動式終端機和直接 Shell 命令。';
  },
  placementTitle: '容量選機預覽',
  placementDescription:
    '在實際排程會話前預覽閘道對各候選節點的打分與過濾結果。',
  placementWorkspacePlaceholder: '工作區 ID（可選）',
  placementCapabilitiesPlaceholder: '所需能力，逗號分隔（可選）',
  placementPreviewButton: '預覽選機',
  placementPreviewing: '預覽中…',
  placementUnsupported:
    '當前 Worker 閘道暫未開啟容量選機預覽；節點列表、裝置配對與工作區繫結仍可正常使用。',
  placementSelected: (nodeId) => `命中節點：${nodeId}`,
  placementSelectedTag: '已選中',
  placementNoSelection: '暫無可排程節點',
  placementScore: (score) => `評分 ${score.toFixed(3)}`,
  placementIneligible: (reason) => `不可排程：${reason}`,
  placementEmptyCandidates: '閘道未返回候選節點。',
  pairingTitle: '新增計算節點',
  pairingDescription: '在目標機器上執行命令，裝置上線後即可繫結工作區。',
  pairingTabDeviceCode: '裝置碼配對',
  pairingTabEnrollmentToken: '註冊令牌',
  pairingDeviceCodeHint:
    '請在遠端裝置執行 qwen worker connect --server <閘道地址>（使用遠端裝置可訪問的閘道地址）發起配對，然後在下方填入並批准終端顯示的配對碼。裝置憑證由 CLI 完成認領並儲存。',
  pairingApproveSectionTitle: '批准或拒絕裝置配對碼',
  pairingUserCodeLabel: '裝置配對碼',
  pairingUserCodePlaceholder: 'ABCD-EFGH',
  pairingDisplayNameLabel: '裝置名稱（可選）',
  pairingDisplayNamePlaceholder: 'MacBook Pro / 編譯機',
  pairingApprove: '批准',
  pairingApproving: '批准中…',
  pairingDeny: '拒絕',
  pairingDenying: '拒絕中…',
  pairingApprovedFeedback: (displayName) =>
    `已批准裝置「${displayName}」配對。`,
  pairingDeniedFeedback: '已拒絕該裝置配對請求。',
  pairingExpiresIn: (countdown) => `${countdown} 後過期`,
  pairingExpired: '已過期',
  pairingInvalid: '配對已失效，請返回設定重新配對。',
  registrationSteps: ['設定節點', '執行命令', '繫結工作區'],
  gatewayAddress: 'Worker 閘道地址',
  gatewayHint:
    '請使用遠端可訪問的 HTTPS 閘道地址，或透過 SSH 反向隧道轉發本機迴環地址。',
  loopbackTunnelTitle: '需要連線遠端機器？',
  loopbackTunnelDescription: (port) =>
    `閘道使用迴環地址（埠 ${port}）。請將 user@remote-host 替換為遠端 Worker 的 SSH 使用者名稱和主機地址，在閘道所在機器上執行命令，並保持隧道連線。`,
  loopbackTunnelCopyCommand: '複製 SSH 命令',
  invalidEnrollmentToken: '閘道返回的註冊令牌無效，請重新生成後再試。',
  invalidSettings:
    '請填寫 HTTPS 或本機迴環 HTTP 閘道地址，以及專案目錄的絕對路徑。Windows 註冊引數（路徑或 URL）不能包含引號、$、% 或反引號。',
  waitingForWorker: '等待裝置註冊…',
  waitingForConnection: '裝置已註冊，等待上線…',
  checkFailed: '無法查詢註冊狀態。請重試，或關閉後重新整理節點列表並手動繫結。',
  editSettings: '返回設定',
  retry: '重試',
  enrollmentTokenDescription:
    '在已安裝 Qwen Code 的目標機器上執行以下命令。命令含一次性令牌，請勿分享。',
  enrollmentGenerate: '生成一次性令牌',
  enrollmentGenerating: '生成中…',
  enrollmentCommandLabel: '一鍵啟動命令',
  enrollmentCopyToken: '複製令牌',
  enrollmentCopyCommand: '複製命令',
  workspaceBindTitle: (nodeName) => `在 ${nodeName} 上繫結工作區`,
  workspaceBindDescription: '使用遠端 Worker 上已有的目錄建立工作區。',
  workspaceAllowedRootsHint: '允許的根目錄（點選填入）：',
  workspacePathHint:
    '請輸入允許根目錄下的路徑。可先探測校驗；建立時會再次校驗目錄。',
  workspacePathLabel: '遠端目錄路徑',
  workspacePathPlaceholder: '/path/to/repository',
  workspaceDisplayNameLabel: '工作區名稱（可選）',
  workspaceDisplayNamePlaceholder: 'my-project',
  workspaceIsolationLabel: '隔離級別',
  workspaceIsolationSessionHint:
    '會話隔離支援檔案操作。前臺 Shell 需節點支援、服務端開啟，並依會話審批策略執行命令。',
  workspaceIsolationWorkspaceHint:
    '工作區隔離僅支援檔案操作，不支援前臺 Shell。',
  workspaceCreateSummary: (nodeName, path, isolationLabel) =>
    `將在 ${nodeName} 的 ${path} 建立工作區（${isolationLabel}）`,
  workspaceProbe: '探測目錄',
  workspaceProbing: '探測中…',
  workspaceCreate: '建立外部工作區',
  workspaceCreating: '建立中…',
  workspaceProbeAllowed: (canonicalPath) =>
    canonicalPath
      ? `目錄校驗通過且策略允許：${canonicalPath}`
      : '目錄校驗通過且策略允許。',
  workspaceProbeBlocked: (reason) => {
    switch (reason) {
      case 'outside_allowed_roots':
        return '該目錄超出 Worker 允許的範圍，請選擇允許的根目錄或其子目錄。';
      case 'not_found':
      case 'path_not_found':
        return '目錄不存在，請檢查路徑。';
      case 'not_a_directory':
        return '該路徑不是目錄，請選擇資料夾。';
      case 'invalid_path':
        return '請輸入該 Worker 上的絕對目錄路徑。';
      case 'path_unreadable':
      case 'directory_unreadable':
        return 'Worker 無法讀取該路徑，請檢查權限。';
      case 'no_allowed_roots_configured':
        return '該 Worker 未配置允許的根目錄。';
      case 'path_unsupported':
        return '暫不支援該路徑型別，或目錄路徑超過 1024 個字元。';
      case 'local_policy_denied':
        return 'Worker 的本機策略不允許訪問該目錄。';
      case 'path_too_long':
      case 'path_exceeds_1024_characters':
        return '目錄路徑不能超過 1024 個字元。';
      default:
        return `目錄不可用：${reason}`;
    }
  },
  workspaceCreatedFeedback: (workspaceId, mountRoot) =>
    `外部工作區已建立：${workspaceId}（${mountRoot}）`,
  locationLabel: '執行位置',
  locationManagedHost: '本機託管主機（當前電腦）',
  locationNodeLabel: (displayName, platform, status) =>
    platform
      ? `${displayName}（${platform} · ${status}）`
      : `${displayName}（${status}）`,
  remoteDirectoryBrowseLoading: '正在載入遠端目錄…',
  remoteDirectoryBrowseEmpty: '該目錄下沒有子目錄。',
  remoteDirectoryBrowseTruncated:
    '僅顯示部分子目錄，可手動輸入路徑並探測以選中目錄。',
  remoteDirectoryBrowseUnsupported:
    '當前 Worker 或閘道暫不支援目錄瀏覽，可手動輸入路徑並探測。',
  remoteDirectoryUp: '上一級',
  remoteDirectoryCurrent: '當前目錄',
  remoteDirectoryNodeOffline:
    '該裝置當前離線，請重新連線後再瀏覽目錄或建立工作區。',
  remoteDirectoryNoRoots: '該裝置未配置允許訪問的根目錄。',
  remoteDirectoryWorkspaceUnavailable: '工作區已註冊，但尚未就緒以建立會話。',
  personalWorkerNodesRetryLabel: '重試',
  existingWorkspaceDifferentIsolation: (existingLabel) =>
    `此目錄已有工作區。請選擇“${existingLabel}”複用該工作區，或選擇其他目錄。`,
  errDevicePairingDisabled: '當前閘道已關閉裝置碼配對，請改用一次性註冊令牌。',
  errInvalidPairingCode: '配對碼必須包含 8 位有效字元。',
  errPairingNotFound: '未找到該配對碼或已過期。',
  errPairingConsumed: '該配對會話已被使用。',
  errPairingConflict: '配對狀態已變更，請重試。',
  errPairingRateLimited: '配對請求過於頻繁，請稍後重試。',
  errWorkerOffline: '目標 Worker 裝置當前離線。',
  errRunnerChanged:
    'Runner 報告已過期或已變更。請重新整理節點並核對配置後再啟用。',
  errRunnerPoolUnavailable:
    '節點或資源池已有其他繫結。請停用節點，必要時恢復原倉庫和池 ID，並等待它上報已停止；或使用新池 ID 配對新節點。',
  errWorkerRevoked: '該 Worker 已被撤銷，請重新整理節點。',
  errLocalPolicyDenied: '遠端裝置本機安全策略拒絕訪問該目錄。',
  errManagementUnauthorized: '訪問 Worker 閘道管理介面需要有效的管理憑證。',
  errActorRequired: '缺少租戶或操作者身份標頭。',
  errNetwork: '無法連線到 Worker 閘道。',
  errGatewayRequestFailed: 'Worker 閘道未能完成請求，請重試。',
  errGatewayUnavailable: 'Worker 閘道未在執行，請啟動後重試。',
  errTimeout: 'Worker 閘道請求超時，請重試。',
};

const messagesByLanguage: Record<WebShellLanguage, ComputeNodesMessages> = {
  en: COMPUTE_NODES_MESSAGES_EN,
  'zh-CN': COMPUTE_NODES_MESSAGES_ZH,
  'zh-TW': COMPUTE_NODES_MESSAGES_ZH_TW,
  ja: {
    ...COMPUTE_NODES_MESSAGES_EN,
    sessionModeExternalUserControls: ({ terminal, userShell, filePreview }) =>
      `ユーザー操作：${filePreview ? 'ファイルは読み取り専用でプレビューできます。' : 'ファイルは閲覧できません。'}対話型ターミナル：${terminal ? '利用可能' : '利用不可'}。シェルコマンドの直接実行：${userShell ? '利用可能' : '利用不可'}。`,
  },
  ru: {
    ...COMPUTE_NODES_MESSAGES_EN,
    sessionModeExternalUserControls: ({ terminal, userShell, filePreview }) =>
      `Ваши возможности: ${filePreview ? 'предпросмотр файлов только для чтения' : 'просмотр файлов недоступен'}. Интерактивный терминал: ${terminal ? 'доступен' : 'недоступен'}. Прямой запуск команд оболочки: ${userShell ? 'доступен' : 'недоступен'}.`,
  },
  ar: {
    ...COMPUTE_NODES_MESSAGES_EN,
    sessionModeExternalUserControls: ({ terminal, userShell, filePreview }) =>
      `عناصر التحكم: ${filePreview ? 'معاينة الملفات للقراءة فقط' : 'تصفح الملفات غير متاح'}. الطرفية التفاعلية: ${terminal ? 'متاحة' : 'غير متاحة'}. تنفيذ أوامر الصدفة مباشرة: ${userShell ? 'متاح' : 'غير متاح'}.`,
  },
};

export function getComputeNodesMessages(
  language: WebShellLanguage,
): ComputeNodesMessages {
  return messagesByLanguage[language] ?? COMPUTE_NODES_MESSAGES_EN;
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
      case 'worker_gateway_unavailable':
        return copy.errGatewayUnavailable;
      default:
        return error.message || fallback || copy.loadFailed;
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback ?? copy.loadFailed;
}
