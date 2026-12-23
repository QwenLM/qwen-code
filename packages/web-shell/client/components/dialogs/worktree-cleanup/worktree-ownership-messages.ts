/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WORKTREE_OWNERSHIP_MESSAGES_EN: Record<string, MessageEntry> = {
  'worktreeOps.block.other_workspace':
    'Protected: another registered workspace',
  'worktreeOps.block.other_workspace_session':
    'Protected: active session in another workspace',
  'worktreeOps.scope.label': 'Worktree scope',
  'worktreeOps.scope.thisWorkspace': (v) =>
    `This workspace (${v?.['count'] ?? 0})`,
  'worktreeOps.scope.allInRepo': (v) => `All in repo (${v?.['count'] ?? 0})`,
  'worktreeOps.badge.otherWorkspace': (v) => `workspace: ${v?.['name'] ?? ''}`,
  'worktreeOps.badge.ownerWorkspace': (v) => `in ${v?.['name'] ?? ''}`,
  'worktreeOps.badge.otherWorkspaceSession': 'Other workspace active',
  'worktreeOps.sessions.more': (v) => `+${v?.['count'] ?? 0} more`,
  'worktreeOps.sessions.archivedCount': (v) => `${v?.['count'] ?? 0} archived`,
};
export const WORKTREE_OWNERSHIP_MESSAGES_JA: Record<string, MessageEntry> = {
  'worktreeOps.block.other_workspace': '保護: 別の登録済みワークスペースです',
  'worktreeOps.block.other_workspace_session':
    '保護: 別のワークスペースでアクティブなセッションがあります',
  'worktreeOps.scope.label': 'ワークツリースコープ',
  'worktreeOps.scope.thisWorkspace': (v) =>
    `このワークスペース (${v?.['count'] ?? 0})`,
  'worktreeOps.scope.allInRepo': (v) =>
    `リポジトリ内のすべて (${v?.['count'] ?? 0})`,
  'worktreeOps.badge.otherWorkspace': (v) =>
    `ワークスペース: ${v?.['name'] ?? ''}`,
  'worktreeOps.badge.ownerWorkspace': (v) => `あと ${v?.['name'] ?? ''}`,
  'worktreeOps.badge.otherWorkspaceSession': '他のワークスペースがアクティブ',
  'worktreeOps.sessions.more': (v) => `+${v?.['count'] ?? 0} 件追加`,
  'worktreeOps.sessions.archivedCount': (v) =>
    `${v?.['count'] ?? 0} アーカイブ済み`,
};

export const WORKTREE_OWNERSHIP_MESSAGES_ZH: Record<string, MessageEntry> = {
  'worktreeOps.block.other_workspace': '受保护：其他已注册工作区',
  'worktreeOps.block.other_workspace_session': '受保护：其他工作区存在活跃会话',
  'worktreeOps.scope.label': '工作树范围',
  'worktreeOps.scope.thisWorkspace': (v) => `当前工作区 (${v?.['count'] ?? 0})`,
  'worktreeOps.scope.allInRepo': (v) => `整个仓库 (${v?.['count'] ?? 0})`,
  'worktreeOps.badge.otherWorkspace': (v) => `工作区：${v?.['name'] ?? ''}`,
  'worktreeOps.badge.ownerWorkspace': (v) => `属于 ${v?.['name'] ?? ''}`,
  'worktreeOps.badge.otherWorkspaceSession': '其他工作区活跃',
  'worktreeOps.sessions.more': (v) => `+${v?.['count'] ?? 0} 个会话`,
  'worktreeOps.sessions.archivedCount': (v) => `${v?.['count'] ?? 0} 个已归档`,
};

export const WORKTREE_OWNERSHIP_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'worktreeOps.block.other_workspace': '受保護：其他已註冊工作區',
  'worktreeOps.block.other_workspace_session':
    '受保護：其他工作區存在活躍工作階段',
  'worktreeOps.scope.label': '工作樹範圍',
  'worktreeOps.scope.thisWorkspace': (v) => `目前工作區 (${v?.['count'] ?? 0})`,
  'worktreeOps.scope.allInRepo': (v) => `整個儲存庫 (${v?.['count'] ?? 0})`,
  'worktreeOps.badge.otherWorkspace': (v) => `工作區：${v?.['name'] ?? ''}`,
  'worktreeOps.badge.ownerWorkspace': (v) => `屬於 ${v?.['name'] ?? ''}`,
  'worktreeOps.badge.otherWorkspaceSession': '其他工作區活躍',
  'worktreeOps.sessions.more': (v) => `+${v?.['count'] ?? 0} 個工作階段`,
  'worktreeOps.sessions.archivedCount': (v) => `${v?.['count'] ?? 0} 個已封存`,
};

export const WORKTREE_OWNERSHIP_MESSAGES_RU: Record<string, MessageEntry> = {
  'worktreeOps.block.other_workspace':
    'Защищено: другая зарегистрированная рабочая область',
  'worktreeOps.block.other_workspace_session':
    'Защищено: активная сессия в другой рабочей области',
  'worktreeOps.scope.label': 'Область рабочих деревьев',
  'worktreeOps.scope.thisWorkspace': (v) =>
    `Эта область (${v?.['count'] ?? 0})`,
  'worktreeOps.scope.allInRepo': (v) =>
    `Весь репозиторий (${v?.['count'] ?? 0})`,
  'worktreeOps.badge.otherWorkspace': (v) => `область: ${v?.['name'] ?? ''}`,
  'worktreeOps.badge.ownerWorkspace': (v) => `в ${v?.['name'] ?? ''}`,
  'worktreeOps.badge.otherWorkspaceSession': 'Активно в другой области',
  'worktreeOps.sessions.more': (v) => `ещё ${v?.['count'] ?? 0}`,
  'worktreeOps.sessions.archivedCount': (v) => `в архиве: ${v?.['count'] ?? 0}`,
};

export const WORKTREE_OWNERSHIP_MESSAGES_AR: Record<string, MessageEntry> = {
  'worktreeOps.block.other_workspace': 'محمي: مساحة عمل مسجلة أخرى',
  'worktreeOps.block.other_workspace_session':
    'محمي: توجد جلسة نشطة في مساحة عمل أخرى',
  'worktreeOps.scope.label': 'نطاق أشجار العمل',
  'worktreeOps.scope.thisWorkspace': (v) =>
    `هذه المساحة (${v?.['count'] ?? 0})`,
  'worktreeOps.scope.allInRepo': (v) => `كل المستودع (${v?.['count'] ?? 0})`,
  'worktreeOps.badge.otherWorkspace': (v) =>
    `مساحة العمل: ${v?.['name'] ?? ''}`,
  'worktreeOps.badge.ownerWorkspace': (v) => `في ${v?.['name'] ?? ''}`,
  'worktreeOps.badge.otherWorkspaceSession': 'نشط في مساحة عمل أخرى',
  'worktreeOps.sessions.more': (v) => `+${v?.['count'] ?? 0} إضافية`,
  'worktreeOps.sessions.archivedCount': (v) => `مؤرشفة: ${v?.['count'] ?? 0}`,
};
