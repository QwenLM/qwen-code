/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, ruPlural } from '../../utils/plural.js';
import {
  FORK_TO_MANAGED_MESSAGES_AR,
  FORK_TO_MANAGED_MESSAGES_EN,
  FORK_TO_MANAGED_MESSAGES_JA,
  FORK_TO_MANAGED_MESSAGES_RU,
  FORK_TO_MANAGED_MESSAGES_ZH,
  FORK_TO_MANAGED_MESSAGES_ZH_TW,
} from './fork-to-managed-messages.js';
import {
  WORKTREE_OWNERSHIP_MESSAGES_AR,
  WORKTREE_OWNERSHIP_MESSAGES_EN,
  WORKTREE_OWNERSHIP_MESSAGES_JA,
  WORKTREE_OWNERSHIP_MESSAGES_RU,
  WORKTREE_OWNERSHIP_MESSAGES_ZH,
  WORKTREE_OWNERSHIP_MESSAGES_ZH_TW,
} from './worktree-cleanup/worktree-ownership-messages.js';
import {
  WORKTREE_CLEANUP_MESSAGES_AR,
  WORKTREE_CLEANUP_MESSAGES_EN,
  WORKTREE_CLEANUP_MESSAGES_JA,
  WORKTREE_CLEANUP_MESSAGES_RU,
  WORKTREE_CLEANUP_MESSAGES_ZH,
  WORKTREE_CLEANUP_MESSAGES_ZH_TW,
} from './worktree-cleanup/worktree-cleanup-messages.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const DAEMON_OPS_MESSAGES_EN: Record<string, MessageEntry> = {
  'worktreeOps.filter.label': 'Filter worktrees',
  'worktreeOps.filter.all': 'All',
  'worktreeOps.filter.safe': 'Safe to remove',
  'worktreeOps.filter.terminalPr': 'Merged / closed PR',
  'worktreeOps.filter.noSession': 'No session',
  'worktreeOps.filter.clean': 'Clean',
  'worktreeOps.filter.dirty': 'Dirty',
  'worktreeOps.filter.stale7d': 'Inactive >7d',
  'worktreeOps.filter.stale7dHint':
    'Based on the latest linked session activity timestamp',
  'worktreeOps.filter.empty': 'No worktrees match this filter.',
  'worktreeOps.badge.mergedPr': 'PR merged',
  'worktreeOps.badge.closedPr': 'PR closed',
  'worktreeOps.badge.runningSession': 'Running session',
  'worktreeOps.badge.stale7d': 'Inactive >7d',
  'worktreeOps.badge.safe': 'Safe',
  'worktreeOps.select.rowLabel': (v) => `Select worktree ${v?.['name'] ?? ''}`,
  'worktreeOps.select.selectAllSafe': 'Select all safe',
  'worktreeOps.select.clear': 'Clear selection',
  'worktreeOps.select.summary': (v) =>
    `${v?.['selected'] ?? 0} selected · ${v?.['safe'] ?? 0} safe`,
  'worktreeOps.action.safeRemove': (v) => `Safe remove (${v?.['count'] ?? 0})`,
  'worktreeOps.action.removeSelected': (v) =>
    `Remove selected (${v?.['count'] ?? 0})`,
  'worktreeOps.block.main': 'Protected: main worktree',
  'worktreeOps.block.current_workspace': 'Protected: active workspace checkout',
  'worktreeOps.block.bare': 'Protected: bare repository',
  'worktreeOps.block.locked': 'Protected: locked worktree',
  'worktreeOps.block.running_session': 'Protected: running session attached',
  'worktreeOps.block.dirty': 'Protected: uncommitted changes',
  'worktreeOps.block.status_pending': 'Checking Git status…',
  'worktreeOps.block.status_unavailable': 'Protected: Git status unavailable',
  'worktreeOps.wizard.previewTitle': (v) =>
    `Preview safe removal (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.previewNotice':
    'Removes only verified safe worktrees without force; uncommitted work, main checkouts, and running sessions are always skipped.',
  'worktreeOps.wizard.protectedSummary': (v) => {
    const count = Number(v?.['count'] ?? 0);
    return count === 1
      ? '1 protected worktree excluded automatically'
      : `${count} protected worktrees excluded automatically`;
  },
  'worktreeOps.wizard.confirmRemove': (v) =>
    `Confirm removal (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.runningTitle': (v) =>
    `Removing worktrees (${v?.['completed'] ?? 0}/${v?.['total'] ?? 0})`,
  'worktreeOps.wizard.stopRemaining': 'Stop remaining',
  'worktreeOps.wizard.stopping': 'Stopping…',
  'worktreeOps.wizard.summaryTitle': 'Batch removal summary',
  'worktreeOps.wizard.statRemoved': (v) => `Removed: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statSkipped': (v) => `Skipped: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statRefused': (v) =>
    `Refused / failed: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.directoryRemains': (v) =>
    `${v?.['count'] ?? 0} removed from Git with directory still on disk`,
  'worktreeOps.wizard.refusedListTitle': 'Refused or failed items',
  'worktreeOps.wizard.skippedListTitle': 'Skipped items',
  'worktreeOps.wizard.abortedReason': 'Stopped before execution',
  'worktreeOps.wizard.done': 'Done',
  'daemonOps.sessions.filterLabel': 'Filter active sessions',
  'daemonOps.sessions.filter.all': 'All',
  'daemonOps.sessions.filter.running': 'Running',
  'daemonOps.sessions.filter.evicted': 'Evicted',
  'daemonOps.sessions.filter.releasable': 'Idle / releasable',
  'daemonOps.sessions.filter.pending_permissions': 'Awaiting approvals',
  'daemonOps.sessions.filterEmpty': 'No active sessions match this filter.',
  'daemonOps.sessions.badge.evicted': (v) => `Evicted ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.queued': (v) => `Queued ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.longHeld': 'Long-held',
  'daemonOps.sessions.badge.pendingPermissions': (v) =>
    `Pending approvals ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.current': 'Current tab',
  'daemonOps.sessions.action.open': 'Open',
  'daemonOps.sessions.action.openAria': (v) =>
    `Open session ${v?.['name'] ?? ''}`,
  'daemonOps.sessions.action.cancel': 'Stop turn',
  'daemonOps.sessions.action.canceling': 'Stopping…',
  'daemonOps.sessions.action.confirmCancel': 'Confirm stop',
  'daemonOps.sessions.action.cancelPrompt':
    'Cancel the active turn in this session?',
  'daemonOps.sessions.action.canceled': 'Turn cancellation requested.',
  'daemonOps.sessions.action.release': 'Release',
  'daemonOps.sessions.action.releasing': 'Releasing…',
  'daemonOps.sessions.action.confirmRelease': 'Confirm release',
  'daemonOps.sessions.action.releasePrompt':
    'Unload this idle session from daemon memory? Saved history is preserved.',
  'daemonOps.sessions.action.released': 'Session unloaded from memory.',
  'daemonOps.sessions.action.releaseCurrentDisabled':
    'Active in this tab; switch sessions before releasing.',
  'daemonOps.sessions.action.releaseRunningRefused':
    'Stop the running turn before releasing this session.',
  'daemonOps.sessions.action.back': 'Back',
  'daemonOps.sessions.action.failed': (v) =>
    `Action failed: ${v?.['error'] ?? ''}`,
  'daemonOps.channel.restart': 'Restart channel',
  'daemonOps.channel.restarting': 'Restarting…',
  'daemonOps.channel.retry': 'Retry channel',
  'daemonOps.channel.restarted': (v) => `Restarted: ${v?.['channels'] ?? ''}`,
  'daemonOps.channel.partialFailure': (v) =>
    `Restarted ${v?.['ok'] ?? 0}; failed: ${v?.['failed'] ?? ''}`,
  'daemonOps.channel.noneConfigured':
    'No configured channels found in this workspace.',
  'daemonOps.channel.failed': (v) =>
    `Channel restart failed: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.trigger': 'Stop runtime',
  'daemonOps.workspaceStop.checking': 'Checking runtime…',
  'daemonOps.workspaceStop.confirm': 'Confirm stop',
  'daemonOps.workspaceStop.stopping': 'Stopping runtime…',
  'daemonOps.workspaceStop.recheck': 'Re-check',
  'daemonOps.workspaceStop.cancel': 'Cancel',
  'daemonOps.workspaceStop.confirmSummary': (v) => {
    const count = Number(v?.['count'] ?? 0);
    if (count === 0) {
      return 'Stop this workspace runtime? No active sessions will be interrupted.';
    }
    return count === 1
      ? 'Stop this workspace runtime? 1 active session will be interrupted.'
      : `Stop this workspace runtime? ${count} active sessions will be interrupted.`;
  },
  'daemonOps.workspaceStop.blockedTitle':
    'Runtime cannot be stopped right now:',
  'daemonOps.workspaceStop.notFound':
    'This workspace has no stoppable managed runtime.',
  'daemonOps.workspaceStop.unsupported':
    'Stopping workspace runtimes is not supported by this daemon.',
  'daemonOps.workspaceStop.staleConflict': (v) =>
    `Workspace state changed since preview (${v?.['error'] ?? ''}). Re-check before stopping.`,
  'daemonOps.workspaceStop.stopped': (v) => {
    const count = Number(v?.['count'] ?? 0);
    if (count === 0) return 'Workspace runtime stopped.';
    return count === 1
      ? 'Workspace runtime stopped (1 session closed).'
      : `Workspace runtime stopped (${count} sessions closed).`;
  },
  'daemonOps.workspaceStop.incomplete': (v) =>
    `Runtime stop did not complete cleanly: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.failed': (v) =>
    `Failed to stop runtime: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.preflightFailed': (v) =>
    `Failed to inspect runtime: ${v?.['error'] ?? ''}`,
  ...FORK_TO_MANAGED_MESSAGES_EN,
  ...WORKTREE_OWNERSHIP_MESSAGES_EN,
  ...WORKTREE_CLEANUP_MESSAGES_EN,
};
export const DAEMON_OPS_MESSAGES_JA: Record<string, MessageEntry> = {
  'worktreeOps.filter.label': 'ワークツリーを絞り込む',
  'worktreeOps.filter.all': 'すべて',
  'worktreeOps.filter.safe': '削除しても安全です',
  'worktreeOps.filter.terminalPr': 'マージ/クローズ済み PR',
  'worktreeOps.filter.noSession': 'セッションなし',
  'worktreeOps.filter.clean': 'クリーン',
  'worktreeOps.filter.dirty': 'ダーティ',
  'worktreeOps.filter.stale7d': '7 日以上非アクティブ',
  'worktreeOps.filter.stale7dHint':
    'リンクされたセッションの最新のアクティビティのタイムスタンプに基づきます',
  'worktreeOps.filter.empty':
    'このフィルターに一致するワークツリーはありません。',
  'worktreeOps.badge.mergedPr': 'PR マージ済み',
  'worktreeOps.badge.closedPr': 'PR クローズ済み',
  'worktreeOps.badge.runningSession': '実行中のセッション',
  'worktreeOps.badge.stale7d': '7 日以上非アクティブ',
  'worktreeOps.badge.safe': '安全',
  'worktreeOps.select.rowLabel': (v) =>
    `ワークツリーを選択 ${v?.['name'] ?? ''}`,
  'worktreeOps.select.selectAllSafe': '安全なものをすべて選択',
  'worktreeOps.select.clear': '選択をクリア',
  'worktreeOps.select.summary': (v) =>
    `${v?.['selected'] ?? 0} 選択中 · ${v?.['safe'] ?? 0} 安全`,
  'worktreeOps.action.safeRemove': (v) => `安全に削除 (${v?.['count'] ?? 0})`,
  'worktreeOps.action.removeSelected': (v) =>
    `選択項目を削除 (${v?.['count'] ?? 0})`,
  'worktreeOps.block.main': '保護: メインのワークツリーです',
  'worktreeOps.block.current_workspace':
    '保護: アクティブなワークスペースのチェックアウトです',
  'worktreeOps.block.bare': '保護: ベアリポジトリです',
  'worktreeOps.block.locked': '保護: ロックされたワークツリーです',
  'worktreeOps.block.running_session':
    '保護: 実行中のセッションが接続されています',
  'worktreeOps.block.dirty': '保護: 未コミットの変更があります',
  'worktreeOps.block.status_pending': 'Git の状態を確認しています…',
  'worktreeOps.block.status_unavailable':
    '保護: Git ステータスを取得できません',
  'worktreeOps.wizard.previewTitle': (v) =>
    `安全な削除をプレビュー (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.previewNotice':
    '強制削除を使わず、安全と確認できたワークツリーのみを削除します。未コミットの作業、メインのチェックアウト、実行中のセッションは常にスキップされます。',
  'worktreeOps.wizard.protectedSummary': (v) => {
    const count = Number(v?.['count'] ?? 0);
    return count === 1
      ? '保護されたワークツリー 1 件を自動的に除外しました'
      : `${count} 保護されたワークツリーは自動的に除外されます`;
  },
  'worktreeOps.wizard.confirmRemove': (v) =>
    `削除の確認 (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.runningTitle': (v) =>
    `ワークツリーを削除中 (${v?.['completed'] ?? 0}/${v?.['total'] ?? 0})`,
  'worktreeOps.wizard.stopRemaining': '残りを停止',
  'worktreeOps.wizard.stopping': '停止中…',
  'worktreeOps.wizard.summaryTitle': '一括削除の概要',
  'worktreeOps.wizard.statRemoved': (v) => `削除しました: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statSkipped': (v) => `スキップ: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statRefused': (v) => `拒否 / 失敗: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.directoryRemains': (v) =>
    `${v?.['count'] ?? 0} Git から削除済み（ディレクトリはディスク上に残っています）`,
  'worktreeOps.wizard.refusedListTitle': '拒否または失敗した項目',
  'worktreeOps.wizard.skippedListTitle': 'スキップした項目',
  'worktreeOps.wizard.abortedReason': '実行前に停止しました',
  'worktreeOps.wizard.done': '完了',
  'daemonOps.sessions.filterLabel': 'アクティブなセッションをフィルター',
  'daemonOps.sessions.filter.all': 'すべて',
  'daemonOps.sessions.filter.running': '実行中',
  'daemonOps.sessions.filter.evicted': '破棄済み',
  'daemonOps.sessions.filter.releasable': 'アイドル / 解放可能',
  'daemonOps.sessions.filter.pending_permissions': '承認待ち',
  'daemonOps.sessions.filterEmpty':
    'このフィルターに一致するアクティブなセッションはありません。',
  'daemonOps.sessions.badge.evicted': (v) => `削除 ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.queued': (v) => `キュー済み ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.longHeld': '長期保持',
  'daemonOps.sessions.badge.pendingPermissions': (v) =>
    `保留中の承認 ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.current': '現在のタブ',
  'daemonOps.sessions.action.open': '開く',
  'daemonOps.sessions.action.openAria': (v) =>
    `セッションを開く ${v?.['name'] ?? ''}`,
  'daemonOps.sessions.action.cancel': 'ターンを停止',
  'daemonOps.sessions.action.canceling': '停止中…',
  'daemonOps.sessions.action.confirmCancel': '停止の確認',
  'daemonOps.sessions.action.cancelPrompt':
    'このセッションの実行中のターンをキャンセルしますか?',
  'daemonOps.sessions.action.canceled': 'ターンのキャンセルを要求しました。',
  'daemonOps.sessions.action.release': 'リリース',
  'daemonOps.sessions.action.releasing': '解放中…',
  'daemonOps.sessions.action.confirmRelease': 'リリースの確認',
  'daemonOps.sessions.action.releasePrompt':
    'このアイドル状態のセッションをデーモンのメモリからアンロードしますか？保存済みの履歴は保持されます。',
  'daemonOps.sessions.action.released':
    'セッションをメモリからアンロードしました。',
  'daemonOps.sessions.action.releaseCurrentDisabled':
    'このタブでアクティブです。解放する前にセッションを切り替えてください。',
  'daemonOps.sessions.action.releaseRunningRefused':
    'このセッションを解放する前に、実行中のターンを停止してください。',
  'daemonOps.sessions.action.back': '戻る',
  'daemonOps.sessions.action.failed': (v) =>
    `アクションに失敗しました: ${v?.['error'] ?? ''}`,
  'daemonOps.channel.restart': 'チャネルを再起動',
  'daemonOps.channel.restarting': '再起動中…',
  'daemonOps.channel.retry': 'チャンネルを再試行',
  'daemonOps.channel.restarted': (v) => `再起動: ${v?.['channels'] ?? ''}`,
  'daemonOps.channel.partialFailure': (v) =>
    `再起動しました ${v?.['ok'] ?? 0}; 失敗: ${v?.['failed'] ?? ''}`,
  'daemonOps.channel.noneConfigured':
    'このワークスペースに設定済みのチャンネルが見つかりません。',
  'daemonOps.channel.failed': (v) =>
    `チャンネルの再起動に失敗しました: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.trigger': 'ランタイムを停止',
  'daemonOps.workspaceStop.checking': 'ランタイムを確認しています…',
  'daemonOps.workspaceStop.confirm': '停止の確認',
  'daemonOps.workspaceStop.stopping': 'ランタイムを停止しています…',
  'daemonOps.workspaceStop.recheck': '再チェック',
  'daemonOps.workspaceStop.cancel': 'キャンセル',
  'daemonOps.workspaceStop.confirmSummary': (v) => {
    const count = Number(v?.['count'] ?? 0);
    if (count === 0) {
      return 'Stop this workspace runtime? No active sessions will be interrupted.';
    }
    return count === 1
      ? 'このワークスペースのランタイムを停止しますか? アクティブなセッション 1 件が中断されます。'
      : `このワークスペースのランタイムを停止しますか? ${count} 件のアクティブなセッションが中断されます。`;
  },
  'daemonOps.workspaceStop.blockedTitle': '現在ランタイムを停止できません:',
  'daemonOps.workspaceStop.notFound':
    'このワークスペースには停止可能な管理対象ランタイムがありません。',
  'daemonOps.workspaceStop.unsupported':
    'このデーモンはワークスペースのランタイムの停止をサポートしていません。',
  'daemonOps.workspaceStop.staleConflict': (v) =>
    `プレビュー以降にワークスペースの状態が変更されました (${v?.['error'] ?? ''}）。停止する前に再確認してください。`,
  'daemonOps.workspaceStop.stopped': (v) => {
    const count = Number(v?.['count'] ?? 0);
    if (count === 0) return 'Workspace runtime stopped.';
    return count === 1
      ? 'ワークスペースランタイムが停止しました (1 件のセッションを終了しました)。'
      : `ワークスペースランタイムが停止しました (${count} 件のセッションを閉じました)。`;
  },
  'daemonOps.workspaceStop.incomplete': (v) =>
    `ランタイムの停止が正常に完了しませんでした: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.failed': (v) =>
    `ランタイムを停止できませんでした: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.preflightFailed': (v) =>
    `ランタイムの検査に失敗しました: ${v?.['error'] ?? ''}`,
  ...FORK_TO_MANAGED_MESSAGES_JA,
  ...WORKTREE_OWNERSHIP_MESSAGES_JA,
  ...WORKTREE_CLEANUP_MESSAGES_JA,
};

export const DAEMON_OPS_MESSAGES_ZH: Record<string, MessageEntry> = {
  'worktreeOps.filter.label': '筛选工作树',
  'worktreeOps.filter.all': '全部',
  'worktreeOps.filter.safe': '安全可清理',
  'worktreeOps.filter.terminalPr': '已合并/关闭 PR',
  'worktreeOps.filter.noSession': '无关联会话',
  'worktreeOps.filter.clean': '工作区干净',
  'worktreeOps.filter.dirty': '有未提交改动',
  'worktreeOps.filter.stale7d': '超过 7 天未动',
  'worktreeOps.filter.stale7dHint': '按关联会话最近一次活动时间计算',
  'worktreeOps.filter.empty': '没有符合当前筛选条件的工作树。',
  'worktreeOps.badge.mergedPr': 'PR 已合并',
  'worktreeOps.badge.closedPr': 'PR 已关闭',
  'worktreeOps.badge.runningSession': '运行中会话',
  'worktreeOps.badge.stale7d': '超过 7 天未动',
  'worktreeOps.badge.safe': '可安全清理',
  'worktreeOps.select.rowLabel': (v) => `选择工作树 ${v?.['name'] ?? ''}`,
  'worktreeOps.select.selectAllSafe': '全选安全项',
  'worktreeOps.select.clear': '清空选择',
  'worktreeOps.select.summary': (v) =>
    `已选 ${v?.['selected'] ?? 0} 项 · 安全可清理 ${v?.['safe'] ?? 0} 项`,
  'worktreeOps.action.safeRemove': (v) => `一键安全清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.action.removeSelected': (v) => `清理已选 (${v?.['count'] ?? 0})`,
  'worktreeOps.block.main': '受保护：主工作树',
  'worktreeOps.block.current_workspace': '受保护：当前工作区目录',
  'worktreeOps.block.bare': '受保护：bare 仓库',
  'worktreeOps.block.locked': '受保护：已锁定工作树',
  'worktreeOps.block.running_session': '受保护：存在运行中会话',
  'worktreeOps.block.dirty': '受保护：存在未提交改动',
  'worktreeOps.block.status_pending': '正在检查 Git 状态…',
  'worktreeOps.block.status_unavailable': '受保护：Git 状态不可用',
  'worktreeOps.wizard.previewTitle': (v) =>
    `预览安全清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.previewNotice':
    '仅以非强制方式清理已验证的安全项；主工作树、有未提交改动或绑定运行中会话的条目会自动跳过。',
  'worktreeOps.wizard.protectedSummary': (v) =>
    `已自动跳过 ${v?.['count'] ?? 0} 个受保护工作树`,
  'worktreeOps.wizard.confirmRemove': (v) => `确认清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.runningTitle': (v) =>
    `正在清理工作树 (${v?.['completed'] ?? 0}/${v?.['total'] ?? 0})`,
  'worktreeOps.wizard.stopRemaining': '停止剩余项',
  'worktreeOps.wizard.stopping': '正在停止…',
  'worktreeOps.wizard.summaryTitle': '批量清理汇总',
  'worktreeOps.wizard.statRemoved': (v) => `成功移除：${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statSkipped': (v) => `已跳过：${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statRefused': (v) => `被拒/失败：${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.directoryRemains': (v) =>
    `${v?.['count'] ?? 0} 项已从 Git 注销，但磁盘目录仍在`,
  'worktreeOps.wizard.refusedListTitle': '被拒或失败条目',
  'worktreeOps.wizard.skippedListTitle': '已跳过条目',
  'worktreeOps.wizard.abortedReason': '执行前已停止',
  'worktreeOps.wizard.done': '完成',
  'daemonOps.sessions.filterLabel': '筛选活跃会话',
  'daemonOps.sessions.filter.all': '全部',
  'daemonOps.sessions.filter.running': '运行中',
  'daemonOps.sessions.filter.evicted': '有驱逐',
  'daemonOps.sessions.filter.releasable': '空闲可释放',
  'daemonOps.sessions.filter.pending_permissions': '待审批',
  'daemonOps.sessions.filterEmpty': '没有符合当前筛选条件的活跃会话。',
  'daemonOps.sessions.badge.evicted': (v) => `已驱逐 ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.queued': (v) => `排队 ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.longHeld': '长期占用',
  'daemonOps.sessions.badge.pendingPermissions': (v) =>
    `待审批 ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.current': '当前标签页',
  'daemonOps.sessions.action.open': '打开',
  'daemonOps.sessions.action.openAria': (v) => `打开会话 ${v?.['name'] ?? ''}`,
  'daemonOps.sessions.action.cancel': '中止回合',
  'daemonOps.sessions.action.canceling': '中止中…',
  'daemonOps.sessions.action.confirmCancel': '确认中止',
  'daemonOps.sessions.action.cancelPrompt': '确定中止该会话正在运行的回合？',
  'daemonOps.sessions.action.canceled': '已发送回合中止请求。',
  'daemonOps.sessions.action.release': '释放加载态',
  'daemonOps.sessions.action.releasing': '释放中…',
  'daemonOps.sessions.action.confirmRelease': '确认释放',
  'daemonOps.sessions.action.releasePrompt':
    '从守护进程内存中释放该空闲会话？已保存的历史记录不会删除。',
  'daemonOps.sessions.action.released': '已释放会话加载态。',
  'daemonOps.sessions.action.releaseCurrentDisabled':
    '当前标签页正在使用该会话，请切换后再释放。',
  'daemonOps.sessions.action.releaseRunningRefused':
    '请先中止运行中的回合，再释放该会话。',
  'daemonOps.sessions.action.back': '返回',
  'daemonOps.sessions.action.failed': (v) => `操作失败：${v?.['error'] ?? ''}`,
  'daemonOps.channel.restart': '重启频道',
  'daemonOps.channel.restarting': '重启中…',
  'daemonOps.channel.retry': '重试频道',
  'daemonOps.channel.restarted': (v) => `已重启：${v?.['channels'] ?? ''}`,
  'daemonOps.channel.partialFailure': (v) =>
    `已重启 ${v?.['ok'] ?? 0} 个；失败：${v?.['failed'] ?? ''}`,
  'daemonOps.channel.noneConfigured': '该工作区未发现已配置的频道。',
  'daemonOps.channel.failed': (v) => `频道重启失败：${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.trigger': '停止 Runtime',
  'daemonOps.workspaceStop.checking': '正在检查运行时…',
  'daemonOps.workspaceStop.confirm': '确认停止',
  'daemonOps.workspaceStop.stopping': '正在停止运行时…',
  'daemonOps.workspaceStop.recheck': '重新检查',
  'daemonOps.workspaceStop.cancel': '取消',
  'daemonOps.workspaceStop.confirmSummary': (v) => {
    const count = Number(v?.['count'] ?? 0);
    return count === 0
      ? '确认停止此工作区 Runtime？当前无活跃会话受影响。'
      : `确认停止此工作区 Runtime？将中断 ${count} 个活跃会话。`;
  },
  'daemonOps.workspaceStop.blockedTitle': '当前无法停止此工作区 Runtime：',
  'daemonOps.workspaceStop.notFound': '此工作区当前没有可停止的受管 Runtime。',
  'daemonOps.workspaceStop.unsupported':
    '当前 Daemon 不支持停止工作区 Runtime。',
  'daemonOps.workspaceStop.staleConflict': (v) =>
    `预检后工作区状态已变化（${v?.['error'] ?? ''}），请重新检查后再停止。`,
  'daemonOps.workspaceStop.stopped': (v) => {
    const count = Number(v?.['count'] ?? 0);
    return count === 0
      ? '工作区 Runtime 已停止。'
      : `工作区 Runtime 已停止（已关闭 ${count} 个会话）。`;
  },
  'daemonOps.workspaceStop.incomplete': (v) =>
    `Runtime 停止未完全完成：${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.failed': (v) =>
    `停止 Runtime 失败：${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.preflightFailed': (v) =>
    `检查 Runtime 状态失败：${v?.['error'] ?? ''}`,
  ...FORK_TO_MANAGED_MESSAGES_ZH,
  ...WORKTREE_OWNERSHIP_MESSAGES_ZH,
  ...WORKTREE_CLEANUP_MESSAGES_ZH,
};

export const DAEMON_OPS_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'worktreeOps.filter.label': '篩選工作樹',
  'worktreeOps.filter.all': '全部',
  'worktreeOps.filter.safe': '安全可清理',
  'worktreeOps.filter.terminalPr': '已合併/關閉 PR',
  'worktreeOps.filter.noSession': '無關聯工作階段',
  'worktreeOps.filter.clean': '工作區乾淨',
  'worktreeOps.filter.dirty': '有未提交變更',
  'worktreeOps.filter.stale7d': '超過 7 天未活動',
  'worktreeOps.filter.stale7dHint': '依關聯工作階段最近一次活動時間計算',
  'worktreeOps.filter.empty': '沒有符合目前篩選條件的工作樹。',
  'worktreeOps.badge.mergedPr': 'PR 已合併',
  'worktreeOps.badge.closedPr': 'PR 已關閉',
  'worktreeOps.badge.runningSession': '執行中工作階段',
  'worktreeOps.badge.stale7d': '超過 7 天未活動',
  'worktreeOps.badge.safe': '可安全清理',
  'worktreeOps.select.rowLabel': (v) => `選取工作樹 ${v?.['name'] ?? ''}`,
  'worktreeOps.select.selectAllSafe': '全選安全項目',
  'worktreeOps.select.clear': '清除選取',
  'worktreeOps.select.summary': (v) =>
    `已選 ${v?.['selected'] ?? 0} 項 · 安全可清理 ${v?.['safe'] ?? 0} 項`,
  'worktreeOps.action.safeRemove': (v) => `一鍵安全清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.action.removeSelected': (v) => `清理已選 (${v?.['count'] ?? 0})`,
  'worktreeOps.block.main': '受保護：主工作樹',
  'worktreeOps.block.current_workspace': '受保護：目前工作區目錄',
  'worktreeOps.block.bare': '受保護：bare 儲存庫',
  'worktreeOps.block.locked': '受保護：已鎖定工作樹',
  'worktreeOps.block.running_session': '受保護：存在執行中工作階段',
  'worktreeOps.block.dirty': '受保護：存在未提交變更',
  'worktreeOps.block.status_pending': '正在檢查 Git 狀態…',
  'worktreeOps.block.status_unavailable': '受保護：Git 狀態無法使用',
  'worktreeOps.wizard.previewTitle': (v) =>
    `預覽安全清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.previewNotice':
    '僅以非強制方式清理已驗證的安全項目；主工作樹、有未提交變更或繫結執行中工作階段的項目會自動略過。',
  'worktreeOps.wizard.protectedSummary': (v) =>
    `已自動略過 ${v?.['count'] ?? 0} 個受保護工作樹`,
  'worktreeOps.wizard.confirmRemove': (v) => `確認清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.runningTitle': (v) =>
    `正在清理工作樹 (${v?.['completed'] ?? 0}/${v?.['total'] ?? 0})`,
  'worktreeOps.wizard.stopRemaining': '停止剩餘項目',
  'worktreeOps.wizard.stopping': '正在停止…',
  'worktreeOps.wizard.summaryTitle': '批次清理彙總',
  'worktreeOps.wizard.statRemoved': (v) => `成功移除：${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statSkipped': (v) => `已略過：${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statRefused': (v) => `被拒/失敗：${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.directoryRemains': (v) =>
    `${v?.['count'] ?? 0} 項已從 Git 註銷，但磁碟目錄仍在`,
  'worktreeOps.wizard.refusedListTitle': '被拒或失敗項目',
  'worktreeOps.wizard.skippedListTitle': '已略過項目',
  'worktreeOps.wizard.abortedReason': '執行前已停止',
  'worktreeOps.wizard.done': '完成',
  'daemonOps.sessions.filterLabel': '篩選活躍工作階段',
  'daemonOps.sessions.filter.all': '全部',
  'daemonOps.sessions.filter.running': '執行中',
  'daemonOps.sessions.filter.evicted': '有驅逐',
  'daemonOps.sessions.filter.releasable': '閒置可釋放',
  'daemonOps.sessions.filter.pending_permissions': '待審批',
  'daemonOps.sessions.filterEmpty': '沒有符合目前篩選條件的活躍工作階段。',
  'daemonOps.sessions.badge.evicted': (v) => `已驅逐 ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.queued': (v) => `佇列 ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.longHeld': '長期佔用',
  'daemonOps.sessions.badge.pendingPermissions': (v) =>
    `待核准 ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.current': '目前分頁',
  'daemonOps.sessions.action.open': '開啟',
  'daemonOps.sessions.action.openAria': (v) =>
    `開啟工作階段 ${v?.['name'] ?? ''}`,
  'daemonOps.sessions.action.cancel': '中止回合',
  'daemonOps.sessions.action.canceling': '中止中…',
  'daemonOps.sessions.action.confirmCancel': '確認中止',
  'daemonOps.sessions.action.cancelPrompt':
    '確定要中止此工作階段正在執行的回合？',
  'daemonOps.sessions.action.canceled': '已傳送回合中止請求。',
  'daemonOps.sessions.action.release': '釋放載入狀態',
  'daemonOps.sessions.action.releasing': '釋放中…',
  'daemonOps.sessions.action.confirmRelease': '確認釋放',
  'daemonOps.sessions.action.releasePrompt':
    '從背景服務記憶體中釋放此閒置工作階段？已儲存的歷史紀錄不會刪除。',
  'daemonOps.sessions.action.released': '已釋放工作階段載入狀態。',
  'daemonOps.sessions.action.releaseCurrentDisabled':
    '目前分頁正在使用此工作階段，請切換後再釋放。',
  'daemonOps.sessions.action.releaseRunningRefused':
    '請先中止執行中的回合，再釋放此工作階段。',
  'daemonOps.sessions.action.back': '返回',
  'daemonOps.sessions.action.failed': (v) => `操作失敗：${v?.['error'] ?? ''}`,
  'daemonOps.channel.restart': '重新啟動頻道',
  'daemonOps.channel.restarting': '重新啟動中…',
  'daemonOps.channel.retry': '重試頻道',
  'daemonOps.channel.restarted': (v) => `已重新啟動：${v?.['channels'] ?? ''}`,
  'daemonOps.channel.partialFailure': (v) =>
    `已重新啟動 ${v?.['ok'] ?? 0} 個；失敗：${v?.['failed'] ?? ''}`,
  'daemonOps.channel.noneConfigured': '此工作區未發現已設定的頻道。',
  'daemonOps.channel.failed': (v) => `頻道重新啟動失敗：${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.trigger': '停止執行時',
  'daemonOps.workspaceStop.checking': '正在檢查執行時…',
  'daemonOps.workspaceStop.confirm': '確認停止',
  'daemonOps.workspaceStop.stopping': '正在停止執行時…',
  'daemonOps.workspaceStop.recheck': '重新檢查',
  'daemonOps.workspaceStop.cancel': '取消',
  'daemonOps.workspaceStop.confirmSummary': (v) => {
    const count = Number(v?.['count'] ?? 0);
    return count === 0
      ? '確認停止此工作區執行時？目前無活躍工作階段受影響。'
      : `確認停止此工作區執行時？將中斷 ${count} 個活躍工作階段。`;
  },
  'daemonOps.workspaceStop.blockedTitle': '目前無法停止此工作區執行時：',
  'daemonOps.workspaceStop.notFound': '此工作區目前沒有可停止的受管執行時。',
  'daemonOps.workspaceStop.unsupported': '目前 Daemon 不支援停止工作區執行時。',
  'daemonOps.workspaceStop.staleConflict': (v) =>
    `預檢後工作區狀態已變化（${v?.['error'] ?? ''}），請重新檢查後再停止。`,
  'daemonOps.workspaceStop.stopped': (v) => {
    const count = Number(v?.['count'] ?? 0);
    return count === 0
      ? '工作區執行時已停止。'
      : `工作區執行時已停止（已關閉 ${count} 個工作階段）。`;
  },
  'daemonOps.workspaceStop.incomplete': (v) =>
    `執行時停止未完全完成：${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.failed': (v) =>
    `停止執行時失敗：${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.preflightFailed': (v) =>
    `檢查執行時狀態失敗：${v?.['error'] ?? ''}`,
  ...FORK_TO_MANAGED_MESSAGES_ZH_TW,
  ...WORKTREE_OWNERSHIP_MESSAGES_ZH_TW,
  ...WORKTREE_CLEANUP_MESSAGES_ZH_TW,
};

export const DAEMON_OPS_MESSAGES_RU: Record<string, MessageEntry> = {
  'worktreeOps.filter.label': 'Фильтр рабочих деревьев',
  'worktreeOps.filter.all': 'Все',
  'worktreeOps.filter.safe': 'Безопасно удалить',
  'worktreeOps.filter.terminalPr': 'Слитый / закрытый PR',
  'worktreeOps.filter.noSession': 'Без сессии',
  'worktreeOps.filter.clean': 'Чистые',
  'worktreeOps.filter.dirty': 'Есть изменения',
  'worktreeOps.filter.stale7d': 'Неактивны >7 дн.',
  'worktreeOps.filter.stale7dHint':
    'Рассчитывается по времени последней активности связанной сессии',
  'worktreeOps.filter.empty':
    'Нет рабочих деревьев, подходящих под выбранный фильтр.',
  'worktreeOps.badge.mergedPr': 'PR слит',
  'worktreeOps.badge.closedPr': 'PR закрыт',
  'worktreeOps.badge.runningSession': 'Активная сессия',
  'worktreeOps.badge.stale7d': 'Неактивно >7 дн.',
  'worktreeOps.badge.safe': 'Безопасно',
  'worktreeOps.select.rowLabel': (v) =>
    `Выбрать рабочее дерево ${v?.['name'] ?? ''}`,
  'worktreeOps.select.selectAllSafe': 'Выбрать все безопасные',
  'worktreeOps.select.clear': 'Снять выбор',
  'worktreeOps.select.summary': (v) =>
    `Выбрано: ${v?.['selected'] ?? 0} · безопасных: ${v?.['safe'] ?? 0}`,
  'worktreeOps.action.safeRemove': (v) =>
    `Безопасная очистка (${v?.['count'] ?? 0})`,
  'worktreeOps.action.removeSelected': (v) =>
    `Удалить выбранные (${v?.['count'] ?? 0})`,
  'worktreeOps.block.main': 'Защищено: основное рабочее дерево',
  'worktreeOps.block.current_workspace': 'Защищено: текущая рабочая область',
  'worktreeOps.block.bare': 'Защищено: bare-репозиторий',
  'worktreeOps.block.locked': 'Защищено: рабочее дерево заблокировано',
  'worktreeOps.block.running_session': 'Защищено: привязана активная сессия',
  'worktreeOps.block.dirty': 'Защищено: есть незафиксированные изменения',
  'worktreeOps.block.status_pending': 'Проверка статуса Git…',
  'worktreeOps.block.status_unavailable': 'Защищено: статус Git недоступен',
  'worktreeOps.wizard.previewTitle': (v) =>
    `Предпросмотр безопасного удаления (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.previewNotice':
    'Удаляются только проверенные безопасные деревья без принуждения; незафиксированные изменения, основное дерево и активные сессии всегда пропускаются.',
  'worktreeOps.wizard.protectedSummary': (v) => {
    const count = v?.['count'] ?? 0;
    return `Автоматически пропущено: ${count} ${ruPlural(
      count,
      'защищённое дерево',
      'защищённых дерева',
      'защищённых деревьев',
    )}`;
  },
  'worktreeOps.wizard.confirmRemove': (v) =>
    `Подтвердить удаление (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.runningTitle': (v) =>
    `Удаление рабочих деревьев (${v?.['completed'] ?? 0}/${v?.['total'] ?? 0})`,
  'worktreeOps.wizard.stopRemaining': 'Остановить оставшиеся',
  'worktreeOps.wizard.stopping': 'Остановка…',
  'worktreeOps.wizard.summaryTitle': 'Итог пакетного удаления',
  'worktreeOps.wizard.statRemoved': (v) => `Удалено: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statSkipped': (v) => `Пропущено: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statRefused': (v) =>
    `Отклонено / ошибки: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.directoryRemains': (v) =>
    `Удалено из Git, но каталог остался на диске: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.refusedListTitle': 'Отклонённые или ошибочные элементы',
  'worktreeOps.wizard.skippedListTitle': 'Пропущенные элементы',
  'worktreeOps.wizard.abortedReason': 'Остановлено до выполнения',
  'worktreeOps.wizard.done': 'Готово',
  'daemonOps.sessions.filterLabel': 'Фильтр активных сессий',
  'daemonOps.sessions.filter.all': 'Все',
  'daemonOps.sessions.filter.running': 'Выполняются',
  'daemonOps.sessions.filter.evicted': 'С вытеснением',
  'daemonOps.sessions.filter.releasable': 'Простаивают',
  'daemonOps.sessions.filter.pending_permissions': 'Ожидают подтверждения',
  'daemonOps.sessions.filterEmpty':
    'Нет активных сессий, подходящих под фильтр.',
  'daemonOps.sessions.badge.evicted': (v) => `Вытеснено ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.queued': (v) => `В очереди ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.longHeld': 'Долго удерживается',
  'daemonOps.sessions.badge.pendingPermissions': (v) =>
    `Ожидают подтверждения: ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.current': 'Текущая вкладка',
  'daemonOps.sessions.action.open': 'Открыть',
  'daemonOps.sessions.action.openAria': (v) =>
    `Открыть сессию ${v?.['name'] ?? ''}`,
  'daemonOps.sessions.action.cancel': 'Остановить ход',
  'daemonOps.sessions.action.canceling': 'Остановка…',
  'daemonOps.sessions.action.confirmCancel': 'Подтвердить остановку',
  'daemonOps.sessions.action.cancelPrompt':
    'Отменить выполняющийся ход в этой сессии?',
  'daemonOps.sessions.action.canceled': 'Запрос на отмену хода отправлен.',
  'daemonOps.sessions.action.release': 'Освободить',
  'daemonOps.sessions.action.releasing': 'Освобождение…',
  'daemonOps.sessions.action.confirmRelease': 'Подтвердить освобождение',
  'daemonOps.sessions.action.releasePrompt':
    'Выгрузить эту простаивающую сессию из памяти демона? Сохранённая история не удаляется.',
  'daemonOps.sessions.action.released': 'Сессия выгружена из памяти.',
  'daemonOps.sessions.action.releaseCurrentDisabled':
    'Открыта в этой вкладке; переключите сессию перед освобождением.',
  'daemonOps.sessions.action.releaseRunningRefused':
    'Сначала остановите выполняющийся ход, затем освободите сессию.',
  'daemonOps.sessions.action.back': 'Назад',
  'daemonOps.sessions.action.failed': (v) =>
    `Ошибка действия: ${v?.['error'] ?? ''}`,
  'daemonOps.channel.restart': 'Перезапустить канал',
  'daemonOps.channel.restarting': 'Перезапуск…',
  'daemonOps.channel.retry': 'Повторить запуск канала',
  'daemonOps.channel.restarted': (v) =>
    `Перезапущено: ${v?.['channels'] ?? ''}`,
  'daemonOps.channel.partialFailure': (v) =>
    `Перезапущено ${v?.['ok'] ?? 0}; ошибки: ${v?.['failed'] ?? ''}`,
  'daemonOps.channel.noneConfigured':
    'В этой рабочей области не найдены настроенные каналы.',
  'daemonOps.channel.failed': (v) =>
    `Не удалось перезапустить канал: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.trigger': 'Остановить runtime',
  'daemonOps.workspaceStop.checking': 'Проверка runtime…',
  'daemonOps.workspaceStop.confirm': 'Подтвердить остановку',
  'daemonOps.workspaceStop.stopping': 'Остановка runtime…',
  'daemonOps.workspaceStop.recheck': 'Проверить снова',
  'daemonOps.workspaceStop.cancel': 'Отмена',
  'daemonOps.workspaceStop.confirmSummary': (v) => {
    const count = Number(v?.['count'] ?? 0);
    if (count === 0) {
      return 'Остановить runtime этого рабочего пространства? Активных сессий нет.';
    }
    return `Остановить runtime этого рабочего пространства? Будет прервано: ${count} ${ruPlural(
      count,
      'активная сессия',
      'активные сессии',
      'активных сессий',
    )}.`;
  },
  'daemonOps.workspaceStop.blockedTitle': 'Сейчас нельзя остановить runtime:',
  'daemonOps.workspaceStop.notFound':
    'У этого рабочего пространства нет управляемого runtime для остановки.',
  'daemonOps.workspaceStop.unsupported':
    'Этот daemon не поддерживает остановку runtime рабочих пространств.',
  'daemonOps.workspaceStop.staleConflict': (v) =>
    `Состояние рабочего пространства изменилось после проверки (${v?.['error'] ?? ''}). Проверьте снова перед остановкой.`,
  'daemonOps.workspaceStop.stopped': (v) => {
    const count = Number(v?.['count'] ?? 0);
    return count === 0
      ? 'Runtime рабочего пространства остановлен.'
      : `Runtime рабочего пространства остановлен (закрыто: ${count}).`;
  },
  'daemonOps.workspaceStop.incomplete': (v) =>
    `Остановка runtime не завершилась полностью: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.failed': (v) =>
    `Не удалось остановить runtime: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.preflightFailed': (v) =>
    `Не удалось проверить runtime: ${v?.['error'] ?? ''}`,
  ...FORK_TO_MANAGED_MESSAGES_RU,
  ...WORKTREE_OWNERSHIP_MESSAGES_RU,
  ...WORKTREE_CLEANUP_MESSAGES_RU,
};

export const DAEMON_OPS_MESSAGES_AR: Record<string, MessageEntry> = {
  'worktreeOps.filter.label': 'تصفية أشجار العمل',
  'worktreeOps.filter.all': 'الكل',
  'worktreeOps.filter.safe': 'آمن للإزالة',
  'worktreeOps.filter.terminalPr': 'PR مدمج أو مغلق',
  'worktreeOps.filter.noSession': 'بدون جلسة',
  'worktreeOps.filter.clean': 'نظيف',
  'worktreeOps.filter.dirty': 'تغييرات غير ملتزم بها',
  'worktreeOps.filter.stale7d': 'غير نشط لأكثر من 7 أيام',
  'worktreeOps.filter.stale7dHint':
    'يُحسب بناءً على آخر وقت نشاط للجلسة المرتبطة',
  'worktreeOps.filter.empty': 'لا توجد أشجار عمل تطابق هذا المرشح.',
  'worktreeOps.badge.mergedPr': 'PR مدمج',
  'worktreeOps.badge.closedPr': 'PR مغلق',
  'worktreeOps.badge.runningSession': 'جلسة قيد التشغيل',
  'worktreeOps.badge.stale7d': 'غير نشط >7 أيام',
  'worktreeOps.badge.safe': 'آمن',
  'worktreeOps.select.rowLabel': (v) => `تحديد شجرة العمل ${v?.['name'] ?? ''}`,
  'worktreeOps.select.selectAllSafe': 'تحديد كل الآمن',
  'worktreeOps.select.clear': 'مسح التحديد',
  'worktreeOps.select.summary': (v) =>
    `المحدد ${v?.['selected'] ?? 0} · الآمن ${v?.['safe'] ?? 0}`,
  'worktreeOps.action.safeRemove': (v) => `تنظيف آمن (${v?.['count'] ?? 0})`,
  'worktreeOps.action.removeSelected': (v) =>
    `إزالة المحدد (${v?.['count'] ?? 0})`,
  'worktreeOps.block.main': 'محمي: شجرة العمل الرئيسية',
  'worktreeOps.block.current_workspace': 'محمي: مساحة العمل النشطة',
  'worktreeOps.block.bare': 'محمي: مستودع bare',
  'worktreeOps.block.locked': 'محمي: شجرة عمل مقفلة',
  'worktreeOps.block.running_session': 'محمي: مرتبط بجلسة قيد التشغيل',
  'worktreeOps.block.dirty': 'محمي: توجد تغييرات غير ملتزم بها',
  'worktreeOps.block.status_pending': 'جارٍ فحص حالة Git…',
  'worktreeOps.block.status_unavailable': 'محمي: حالة Git غير متاحة',
  'worktreeOps.wizard.previewTitle': (v) =>
    `معاينة التنظيف الآمن (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.previewNotice':
    'يزيل فقط أشجار العمل الآمنة المؤكدة دون فرض؛ يتم دائماً تخطي الشجرة الرئيسية والتغييرات غير الملتزم بها والجلسات الجارية.',
  'worktreeOps.wizard.protectedSummary': (v) => {
    const count = v?.['count'] ?? 0;
    return arPlural(
      count,
      'تم استبعاد 0 شجرة عمل محمية تلقائياً',
      'تم استبعاد شجرة عمل محمية واحدة تلقائياً',
      'تم استبعاد شجرتي عمل محميتين تلقائياً',
      `تم استبعاد ${count} أشجار عمل محمية تلقائياً`,
      `تم استبعاد ${count} شجرة عمل محمية تلقائياً`,
      `تم استبعاد ${count} شجرة عمل محمية تلقائياً`,
    );
  },
  'worktreeOps.wizard.confirmRemove': (v) =>
    `تأكيد الإزالة (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.runningTitle': (v) =>
    `جارٍ إزالة أشجار العمل (${v?.['completed'] ?? 0}/${v?.['total'] ?? 0})`,
  'worktreeOps.wizard.stopRemaining': 'إيقاف المتبقي',
  'worktreeOps.wizard.stopping': 'جارٍ الإيقاف…',
  'worktreeOps.wizard.summaryTitle': 'ملخص الإزالة المجمعة',
  'worktreeOps.wizard.statRemoved': (v) => `تمت الإزالة: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statSkipped': (v) => `تم التخطي: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.statRefused': (v) => `مرفوض / فشل: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.directoryRemains': (v) =>
    `أزيل من Git وبقي المجلد على القرص: ${v?.['count'] ?? 0}`,
  'worktreeOps.wizard.refusedListTitle': 'العناصر المرفوضة أو الفاشلة',
  'worktreeOps.wizard.skippedListTitle': 'العناصر المتخطاة',
  'worktreeOps.wizard.abortedReason': 'أوقف قبل التنفيذ',
  'worktreeOps.wizard.done': 'تم',
  'daemonOps.sessions.filterLabel': 'تصفية الجلسات النشطة',
  'daemonOps.sessions.filter.all': 'الكل',
  'daemonOps.sessions.filter.running': 'قيد التشغيل',
  'daemonOps.sessions.filter.evicted': 'بها إزاحة',
  'daemonOps.sessions.filter.releasable': 'خاملة قابلة للتحرير',
  'daemonOps.sessions.filter.pending_permissions': 'بانتظار الموافقة',
  'daemonOps.sessions.filterEmpty': 'لا توجد جلسات نشطة تطابق هذا المرشح.',
  'daemonOps.sessions.badge.evicted': (v) => `مُزاح ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.queued': (v) => `بالانتظار ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.longHeld': 'محجوزة طويلاً',
  'daemonOps.sessions.badge.pendingPermissions': (v) =>
    `موافقات معلقة ${v?.['count'] ?? 0}`,
  'daemonOps.sessions.badge.current': 'التبويب الحالي',
  'daemonOps.sessions.action.open': 'فتح',
  'daemonOps.sessions.action.openAria': (v) =>
    `فتح الجلسة ${v?.['name'] ?? ''}`,
  'daemonOps.sessions.action.cancel': 'إيقاف الجولة',
  'daemonOps.sessions.action.canceling': 'جارٍ الإيقاف…',
  'daemonOps.sessions.action.confirmCancel': 'تأكيد الإيقاف',
  'daemonOps.sessions.action.cancelPrompt':
    'هل تريد إلغاء الجولة الجارية في هذه الجلسة؟',
  'daemonOps.sessions.action.canceled': 'تم إرسال طلب إلغاء الجولة.',
  'daemonOps.sessions.action.release': 'تحرير الذاكرة',
  'daemonOps.sessions.action.releasing': 'جارٍ التحرير…',
  'daemonOps.sessions.action.confirmRelease': 'تأكيد التحرير',
  'daemonOps.sessions.action.releasePrompt':
    'تفريغ هذه الجلسة الخاملة من ذاكرة الخدمة؟ سيبقى السجل المحفوظ سليماً.',
  'daemonOps.sessions.action.released': 'تم تحرير الجلسة من الذاكرة.',
  'daemonOps.sessions.action.releaseCurrentDisabled':
    'نشطة في هذا التبويب؛ بدّل الجلسة قبل التحرير.',
  'daemonOps.sessions.action.releaseRunningRefused':
    'أوقف الجولة الجارية قبل تحرير هذه الجلسة.',
  'daemonOps.sessions.action.back': 'رجوع',
  'daemonOps.sessions.action.failed': (v) =>
    `فشل الإجراء: ${v?.['error'] ?? ''}`,
  'daemonOps.channel.restart': 'إعادة تشغيل القناة',
  'daemonOps.channel.restarting': 'جارٍ إعادة التشغيل…',
  'daemonOps.channel.retry': 'إعادة محاولة القناة',
  'daemonOps.channel.restarted': (v) =>
    `تمت إعادة التشغيل: ${v?.['channels'] ?? ''}`,
  'daemonOps.channel.partialFailure': (v) =>
    `أُعيد تشغيل ${v?.['ok'] ?? 0}؛ فشل: ${v?.['failed'] ?? ''}`,
  'daemonOps.channel.noneConfigured':
    'لم يتم العثور على قنوات مهيأة في مساحة العمل هذه.',
  'daemonOps.channel.failed': (v) =>
    `فشلت إعادة تشغيل القناة: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.trigger': 'إيقاف بيئة التشغيل',
  'daemonOps.workspaceStop.checking': 'جارٍ فحص بيئة التشغيل…',
  'daemonOps.workspaceStop.confirm': 'تأكيد الإيقاف',
  'daemonOps.workspaceStop.stopping': 'جارٍ إيقاف بيئة التشغيل…',
  'daemonOps.workspaceStop.recheck': 'إعادة الفحص',
  'daemonOps.workspaceStop.cancel': 'إلغاء',
  'daemonOps.workspaceStop.confirmSummary': (v) => {
    const count = Number(v?.['count'] ?? 0);
    if (count === 0) {
      return 'إيقاف بيئة تشغيل مساحة العمل هذه؟ لا توجد جلسات نشطة ستنقطع.';
    }
    return `إيقاف بيئة تشغيل مساحة العمل هذه؟ ستنقطع ${arPlural(
      count,
      '0 جلسة نشطة',
      'جلسة نشطة واحدة',
      'جلستان نشطتان',
      `${count} جلسات نشطة`,
      `${count} جلسة نشطة`,
      `${count} جلسة نشطة`,
    )}.`;
  },
  'daemonOps.workspaceStop.blockedTitle': 'لا يمكن إيقاف بيئة التشغيل حالياً:',
  'daemonOps.workspaceStop.notFound':
    'لا توجد بيئة تشغيل مُدارة قابلة للإيقاف في مساحة العمل هذه.',
  'daemonOps.workspaceStop.unsupported':
    'لا يدعم هذا الخادم إيقاف بيئات تشغيل مساحات العمل.',
  'daemonOps.workspaceStop.staleConflict': (v) =>
    `تغيّرت حالة مساحة العمل منذ المعاينة (${v?.['error'] ?? ''}). أعد الفحص قبل الإيقاف.`,
  'daemonOps.workspaceStop.stopped': (v) => {
    const count = Number(v?.['count'] ?? 0);
    if (count === 0) return 'تم إيقاف بيئة تشغيل مساحة العمل.';
    return `تم إيقاف بيئة تشغيل مساحة العمل (أُغلقت ${arPlural(
      count,
      '0 جلسة',
      'جلسة واحدة',
      'جلستان',
      `${count} جلسات`,
      `${count} جلسة`,
      `${count} جلسة`,
    )}).`;
  },
  'daemonOps.workspaceStop.incomplete': (v) =>
    `لم يكتمل إيقاف بيئة التشغيل بالكامل: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.failed': (v) =>
    `تعذّر إيقاف بيئة التشغيل: ${v?.['error'] ?? ''}`,
  'daemonOps.workspaceStop.preflightFailed': (v) =>
    `تعذّر فحص بيئة التشغيل: ${v?.['error'] ?? ''}`,
  ...FORK_TO_MANAGED_MESSAGES_AR,
  ...WORKTREE_OWNERSHIP_MESSAGES_AR,
  ...WORKTREE_CLEANUP_MESSAGES_AR,
};
