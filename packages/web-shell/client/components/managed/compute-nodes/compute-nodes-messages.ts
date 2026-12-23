/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n, type WebShellLanguage } from '../../../i18n';
import {
  isWorkerGatewayClientError,
  type DeviceCodePollStatus,
} from './worker-gateway-client';

export interface ComputeNodesMessages {
  title: string;
  subtitle: string;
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
  enable: string;
  enablingAction: string;
  bindWorkspace: string;
  remove: string;
  confirmRemove: string;
  cancel: string;
  close: string;
  copy: string;
  copied: string;
  nodeActionUnsupported: (action: string) => string;
  workspacesTitle: (count: number) => string;
  workspaceIsolationSession: string;
  workspaceIsolationWorkspace: string;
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
  pairingGenerateSectionTitle: string;
  pairingStartDeviceCode: string;
  pairingStarting: string;
  pairingExpiresIn: (countdown: string) => string;
  pairingExpired: string;
  pairingPollNow: string;
  pairingPolling: string;
  pairingPairedNode: (nodeId: string, displayName: string) => string;
  pairingPollStatus: (status: DeviceCodePollStatus) => string;
  enrollmentTokenDescription: string;
  enrollmentGenerate: string;
  enrollmentGenerating: string;
  enrollmentTokenLabel: string;
  enrollmentCommandLabel: string;
  enrollmentCopyToken: string;
  enrollmentCopyCommand: string;
  // Workspace bind dialog
  workspaceBindTitle: (nodeName: string) => string;
  workspaceBindDescription: string;
  workspaceAllowedRootsHint: string;
  workspacePathLabel: string;
  workspacePathPlaceholder: string;
  workspaceDisplayNameLabel: string;
  workspaceDisplayNamePlaceholder: string;
  workspaceIsolationLabel: string;
  workspaceProbe: string;
  workspaceProbing: string;
  workspaceCreate: string;
  workspaceCreating: string;
  workspaceProbeAllowed: (canonicalPath?: string) => string;
  workspaceProbeBlocked: (reason: string) => string;
  workspaceCreatedFeedback: (workspaceId: string, mountRoot: string) => string;
  // Friendly error messages
  errDevicePairingDisabled: string;
  errInvalidPairingCode: string;
  errPairingNotFound: string;
  errPairingConsumed: string;
  errPairingConflict: string;
  errPairingRateLimited: string;
  errWorkerOffline: string;
  errLocalPolicyDenied: string;
  errManagementUnauthorized: string;
  errActorRequired: string;
  errNetwork: string;
}

export const COMPUTE_NODES_MESSAGES_EN: ComputeNodesMessages = {
  title: 'Remote compute nodes',
  subtitle: 'Paired worker devices, live capacity, and placement preview',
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
  enable: 'Enable',
  enablingAction: 'Enabling…',
  bindWorkspace: 'Bind workspace',
  remove: 'Remove',
  confirmRemove: 'Confirm remove',
  cancel: 'Cancel',
  close: 'Close',
  copy: 'Copy',
  copied: 'Copied',
  nodeActionUnsupported: (action) =>
    `${action} is not enabled on this worker gateway yet.`,
  workspacesTitle: (count) => `Bound external workspaces (${count})`,
  workspaceIsolationSession: 'session',
  workspaceIsolationWorkspace: 'workspace',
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
  pairingTitle: 'Pair remote worker device',
  pairingDescription:
    'Approve a device code shown on your machine or generate a one-time enrollment token.',
  pairingTabDeviceCode: 'Device code',
  pairingTabEnrollmentToken: 'Enrollment token',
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
  pairingGenerateSectionTitle: 'Start a browser-monitored device code session',
  pairingStartDeviceCode: 'Generate device code',
  pairingStarting: 'Generating…',
  pairingExpiresIn: (countdown) => `Expires in ${countdown}`,
  pairingExpired: 'Expired',
  pairingPollNow: 'Poll now',
  pairingPolling: 'Polling…',
  pairingPairedNode: (nodeId, displayName) =>
    `Device paired: ${displayName} (${nodeId})`,
  pairingPollStatus: (status) => {
    switch (status) {
      case 'approved':
        return 'Approved';
      case 'denied':
        return 'Denied';
      case 'expired':
        return 'Expired';
      default:
        return 'Waiting for approval';
    }
  },
  enrollmentTokenDescription:
    'Issue a short-lived one-time token and run the command on your remote host.',
  enrollmentGenerate: 'Generate enrollment token',
  enrollmentGenerating: 'Generating…',
  enrollmentTokenLabel: 'One-time enrollment token',
  enrollmentCommandLabel: 'Quick-start command',
  enrollmentCopyToken: 'Copy token',
  enrollmentCopyCommand: 'Copy command',
  workspaceBindTitle: (nodeName) => `Bind workspace on ${nodeName}`,
  workspaceBindDescription:
    'Probe a host directory on the remote worker, then materialize it as an external workspace.',
  workspaceAllowedRootsHint: 'Allowed roots (tap to fill):',
  workspacePathLabel: 'Remote directory path',
  workspacePathPlaceholder: '/path/to/repository',
  workspaceDisplayNameLabel: 'Workspace display name (optional)',
  workspaceDisplayNamePlaceholder: 'my-project',
  workspaceIsolationLabel: 'Isolation class',
  workspaceProbe: 'Probe directory',
  workspaceProbing: 'Probing…',
  workspaceCreate: 'Create workspace',
  workspaceCreating: 'Creating…',
  workspaceProbeAllowed: (canonicalPath) =>
    canonicalPath
      ? `Directory verified and allowed: ${canonicalPath}`
      : 'Directory verified and allowed.',
  workspaceProbeBlocked: (reason) => `Directory unavailable: ${reason}`,
  workspaceCreatedFeedback: (workspaceId, mountRoot) =>
    `Workspace created: ${workspaceId} (${mountRoot})`,
  errDevicePairingDisabled:
    'Device code pairing is disabled on this gateway. Use an enrollment token instead.',
  errInvalidPairingCode: 'Pairing code must contain 8 valid characters.',
  errPairingNotFound: 'Pairing code was not found or has expired.',
  errPairingConsumed: 'This pairing session has already been claimed.',
  errPairingConflict: 'Pairing state changed concurrently. Please try again.',
  errPairingRateLimited: 'Too many pairing requests. Please wait and retry.',
  errWorkerOffline: 'The worker device is currently offline.',
  errLocalPolicyDenied: 'The worker host policy rejected this directory path.',
  errManagementUnauthorized:
    'Management authentication is required for this worker gateway.',
  errActorRequired: 'Tenant or actor identity headers are missing.',
  errNetwork: 'Could not reach the worker gateway.',
};

