/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../../i18n';

export interface ComputeNodesCopy {
  title: string;
  subtitle: string;
  addNode: string;
  refresh: string;
  loading: string;
  empty: string;
  loadFailed: string;
  sourceStatic: string;
  sourceDynamic: string;
  statusOnline: string;
  statusDraining: string;
  statusOffline: string;
  statusDisabled: string;
  limits: (sessions?: number, turns?: number) => string;
  telemetry: (parts: string[]) => string;
  probe: string;
  probing: string;
  drain: string;
  enable: string;
  remove: string;
  addTitle: string;
  addDescription: string;
  nodeIdLabel: string;
  displayNameLabel: string;
  sshHostLabel: string;
  nodeExecLabel: string;
  qwenEntryLabel: string;
  stateDirLabel: string;
  allowedRootsLabel: string;
  allowedRootsHint: string;
  maxSessionsLabel: string;
  maxTurnsLabel: string;
  cancel: string;
  registerSubmit: string;
  registering: string;
  poolTitle: string;
  poolWorkspacePlaceholder: string;
  poolLoad: string;
  poolPreview: string;
  poolBind: string;
  poolNodePlaceholder: string;
  poolMemberWsPlaceholder: string;
  poolRepoPlaceholder: string;
  poolWeightPlaceholder: string;
  poolEmpty: string;
  poolSelected: (nodeId: string, wsId: string, score: number) => string;
  poolUnbind: string;
  poolCandidateEligible: (score: number) => string;
  poolCandidateIneligible: (reason: string) => string;
}

const EN: ComputeNodesCopy = {
  title: 'Remote compute nodes',
  subtitle: 'Dynamic SSH workers & multi-node Git mirror placement pools',
  addNode: 'Add node',
  refresh: 'Refresh',
  loading: 'Loading remote compute nodes…',
  empty: 'No remote compute nodes registered yet.',
  loadFailed: 'Failed to load remote compute nodes',
  sourceStatic: 'static',
  sourceDynamic: 'dynamic',
  statusOnline: 'ONLINE',
  statusDraining: 'DRAINING',
  statusOffline: 'OFFLINE',
  statusDisabled: 'DISABLED',
  limits: (sessions, turns) =>
    sessions !== undefined
      ? `max ${sessions} sessions · ${turns ?? '—'} turns`
      : 'static limits',
  telemetry: (parts) => parts.join(' · '),
  probe: 'Probe',
  probing: 'Probing…',
  drain: 'Drain',
  enable: 'Enable',
  remove: 'Remove',
  addTitle: 'Register remote SSH compute node',
  addDescription:
    'Connects over SSH ControlMaster from the local control plane (Java stays on loopback). Probes Node >= 22 and writable roots before saving.',
  nodeIdLabel: 'Node ID',
  displayNameLabel: 'Display name (optional)',
  sshHostLabel: 'SSH host or ~/.ssh/config alias',
  nodeExecLabel: 'Remote Node.js path',
  qwenEntryLabel: 'Remote qwen CLI path',
  stateDirLabel: 'Remote state directory',
  allowedRootsLabel: 'Allowed workspace roots',
  allowedRootsHint: 'One absolute POSIX path per line (or comma-separated)',
  maxSessionsLabel: 'Max sessions',
  maxTurnsLabel: 'Max turns',
  cancel: 'Cancel',
  registerSubmit: 'Probe & register',
  registering: 'Probing & registering…',
  poolTitle: 'Workspace placement pool',
  poolWorkspacePlaceholder: 'Pool workspace ID (e.g. ws-pool)',
  poolLoad: 'Inspect pool',
  poolPreview: 'Preview auto-placement',
  poolBind: 'Bind member',
  poolNodePlaceholder: 'Node ID (local or nodeId)',
  poolMemberWsPlaceholder: 'Member workspace ID',
  poolRepoPlaceholder: 'Git repo URL (optional)',
  poolWeightPlaceholder: 'Weight (1–1000)',
  poolEmpty: 'No pool members bound to this workspace.',
  poolSelected: (nodeId, wsId, score) =>
    `Selected ${nodeId} (${wsId}) · score ${score.toFixed(3)}`,
  poolUnbind: 'Unbind',
  poolCandidateEligible: (score) => `score ${score.toFixed(3)}`,
  poolCandidateIneligible: (reason) => `ineligible: ${reason}`,
};

const ZH: ComputeNodesCopy = {
  title: '远端算力节点',
  subtitle: '动态 SSH 执行节点与多机 Git Mirror 自动调度池',
  addNode: '添加节点',
  refresh: '刷新',
  loading: '正在加载远端算力节点…',
  empty: '暂未注册远端算力节点。',
  loadFailed: '加载远端算力节点失败',
  sourceStatic: '静态配置',
  sourceDynamic: '动态注册',
  statusOnline: '在线',
  statusDraining: '排空中',
  statusOffline: '离线',
  statusDisabled: '已禁用',
  limits: (sessions, turns) =>
    sessions !== undefined
      ? `上限 ${sessions} 会话 · ${turns ?? '—'} 并发轮次`
      : '静态配置',
  telemetry: (parts) => parts.join(' · '),
  probe: '探活',
  probing: '探活中…',
  drain: '排空',
  enable: '启用',
  remove: '移除',
  addTitle: '注册远端 SSH 算力节点',
  addDescription:
    '主控机经 SSH ControlMaster 主动出向连接（Java 仍锁在回环地址），落库前自动校验 Node >= 22 与根目录可写。',
  nodeIdLabel: '节点 ID',
  displayNameLabel: '展示名称（可选）',
  sshHostLabel: 'SSH 主机或 ~/.ssh/config 别名',
  nodeExecLabel: '远端 Node.js 路径',
  qwenEntryLabel: '远端 qwen CLI 路径',
  stateDirLabel: '远端运行状态目录',
  allowedRootsLabel: '允许的工作区根目录',
  allowedRootsHint: '每行或逗号分隔填写绝对 POSIX 路径',
  maxSessionsLabel: '最大会话数',
  maxTurnsLabel: '最大并发轮次',
  cancel: '取消',
  registerSubmit: '探活并注册',
  registering: '正在探活并注册…',
  poolTitle: '工作区自动调度池',
  poolWorkspacePlaceholder: '逻辑池工作区 ID（如 ws-pool）',
  poolLoad: '查看成员',
  poolPreview: '预览自动调度',
  poolBind: '绑定成员',
  poolNodePlaceholder: '节点 ID（local 或远端 nodeId）',
  poolMemberWsPlaceholder: '节点上的物理工作区 ID',
  poolRepoPlaceholder: 'Git 仓库地址（可选）',
  poolWeightPlaceholder: '权重（1–1000）',
  poolEmpty: '该工作区尚未绑定多机池成员。',
  poolSelected: (nodeId, wsId, score) =>
    `命中节点 ${nodeId}（${wsId}）· 评分 ${score.toFixed(3)}`,
  poolUnbind: '解绑',
  poolCandidateEligible: (score) => `评分 ${score.toFixed(3)}`,
  poolCandidateIneligible: (reason) => `不可调度：${reason}`,
};

export function useComputeNodesCopy(): ComputeNodesCopy {
  const { language } = useI18n();
  return language === 'zh-CN' || language === 'zh-TW' ? ZH : EN;
}