export const COMPUTE_NODES_MESSAGES_ZH: ComputeNodesMessages = {
  title: '远端计算节点',
  subtitle: '已配对的 Worker 设备、实时容量与选机预览',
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
  enable: '启用',
  enablingAction: '启用中…',
  bindWorkspace: '绑定工作区',
  remove: '移除',
  confirmRemove: '确认移除',
  cancel: '取消',
  close: '关闭',
  copy: '复制',
  copied: '已复制',
  nodeActionUnsupported: (action) =>
    `当前 Worker 网关暂未开启「${action}」接口。`,
  workspacesTitle: (count) => `已绑定外部工作区（${count}）`,
  workspaceIsolationSession: '会话隔离',
  workspaceIsolationWorkspace: '工作区隔离',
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
  pairingTitle: '配对远端 Worker 设备',
  pairingDescription:
    '批准终端展示的设备配对码，或生成一次性注册令牌接入设备。',
  pairingTabDeviceCode: '设备码配对',
  pairingTabEnrollmentToken: '注册令牌',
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
  pairingGenerateSectionTitle: '发起并轮询新的设备码会话',
  pairingStartDeviceCode: '生成设备码',
  pairingStarting: '生成中…',
  pairingExpiresIn: (countdown) => `${countdown} 后过期`,
  pairingExpired: '已过期',
  pairingPollNow: '立即轮询',
  pairingPolling: '轮询中…',
  pairingPairedNode: (nodeId, displayName) =>
    `设备已配对：${displayName}（${nodeId}）`,
  pairingPollStatus: (status) => {
    switch (status) {
      case 'approved':
        return '已批准';
      case 'denied':
        return '已拒绝';
      case 'expired':
        return '已过期';
      default:
        return '等待批准';
    }
  },
  enrollmentTokenDescription:
    '生成短时效一次性令牌，并在目标主机上执行以下命令完成注册。',
  enrollmentGenerate: '生成一次性令牌',
  enrollmentGenerating: '生成中…',
  enrollmentTokenLabel: '一次性注册令牌',
  enrollmentCommandLabel: '一键启动命令',
  enrollmentCopyToken: '复制令牌',
  enrollmentCopyCommand: '复制命令',
  workspaceBindTitle: (nodeName) => `在 ${nodeName} 上绑定工作区`,
  workspaceBindDescription:
    '先探测远端主机目录是否可用，再将其物化为外部托管工作区。',
  workspaceAllowedRootsHint: '允许的根目录（点击填入）：',
  workspacePathLabel: '远端目录路径',
  workspacePathPlaceholder: '/path/to/repository',
  workspaceDisplayNameLabel: '工作区名称（可选）',
  workspaceDisplayNamePlaceholder: 'my-project',
  workspaceIsolationLabel: '隔离级别',
  workspaceProbe: '探测目录',
  workspaceProbing: '探测中…',
  workspaceCreate: '创建外部工作区',
  workspaceCreating: '创建中…',
  workspaceProbeAllowed: (canonicalPath) =>
    canonicalPath
      ? `目录校验通过且策略允许：${canonicalPath}`
      : '目录校验通过且策略允许。',
  workspaceProbeBlocked: (reason) => `目录不可用：${reason}`,
  workspaceCreatedFeedback: (workspaceId, mountRoot) =>
    `外部工作区已创建：${workspaceId}（${mountRoot}）`,
  errDevicePairingDisabled: '当前网关已关闭设备码配对，请改用一次性注册令牌。',
  errInvalidPairingCode: '配对码必须包含 8 位有效字符。',
  errPairingNotFound: '未找到该配对码或已过期。',
  errPairingConsumed: '该配对会话已被使用。',
  errPairingConflict: '配对状态已变更，请重试。',
  errPairingRateLimited: '配对请求过于频繁，请稍后重试。',
  errWorkerOffline: '目标 Worker 设备当前离线。',
  errLocalPolicyDenied: '远端设备本地安全策略拒绝访问该目录。',
  errManagementUnauthorized: '访问 Worker 网关管理接口需要有效的管理凭据。',
  errActorRequired: '缺少租户或操作者身份请求头。',
  errNetwork: '无法连接到 Worker 网关。',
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
      case 'local_policy_denied':
        return copy.errLocalPolicyDenied;
      case 'management_unauthorized':
        return copy.errManagementUnauthorized;
      case 'actor_required':
      case 'invalid_tenant':
        return copy.errActorRequired;
      case 'network_error':
        return `${copy.errNetwork} (${error.message})`;
      default:
        return error.message || fallback || copy.loadFailed;
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback ?? copy.loadFailed;
}
