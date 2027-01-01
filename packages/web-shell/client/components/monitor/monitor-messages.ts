/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Messages } from '../../i18n.js';

function num(v: Record<string, string | number> | undefined, key: string) {
  return Number(v?.[key] ?? 0);
}

function str(v: Record<string, string | number> | undefined, key: string) {
  return String(v?.[key] ?? '');
}

export const MONITOR_MESSAGES_EN: Messages = {
  'monitor.title': 'Live monitor',
  'monitor.summary.active': (v) => `${num(v, 'count')} active`,
  'monitor.summary.attention': (v) => `${num(v, 'count')} attention`,
  'monitor.summary.error': (v) =>
    num(v, 'count') === 1 ? '1 error' : `${num(v, 'count')} errors`,
  'monitor.summary.running': (v) => `${num(v, 'count')} running`,
  'monitor.view.background': 'With background tasks',
  'monitor.view.active': 'All active',
  'monitor.view.attention': 'Attention & errors',
  'monitor.view.workspace': 'By workspace',
  'monitor.view.lineage': 'Parent / child',
  'monitor.showIdle': 'Show idle',
  'monitor.hideIdle': 'Active only',
  'monitor.status.needsApproval': 'Needs approval',
  'monitor.status.askUserQuestion': 'Needs answer',
  'monitor.status.error': 'Turn error',
  'monitor.status.running': 'Running',
  'monitor.status.background': 'Background',
  'monitor.status.idle': 'Idle',
  'monitor.card.current': 'Current',
  'monitor.card.standalone': 'Standalone',
  'monitor.card.queued': (v) => `${num(v, 'count')} queued`,
  'monitor.card.parent': (v) => `Parent: ${str(v, 'name')}`,
  'monitor.card.children': (v) =>
    num(v, 'count') === 1 ? '1 sub-session' : `${num(v, 'count')} sub-sessions`,
  'monitor.card.open': 'Open',
  'monitor.card.stop': 'Stop',
  'monitor.card.stopAction': (v) => `Stop ${str(v, 'name')}`,
  'monitor.card.stopping': 'Stopping…',
  'monitor.card.stopFailed': 'Failed to stop turn.',
  'monitor.card.lineage': 'Lineage',
  'monitor.card.selectForSplit': (v) =>
    `Select ${str(v, 'name')} for split view`,
  'monitor.card.prCiFailing': (v) =>
    num(v, 'count') > 0 ? `CI failed (${num(v, 'count')})` : 'CI failed',
  'monitor.card.prCiPending': (v) =>
    num(v, 'count') > 0 ? `CI pending (${num(v, 'count')})` : 'CI pending',
  'monitor.card.prConflict': 'Conflict',
  'monitor.card.prChangesRequested': 'Changes requested',
  'monitor.card.prApproved': 'Approved',
  'monitor.card.prThreads': (v) =>
    num(v, 'count') === 1 ? '1 thread' : `${num(v, 'count')} threads`,
  'monitor.split.selectedCount': (v) =>
    `${num(v, 'count')}/${num(v, 'max')} selected`,
  'monitor.split.openSelected': (v) => `Open in split (${num(v, 'count')})`,
  'monitor.split.openTop': (v) => `Split top ${num(v, 'count')}`,
  'monitor.split.clearSelection': 'Clear selection',
  'monitor.split.limitHint': (v) => `Up to ${num(v, 'max')} panes`,
  'monitor.lineage.focusNotice': (v) => `Focused family: ${str(v, 'name')}`,
  'monitor.lineage.clearFocus': 'Show all families',
  'monitor.lineage.independent': 'Independent sessions',
  'monitor.lineage.parentMissing': (v) => `Parent ${str(v, 'id')}`,
  'monitor.lineage.clusterSummary': (v) =>
    `${num(v, 'active')} active · ${num(v, 'attention')} attention · ${num(v, 'total')} total`,
  'monitor.workspace.groupCount': (v) =>
    num(v, 'attention') > 0
      ? `${num(v, 'total')} · ${num(v, 'attention')} attention`
      : `${num(v, 'total')}`,
  'monitor.empty.activeTitle': 'No active sessions right now',
  'monitor.empty.activeBody':
    'Running, waiting, errored, and background sessions appear here automatically via live state.',
  'monitor.empty.showIdleAction': 'Show recent idle sessions',
  'monitor.empty.attentionTitle': 'No sessions need attention',
  'monitor.empty.attentionBody':
    'All monitored sessions are running cleanly with no pending approvals, questions, or failures.',
  'monitor.empty.filteredTitle': 'No matching sessions',
  'monitor.empty.filteredBody': 'Try adjusting or clearing your filter.',
  'monitor.loadError': 'Failed to load sessions.',
  'subSessionFleet.summary': (v) =>
    `${num(v, 'completed')}/${num(v, 'total')} done`,
  'subSessionFleet.progressLabel': (v) =>
    `Sub-session fleet progress: ${num(v, 'completed')} completed, ${num(v, 'running')} running, ${num(v, 'waiting')} waiting, ${num(v, 'failed')} failed out of ${num(v, 'total')}`,
  'subSessionFleet.count.completed': (v) => `${num(v, 'count')} done`,
  'subSessionFleet.count.running': (v) => `${num(v, 'count')} running`,
  'subSessionFleet.count.waiting': (v) => `${num(v, 'count')} waiting`,
  'subSessionFleet.count.failed': (v) => `${num(v, 'count')} failed`,
  'subSessionFleet.filter.all': 'All',
  'subSessionFleet.filter.running': 'Running',
  'subSessionFleet.filter.waiting': 'Waiting',
  'subSessionFleet.filter.issues': 'Issues',
  'subSessionFleet.filter.failed': 'Failed',
  'subSessionFleet.filter.completed': 'Done',
  'subSessionFleet.filterEmpty': 'No sub-sessions match this status.',
  'subSessionFleet.filterReset': 'Show all',
  'subSessionFleet.stopAction': (v) => `Stop ${str(v, 'name')}`,
  'subSessionFleet.stopShort': 'Stop',
  'subSessionFleet.stopping': 'Stopping…',
  'subSessionFleet.stopFailed': 'Failed to stop sub-session.',
  'subSessionFleet.chip.title': (v) =>
    `Sub-session fleet (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.openPanel': 'Fleet panel',
  'subSessionFleet.ack': 'Acknowledge',
  'subSessionFleet.ackAll': 'Acknowledge all issues',
  'subSessionFleet.history': 'Acknowledged issues',
  'subSessionFleet.unknown': 'Status unknown',
  'subSessionFleet.reconnecting': 'Reconnecting',
  'subSessionFleet.chip.running': (v) =>
    num(v, 'running') === 1
      ? `1 sub-session (${num(v, 'completed')}/${num(v, 'total')})`
      : `${num(v, 'running')} sub-sessions (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.runningFailed': (v) =>
    num(v, 'running') === 1
      ? `1 sub-session · ${num(v, 'failed')} failed (${num(v, 'completed')}/${num(v, 'total')})`
      : `${num(v, 'running')} sub-sessions · ${num(v, 'failed')} failed (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.waiting': (v) =>
    num(v, 'waiting') === 1
      ? `1 sub-session waiting (${num(v, 'completed')}/${num(v, 'total')})`
      : `${num(v, 'waiting')} sub-sessions waiting (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.failed': (v) =>
    num(v, 'failed') === 1
      ? `1 sub-session failed (${num(v, 'completed')}/${num(v, 'total')})`
      : `${num(v, 'failed')} sub-sessions failed (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.remoteWaiting': (v) =>
    num(v, 'count') === 1 ? '1 run waiting' : `${num(v, 'count')} runs waiting`,
};
export const MONITOR_MESSAGES_JA: Messages = {
  'monitor.title': 'ライブモニター',
  'monitor.summary.active': (v) => `${num(v, 'count')} アクティブ`,
  'monitor.summary.attention': (v) => `${num(v, 'count')} 注意`,
  'monitor.summary.error': (v) =>
    num(v, 'count') === 1 ? '1 件のエラー' : `${num(v, 'count')} 件のエラー`,
  'monitor.summary.running': (v) => `${num(v, 'count')} 実行中`,
  'monitor.view.background': 'バックグラウンドタスクあり',
  'monitor.view.active': 'すべてアクティブ',
  'monitor.view.attention': '注意とエラー',
  'monitor.view.workspace': 'ワークスペース別',
  'monitor.view.lineage': '親 / 子',
  'monitor.showIdle': 'アイドルを表示',
  'monitor.hideIdle': 'アクティブのみ',
  'monitor.status.needsApproval': '承認が必要',
  'monitor.status.askUserQuestion': '回答が必要',
  'monitor.status.error': 'ターンエラー',
  'monitor.status.running': '実行中',
  'monitor.status.background': 'バックグラウンド',
  'monitor.status.idle': 'アイドル',
  'monitor.card.current': '現在',
  'monitor.card.standalone': 'スタンドアロン',
  'monitor.card.queued': (v) => `${num(v, 'count')} 件待機中`,
  'monitor.card.parent': (v) => `親: ${str(v, 'name')}`,
  'monitor.card.children': (v) =>
    num(v, 'count') === 1
      ? '1 件のサブセッション'
      : `${num(v, 'count')} サブセッション`,
  'monitor.card.open': '開く',
  'monitor.card.stop': '停止',
  'monitor.card.stopAction': (v) => `停止: ${str(v, 'name')}`,
  'monitor.card.stopping': '停止中…',
  'monitor.card.stopFailed': 'ターンを停止できませんでした。',
  'monitor.card.lineage': 'リネージ',
  'monitor.card.selectForSplit': (v) => `選択 ${str(v, 'name')} 分割表示用`,
  'monitor.card.prCiFailing': (v) =>
    num(v, 'count') > 0 ? `CI 失敗 (${num(v, 'count')})` : 'CI 失敗',
  'monitor.card.prCiPending': (v) =>
    num(v, 'count') > 0 ? `CI 待機中 (${num(v, 'count')})` : 'CI 待機中',
  'monitor.card.prConflict': '競合',
  'monitor.card.prChangesRequested': '変更要求あり',
  'monitor.card.prApproved': '承認済み',
  'monitor.card.prThreads': (v) =>
    num(v, 'count') === 1 ? '1 件のスレッド' : `${num(v, 'count')} スレッド`,
  'monitor.split.selectedCount': (v) =>
    `${num(v, 'count')}/${num(v, 'max')} 選択中`,
  'monitor.split.openSelected': (v) => `分割ビューで開く (${num(v, 'count')})`,
  'monitor.split.openTop': (v) => `上位を分割 ${num(v, 'count')}`,
  'monitor.split.clearSelection': '選択をクリア',
  'monitor.split.limitHint': (v) => `最大 ${num(v, 'max')} ペイン`,
  'monitor.lineage.focusNotice': (v) =>
    `フォーカス中のファミリー: ${str(v, 'name')}`,
  'monitor.lineage.clearFocus': 'すべてのファミリーを表示',
  'monitor.lineage.independent': '独立したセッション',
  'monitor.lineage.parentMissing': (v) => `親 ${str(v, 'id')}`,
  'monitor.lineage.clusterSummary': (v) =>
    `${num(v, 'active')} アクティブ · ${num(v, 'attention')} 注意 · ${num(v, 'total')} 合計`,
  'monitor.workspace.groupCount': (v) =>
    num(v, 'attention') > 0
      ? `${num(v, 'total')} · ${num(v, 'attention')} 注意`
      : `${num(v, 'total')}`,
  'monitor.empty.activeTitle': '現在アクティブなセッションはありません',
  'monitor.empty.activeBody':
    '実行中、待機中、エラー、およびバックグラウンドのセッションは、ライブ状態を通じてここに自動的に表示されます。',
  'monitor.empty.showIdleAction': '最近のアイドルセッションを表示',
  'monitor.empty.attentionTitle': '対応が必要なセッションはありません',
  'monitor.empty.attentionBody':
    '監視中のすべてのセッションは正常に実行されており、保留中の承認、質問、失敗はありません。',
  'monitor.empty.filteredTitle': '一致するセッションがありません',
  'monitor.empty.filteredBody':
    'フィルターを調整またはクリアしてみてください。',
  'monitor.loadError': 'セッションの読み込みに失敗しました。',
  'subSessionFleet.summary': (v) =>
    `${num(v, 'completed')}/${num(v, 'total')} 完了`,
  'subSessionFleet.progressLabel': (v) =>
    `サブセッション群の進捗: ${num(v, 'completed')} 件完了、 ${num(v, 'running')} 件実行中、${num(v, 'waiting')} 待機中, ${num(v, 'failed')} 件失敗 / 全 ${num(v, 'total')}`,
  'subSessionFleet.count.completed': (v) => `${num(v, 'count')} 完了`,
  'subSessionFleet.count.running': (v) => `${num(v, 'count')} 実行中`,
  'subSessionFleet.count.waiting': (v) => `${num(v, 'count')} 待機中`,
  'subSessionFleet.count.failed': (v) => `${num(v, 'count')} 失敗`,
  'subSessionFleet.filter.all': 'すべて',
  'subSessionFleet.filter.running': '実行中',
  'subSessionFleet.filter.waiting': '待機中',
  'subSessionFleet.filter.issues': '問題',
  'subSessionFleet.filter.failed': '失敗',
  'subSessionFleet.filter.completed': '完了',
  'subSessionFleet.filterEmpty':
    'このステータスに一致するサブセッションはありません。',
  'subSessionFleet.filterReset': 'すべて表示',
  'subSessionFleet.stopAction': (v) => `停止: ${str(v, 'name')}`,
  'subSessionFleet.stopShort': '停止',
  'subSessionFleet.stopping': '停止中…',
  'subSessionFleet.stopFailed': 'サブセッションを停止できませんでした。',
  'subSessionFleet.chip.title': (v) =>
    `サブセッション群 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.openPanel': 'フリートパネル',
  'subSessionFleet.ack': '確認する',
  'subSessionFleet.ackAll': 'すべて確認',
  'subSessionFleet.history': '確認済みの問題',
  'subSessionFleet.unknown': 'ステータス不明',
  'subSessionFleet.reconnecting': '再接続中',
  'subSessionFleet.chip.running': (v) =>
    num(v, 'running') === 1
      ? `1 件のサブセッション (${num(v, 'completed')}/${num(v, 'total')})`
      : `${num(v, 'running')} サブセッション (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.runningFailed': (v) =>
    num(v, 'running') === 1
      ? `1 件のサブセッション · ${num(v, 'failed')} 失敗 (${num(v, 'completed')}/${num(v, 'total')})`
      : `${num(v, 'running')} サブセッション · ${num(v, 'failed')} 失敗 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.waiting': (v) =>
    num(v, 'waiting') === 1
      ? `1 件のサブセッションが待機中 (${num(v, 'completed')}/${num(v, 'total')})`
      : `${num(v, 'waiting')} 件のサブセッションが待機中 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.failed': (v) =>
    num(v, 'failed') === 1
      ? `1 件のサブセッションが失敗 (${num(v, 'completed')}/${num(v, 'total')})`
      : `${num(v, 'failed')} 件のサブセッションが失敗 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.remoteWaiting': (v) =>
    num(v, 'count') === 1
      ? '1 件の実行が待機中'
      : `${num(v, 'count')} 件の実行が待機中`,
};

export const MONITOR_MESSAGES_ZH: Messages = {
  'monitor.title': '实时监控墙',
  'monitor.summary.active': (v) => `${num(v, 'count')} 活跃`,
  'monitor.summary.attention': (v) => `${num(v, 'count')} 待干预`,
  'monitor.summary.error': (v) => `${num(v, 'count')} 报错`,
  'monitor.summary.running': (v) => `${num(v, 'count')} 运行中`,
  'monitor.view.background': '有后台任务',
  'monitor.view.active': '全部活跃',
  'monitor.view.attention': '异常与待干预',
  'monitor.view.workspace': '按工作区分组',
  'monitor.view.lineage': '父子任务聚合',
  'monitor.showIdle': '显示空闲',
  'monitor.hideIdle': '仅看活跃',
  'monitor.status.needsApproval': '待审批',
  'monitor.status.askUserQuestion': '待回答',
  'monitor.status.error': '回合报错',
  'monitor.status.running': '运行中',
  'monitor.status.background': '后台活动',
  'monitor.status.idle': '空闲',
  'monitor.card.current': '当前',
  'monitor.card.standalone': '独立会话',
  'monitor.card.queued': (v) => `排队 ${num(v, 'count')}`,
  'monitor.card.parent': (v) => `父会话：${str(v, 'name')}`,
  'monitor.card.children': (v) => `${num(v, 'count')} 个子会话`,
  'monitor.card.open': '进入会话',
  'monitor.card.stop': '停止回合',
  'monitor.card.stopAction': (v) => `停止 ${str(v, 'name')}`,
  'monitor.card.stopping': '停止中…',
  'monitor.card.stopFailed': '停止回合失败。',
  'monitor.card.lineage': '父子关系',
  'monitor.card.selectForSplit': (v) => `勾选 ${str(v, 'name')} 以便分屏打开`,
  'monitor.card.prCiFailing': (v) =>
    num(v, 'count') > 0 ? `CI 红 (${num(v, 'count')})` : 'CI 红',
  'monitor.card.prCiPending': (v) =>
    num(v, 'count') > 0 ? `CI 待定 (${num(v, 'count')})` : 'CI 待定',
  'monitor.card.prConflict': '合并冲突',
  'monitor.card.prChangesRequested': '需修改',
  'monitor.card.prApproved': '已批准',
  'monitor.card.prThreads': (v) => `${num(v, 'count')} 条评审`,
  'monitor.split.selectedCount': (v) =>
    `已选 ${num(v, 'count')}/${num(v, 'max')}`,
  'monitor.split.openSelected': (v) => `分屏打开 (${num(v, 'count')})`,
  'monitor.split.openTop': (v) => `一键分屏前 ${num(v, 'count')} 路`,
  'monitor.split.clearSelection': '清空勾选',
  'monitor.split.limitHint': (v) => `最多 ${num(v, 'max')} 格`,
  'monitor.lineage.focusNotice': (v) => `聚焦父子簇：${str(v, 'name')}`,
  'monitor.lineage.clearFocus': '显示全部父子簇',
  'monitor.lineage.independent': '独立会话',
  'monitor.lineage.parentMissing': (v) => `父会话 ${str(v, 'id')}`,
  'monitor.lineage.clusterSummary': (v) =>
    `${num(v, 'active')} 活跃 · ${num(v, 'attention')} 待干预 · 共 ${num(v, 'total')} 路`,
  'monitor.workspace.groupCount': (v) =>
    num(v, 'attention') > 0
      ? `${num(v, 'total')} 路 · ${num(v, 'attention')} 待干预`
      : `${num(v, 'total')} 路`,
  'monitor.empty.activeTitle': '当前暂无活跃会话',
  'monitor.empty.activeBody':
    '运行中、待审批、待回答、报错及后台任务会话会通过共享 live-state 自动出现在这里。',
  'monitor.empty.showIdleAction': '显示最近空闲会话',
  'monitor.empty.attentionTitle': '暂无异常或待干预会话',
  'monitor.empty.attentionBody':
    '所有监控中的会话运行平稳，没有待审批、待回答、报错或 PR 阻塞。',
  'monitor.empty.filteredTitle': '没有匹配的会话',
  'monitor.empty.filteredBody': '请尝试调整或清除筛选条件。',
  'monitor.loadError': '加载会话失败。',
  'subSessionFleet.summary': (v) =>
    `已完成 ${num(v, 'completed')}/${num(v, 'total')}`,
  'subSessionFleet.progressLabel': (v) =>
    `子任务集群进度：共 ${num(v, 'total')} 路，完成 ${num(v, 'completed')}，运行中 ${num(v, 'running')}，待干预 ${num(v, 'waiting')}，报错 ${num(v, 'failed')}`,
  'subSessionFleet.count.completed': (v) => `完成 ${num(v, 'count')}`,
  'subSessionFleet.count.running': (v) => `运行 ${num(v, 'count')}`,
  'subSessionFleet.count.waiting': (v) => `待干预 ${num(v, 'count')}`,
  'subSessionFleet.count.failed': (v) => `报错 ${num(v, 'count')}`,
  'subSessionFleet.filter.all': '全部',
  'subSessionFleet.filter.running': '运行中',
  'subSessionFleet.filter.waiting': '待干预',
  'subSessionFleet.filter.issues': '异常',
  'subSessionFleet.filter.failed': '报错',
  'subSessionFleet.filter.completed': '已完成',
  'subSessionFleet.filterEmpty': '当前状态下没有子会话。',
  'subSessionFleet.filterReset': '显示全部',
  'subSessionFleet.stopAction': (v) => `停止子会话 ${str(v, 'name')}`,
  'subSessionFleet.stopShort': '停止',
  'subSessionFleet.stopping': '停止中…',
  'subSessionFleet.stopFailed': '停止子会话失败。',
  'subSessionFleet.chip.title': (v) =>
    `子任务集群 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.openPanel': '集群面板',
  'subSessionFleet.ack': '知道了',
  'subSessionFleet.ackAll': '全部确认',
  'subSessionFleet.history': '历史异常（已确认）',
  'subSessionFleet.unknown': '状态未知',
  'subSessionFleet.reconnecting': '重连中',
  'subSessionFleet.chip.running': (v) =>
    `${num(v, 'running')} 个子会话 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.runningFailed': (v) =>
    `${num(v, 'running')} 个子会话 · ${num(v, 'failed')} 失败 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.waiting': (v) =>
    `${num(v, 'waiting')} 个子会话待处理 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.failed': (v) =>
    `${num(v, 'failed')} 个子会话失败 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.remoteWaiting': (v) =>
    `${num(v, 'count')} 个远程任务待处理`,
};

export const MONITOR_MESSAGES_ZH_TW: Messages = {
  'monitor.title': '即時監控牆',
  'monitor.summary.active': (v) => `${num(v, 'count')} 進行中`,
  'monitor.summary.attention': (v) => `${num(v, 'count')} 待處理`,
  'monitor.summary.error': (v) => `${num(v, 'count')} 錯誤`,
  'monitor.summary.running': (v) => `${num(v, 'count')} 執行中`,
  'monitor.view.background': '有背景任務',
  'monitor.view.active': '全部進行中',
  'monitor.view.attention': '異常與待處理',
  'monitor.view.workspace': '依工作區分組',
  'monitor.view.lineage': '父子任務彙整',
  'monitor.showIdle': '顯示閒置',
  'monitor.hideIdle': '僅看進行中',
  'monitor.status.needsApproval': '待核准',
  'monitor.status.askUserQuestion': '待回覆',
  'monitor.status.error': '回合錯誤',
  'monitor.status.running': '執行中',
  'monitor.status.background': '背景活動',
  'monitor.status.idle': '閒置',
  'monitor.card.current': '目前',
  'monitor.card.standalone': '獨立工作階段',
  'monitor.card.queued': (v) => `佇列 ${num(v, 'count')}`,
  'monitor.card.parent': (v) => `父工作階段：${str(v, 'name')}`,
  'monitor.card.children': (v) => `${num(v, 'count')} 個子工作階段`,
  'monitor.card.open': '開啟工作階段',
  'monitor.card.stop': '停止回合',
  'monitor.card.stopAction': (v) => `停止 ${str(v, 'name')}`,
  'monitor.card.stopping': '停止中…',
  'monitor.card.stopFailed': '停止回合失敗。',
  'monitor.card.lineage': '父子關係',
  'monitor.card.selectForSplit': (v) =>
    `勾選 ${str(v, 'name')} 以在分割檢視開啟`,
  'monitor.card.prCiFailing': (v) =>
    num(v, 'count') > 0 ? `CI 失敗 (${num(v, 'count')})` : 'CI 失敗',
  'monitor.card.prCiPending': (v) =>
    num(v, 'count') > 0 ? `CI 等待中 (${num(v, 'count')})` : 'CI 等待中',
  'monitor.card.prConflict': '合併衝突',
  'monitor.card.prChangesRequested': '需修改',
  'monitor.card.prApproved': '已核准',
  'monitor.card.prThreads': (v) => `${num(v, 'count')} 則審查`,
  'monitor.split.selectedCount': (v) =>
    `已選 ${num(v, 'count')}/${num(v, 'max')}`,
  'monitor.split.openSelected': (v) => `分割開啟 (${num(v, 'count')})`,
  'monitor.split.openTop': (v) => `分割開啟前 ${num(v, 'count')} 項`,
  'monitor.split.clearSelection': '清除勾選',
  'monitor.split.limitHint': (v) => `最多 ${num(v, 'max')} 格`,
  'monitor.lineage.focusNotice': (v) => `聚焦父子群組：${str(v, 'name')}`,
  'monitor.lineage.clearFocus': '顯示全部父子群組',
  'monitor.lineage.independent': '獨立工作階段',
  'monitor.lineage.parentMissing': (v) => `父工作階段 ${str(v, 'id')}`,
  'monitor.lineage.clusterSummary': (v) =>
    `${num(v, 'active')} 進行中 · ${num(v, 'attention')} 待處理 · 共 ${num(v, 'total')} 項`,
  'monitor.workspace.groupCount': (v) =>
    num(v, 'attention') > 0
      ? `${num(v, 'total')} 項 · ${num(v, 'attention')} 待處理`
      : `${num(v, 'total')} 項`,
  'monitor.empty.activeTitle': '目前沒有進行中的工作階段',
  'monitor.empty.activeBody':
    '執行中、待核准、待回覆、錯誤及背景任務工作階段會透過共用 live-state 自動顯示於此。',
  'monitor.empty.showIdleAction': '顯示最近閒置工作階段',
  'monitor.empty.attentionTitle': '目前沒有異常或待處理工作階段',
  'monitor.empty.attentionBody':
    '所有監控中的工作階段均運作正常，沒有待核准、待回覆、錯誤或 PR 阻擋項目。',
  'monitor.empty.filteredTitle': '沒有符合條件的工作階段',
  'monitor.empty.filteredBody': '請嘗試調整或清除篩選條件。',
  'monitor.loadError': '載入工作階段失敗。',
  'subSessionFleet.summary': (v) =>
    `已完成 ${num(v, 'completed')}/${num(v, 'total')}`,
  'subSessionFleet.progressLabel': (v) =>
    `子任務群集進度：共 ${num(v, 'total')} 項，完成 ${num(v, 'completed')}，執行中 ${num(v, 'running')}，待處理 ${num(v, 'waiting')}，失敗 ${num(v, 'failed')}`,
  'subSessionFleet.count.completed': (v) => `完成 ${num(v, 'count')}`,
  'subSessionFleet.count.running': (v) => `執行 ${num(v, 'count')}`,
  'subSessionFleet.count.waiting': (v) => `待處理 ${num(v, 'count')}`,
  'subSessionFleet.count.failed': (v) => `失敗 ${num(v, 'count')}`,
  'subSessionFleet.filter.all': '全部',
  'subSessionFleet.filter.running': '執行中',
  'subSessionFleet.filter.waiting': '待處理',
  'subSessionFleet.filter.issues': '異常',
  'subSessionFleet.filter.failed': '失敗',
  'subSessionFleet.filter.completed': '已完成',
  'subSessionFleet.filterEmpty': '此狀態下沒有子工作階段。',
  'subSessionFleet.filterReset': '顯示全部',
  'subSessionFleet.stopAction': (v) => `停止子工作階段 ${str(v, 'name')}`,
  'subSessionFleet.stopShort': '停止',
  'subSessionFleet.stopping': '停止中…',
  'subSessionFleet.stopFailed': '停止子工作階段失敗。',
  'subSessionFleet.chip.title': (v) =>
    `子任務群集 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.openPanel': '群集面板',
  'subSessionFleet.ack': '知道了',
  'subSessionFleet.ackAll': '全部確認',
  'subSessionFleet.history': '歷史異常（已確認）',
  'subSessionFleet.unknown': '狀態未知',
  'subSessionFleet.reconnecting': '重連中',
  'subSessionFleet.chip.running': (v) =>
    `${num(v, 'running')} 個子工作階段 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.runningFailed': (v) =>
    `${num(v, 'running')} 個子工作階段 · ${num(v, 'failed')} 失敗 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.waiting': (v) =>
    `${num(v, 'waiting')} 個子工作階段待處理 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.failed': (v) =>
    `${num(v, 'failed')} 個子工作階段失敗 (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.remoteWaiting': (v) =>
    `${num(v, 'count')} 個遠端任務待處理`,
};

export const MONITOR_MESSAGES_RU: Messages = {
  'monitor.title': 'Монитор сессий',
  'monitor.summary.active': (v) => `Активных: ${num(v, 'count')}`,
  'monitor.summary.attention': (v) => `Требуют внимания: ${num(v, 'count')}`,
  'monitor.summary.error': (v) => `Ошибок: ${num(v, 'count')}`,
  'monitor.summary.running': (v) => `Выполняются: ${num(v, 'count')}`,
  'monitor.view.background': 'С фоновыми задачами',
  'monitor.view.active': 'Все активные',
  'monitor.view.attention': 'Ошибки и внимание',
  'monitor.view.workspace': 'По рабочим областям',
  'monitor.view.lineage': 'Родитель / дочерние',
  'monitor.showIdle': 'Показать неактивные',
  'monitor.hideIdle': 'Только активные',
  'monitor.status.needsApproval': 'Ждёт одобрения',
  'monitor.status.askUserQuestion': 'Ждёт ответа',
  'monitor.status.error': 'Ошибка хода',
  'monitor.status.running': 'Выполняется',
  'monitor.status.background': 'В фоне',
  'monitor.status.idle': 'Ожидание',
  'monitor.card.current': 'Текущая',
  'monitor.card.standalone': 'Отдельная',
  'monitor.card.queued': (v) => `В очереди: ${num(v, 'count')}`,
  'monitor.card.parent': (v) => `Родитель: ${str(v, 'name')}`,
  'monitor.card.children': (v) => `Дочерних: ${num(v, 'count')}`,
  'monitor.card.open': 'Открыть',
  'monitor.card.stop': 'Остановить',
  'monitor.card.stopAction': (v) => `Остановить ${str(v, 'name')}`,
  'monitor.card.stopping': 'Остановка…',
  'monitor.card.stopFailed': 'Не удалось остановить ход.',
  'monitor.card.lineage': 'Связи',
  'monitor.card.selectForSplit': (v) =>
    `Выбрать ${str(v, 'name')} для разделённого вида`,
  'monitor.card.prCiFailing': (v) =>
    num(v, 'count') > 0 ? `CI сбой (${num(v, 'count')})` : 'CI сбой',
  'monitor.card.prCiPending': (v) =>
    num(v, 'count') > 0 ? `CI в работе (${num(v, 'count')})` : 'CI в работе',
  'monitor.card.prConflict': 'Конфликт',
  'monitor.card.prChangesRequested': 'Нужны правки',
  'monitor.card.prApproved': 'Одобрен',
  'monitor.card.prThreads': (v) => `Тредов: ${num(v, 'count')}`,
  'monitor.split.selectedCount': (v) =>
    `Выбрано ${num(v, 'count')}/${num(v, 'max')}`,
  'monitor.split.openSelected': (v) => `В разделённом (${num(v, 'count')})`,
  'monitor.split.openTop': (v) => `Открыть топ ${num(v, 'count')}`,
  'monitor.split.clearSelection': 'Снять выбор',
  'monitor.split.limitHint': (v) => `До ${num(v, 'max')} панелей`,
  'monitor.lineage.focusNotice': (v) => `Фокус на группе: ${str(v, 'name')}`,
  'monitor.lineage.clearFocus': 'Все группы',
  'monitor.lineage.independent': 'Независимые сессии',
  'monitor.lineage.parentMissing': (v) => `Родитель ${str(v, 'id')}`,
  'monitor.lineage.clusterSummary': (v) =>
    `Активных: ${num(v, 'active')} · Внимание: ${num(v, 'attention')} · Всего: ${num(v, 'total')}`,
  'monitor.workspace.groupCount': (v) =>
    num(v, 'attention') > 0
      ? `${num(v, 'total')} · внимание: ${num(v, 'attention')}`
      : `${num(v, 'total')}`,
  'monitor.empty.activeTitle': 'Сейчас нет активных сессий',
  'monitor.empty.activeBody':
    'Выполняющиеся, ожидающие, фоновые и ошибочные сессии появятся здесь автоматически.',
  'monitor.empty.showIdleAction': 'Показать недавние неактивные',
  'monitor.empty.attentionTitle': 'Нет сессий, требующих внимания',
  'monitor.empty.attentionBody':
    'Все отслеживаемые сессии выполняются без ожидающих одобрений, вопросов и ошибок.',
  'monitor.empty.filteredTitle': 'Подходящих сессий не найдено',
  'monitor.empty.filteredBody': 'Попробуйте изменить или сбросить фильтр.',
  'monitor.loadError': 'Не удалось загрузить список сессий.',
  'subSessionFleet.summary': (v) =>
    `Готово ${num(v, 'completed')}/${num(v, 'total')}`,
  'subSessionFleet.progressLabel': (v) =>
    `Прогресс подсессий: завершено ${num(v, 'completed')}, выполняется ${num(v, 'running')}, ожидает ${num(v, 'waiting')}, ошибок ${num(v, 'failed')} из ${num(v, 'total')}`,
  'subSessionFleet.count.completed': (v) => `Готово: ${num(v, 'count')}`,
  'subSessionFleet.count.running': (v) => `В работе: ${num(v, 'count')}`,
  'subSessionFleet.count.waiting': (v) => `Ждут: ${num(v, 'count')}`,
  'subSessionFleet.count.failed': (v) => `Ошибки: ${num(v, 'count')}`,
  'subSessionFleet.filter.all': 'Все',
  'subSessionFleet.filter.running': 'В работе',
  'subSessionFleet.filter.waiting': 'Ждут',
  'subSessionFleet.filter.issues': 'Проблемы',
  'subSessionFleet.filter.failed': 'Ошибки',
  'subSessionFleet.filter.completed': 'Готово',
  'subSessionFleet.filterEmpty': 'Нет подсессий с таким статусом.',
  'subSessionFleet.filterReset': 'Показать все',
  'subSessionFleet.stopAction': (v) => `Остановить подсессию ${str(v, 'name')}`,
  'subSessionFleet.stopShort': 'Стоп',
  'subSessionFleet.stopping': 'Остановка…',
  'subSessionFleet.stopFailed': 'Не удалось остановить подсессию.',
  'subSessionFleet.chip.title': (v) =>
    `Подсессии (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.openPanel': 'Панель подсессий',
  'subSessionFleet.ack': 'Понятно',
  'subSessionFleet.ackAll': 'Подтвердить все',
  'subSessionFleet.history': 'Подтверждённые проблемы',
  'subSessionFleet.unknown': 'Статус неизвестен',
  'subSessionFleet.reconnecting': 'Переподключение',
  'subSessionFleet.chip.running': (v) =>
    `Подсессии: ${num(v, 'running')} (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.runningFailed': (v) =>
    `Подсессии: ${num(v, 'running')} · ошибок ${num(v, 'failed')} (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.waiting': (v) =>
    `Подсессии: ждут ${num(v, 'waiting')} (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.failed': (v) =>
    `Подсессии: ошибок ${num(v, 'failed')} (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.remoteWaiting': (v) =>
    `Удалённые задачи: ждут ${num(v, 'count')}`,
};

export const MONITOR_MESSAGES_AR: Messages = {
  'monitor.title': 'لوحة المراقبة الحية',
  'monitor.summary.active': (v) => `نشطة: ${num(v, 'count')}`,
  'monitor.summary.attention': (v) => `تحتاج تدخلاً: ${num(v, 'count')}`,
  'monitor.summary.error': (v) => `أخطاء: ${num(v, 'count')}`,
  'monitor.summary.running': (v) => `قيد التشغيل: ${num(v, 'count')}`,
  'monitor.view.background': 'مع مهام في الخلفية',
  'monitor.view.active': 'كل النشطة',
  'monitor.view.attention': 'الأخطاء والتدخل',
  'monitor.view.workspace': 'حسب مساحة العمل',
  'monitor.view.lineage': 'الأصل والفرع',
  'monitor.showIdle': 'إظهار الخاملة',
  'monitor.hideIdle': 'النشطة فقط',
  'monitor.status.needsApproval': 'بانتظار الموافقة',
  'monitor.status.askUserQuestion': 'بانتظار الإجابة',
  'monitor.status.error': 'خطأ في الدور',
  'monitor.status.running': 'قيد التشغيل',
  'monitor.status.background': 'في الخلفية',
  'monitor.status.idle': 'خاملة',
  'monitor.card.current': 'الحالية',
  'monitor.card.standalone': 'مستقلة',
  'monitor.card.queued': (v) => `في الانتظار: ${num(v, 'count')}`,
  'monitor.card.parent': (v) => `الأصل: ${str(v, 'name')}`,
  'monitor.card.children': (v) => `جلسات فرعية: ${num(v, 'count')}`,
  'monitor.card.open': 'فتح',
  'monitor.card.stop': 'إيقاف',
  'monitor.card.stopAction': (v) => `إيقاف ${str(v, 'name')}`,
  'monitor.card.stopping': 'جارٍ الإيقاف…',
  'monitor.card.stopFailed': 'تعذّر إيقاف الدور.',
  'monitor.card.lineage': 'العلاقات',
  'monitor.card.selectForSplit': (v) => `تحديد ${str(v, 'name')} للعرض المقسّم`,
  'monitor.card.prCiFailing': (v) =>
    num(v, 'count') > 0 ? `فشل CI (${num(v, 'count')})` : 'فشل CI',
  'monitor.card.prCiPending': (v) =>
    num(v, 'count') > 0 ? `CI قيد الفحص (${num(v, 'count')})` : 'CI قيد الفحص',
  'monitor.card.prConflict': 'تعارض دمج',
  'monitor.card.prChangesRequested': 'مطلوب تعديلات',
  'monitor.card.prApproved': 'معتمد',
  'monitor.card.prThreads': (v) => `محادثات: ${num(v, 'count')}`,
  'monitor.split.selectedCount': (v) =>
    `محدد ${num(v, 'count')}/${num(v, 'max')}`,
  'monitor.split.openSelected': (v) => `فتح مقسّم (${num(v, 'count')})`,
  'monitor.split.openTop': (v) => `تقسيم أعلى ${num(v, 'count')}`,
  'monitor.split.clearSelection': 'إلغاء التحديد',
  'monitor.split.limitHint': (v) => `حتى ${num(v, 'max')} أجزاء`,
  'monitor.lineage.focusNotice': (v) =>
    `التركيز على المجموعة: ${str(v, 'name')}`,
  'monitor.lineage.clearFocus': 'عرض كل المجموعات',
  'monitor.lineage.independent': 'جلسات مستقلة',
  'monitor.lineage.parentMissing': (v) => `الأصل ${str(v, 'id')}`,
  'monitor.lineage.clusterSummary': (v) =>
    `نشطة: ${num(v, 'active')} · تدخل: ${num(v, 'attention')} · الإجمالي: ${num(v, 'total')}`,
  'monitor.workspace.groupCount': (v) =>
    num(v, 'attention') > 0
      ? `${num(v, 'total')} · تدخل: ${num(v, 'attention')}`
      : `${num(v, 'total')}`,
  'monitor.empty.activeTitle': 'لا توجد جلسات نشطة حالياً',
  'monitor.empty.activeBody':
    'تظهر هنا تلقائياً الجلسات قيد التشغيل أو بانتظار التدخل أو الخلفية أو ذات الأخطاء.',
  'monitor.empty.showIdleAction': 'إظهار الجلسات الخاملة الأخيرة',
  'monitor.empty.attentionTitle': 'لا توجد جلسات تحتاج تدخلاً',
  'monitor.empty.attentionBody':
    'جميع الجلسات المراقَبة تعمل بسلاسة دون موافقات أو أسئلة معلّقة أو أخطاء.',
  'monitor.empty.filteredTitle': 'لا توجد جلسات مطابقة',
  'monitor.empty.filteredBody': 'جرّب تعديل نص التصفية أو مسحه.',
  'monitor.loadError': 'تعذّر تحميل الجلسات.',
  'subSessionFleet.summary': (v) =>
    `مكتمل ${num(v, 'completed')}/${num(v, 'total')}`,
  'subSessionFleet.progressLabel': (v) =>
    `تقدّم أسطول الجلسات الفرعية: مكتمل ${num(v, 'completed')}، قيد التشغيل ${num(v, 'running')}، بانتظار التدخل ${num(v, 'waiting')}، فشل ${num(v, 'failed')} من أصل ${num(v, 'total')}`,
  'subSessionFleet.count.completed': (v) => `مكتمل: ${num(v, 'count')}`,
  'subSessionFleet.count.running': (v) => `قيد التشغيل: ${num(v, 'count')}`,
  'subSessionFleet.count.waiting': (v) => `بانتظارك: ${num(v, 'count')}`,
  'subSessionFleet.count.failed': (v) => `فشل: ${num(v, 'count')}`,
  'subSessionFleet.filter.all': 'الكل',
  'subSessionFleet.filter.running': 'قيد التشغيل',
  'subSessionFleet.filter.waiting': 'بانتظارك',
  'subSessionFleet.filter.issues': 'مشكلات',
  'subSessionFleet.filter.failed': 'فشل',
  'subSessionFleet.filter.completed': 'مكتمل',
  'subSessionFleet.filterEmpty': 'لا توجد جلسات فرعية بهذه الحالة.',
  'subSessionFleet.filterReset': 'عرض الكل',
  'subSessionFleet.stopAction': (v) => `إيقاف الجلسة الفرعية ${str(v, 'name')}`,
  'subSessionFleet.stopShort': 'إيقاف',
  'subSessionFleet.stopping': 'جارٍ الإيقاف…',
  'subSessionFleet.stopFailed': 'تعذّر إيقاف الجلسة الفرعية.',
  'subSessionFleet.chip.title': (v) =>
    `الجلسات الفرعية (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.openPanel': 'لوحة الأسطول',
  'subSessionFleet.ack': 'حسنًا',
  'subSessionFleet.ackAll': 'تأكيد الكل',
  'subSessionFleet.history': 'المشكلات المؤكدة',
  'subSessionFleet.unknown': 'الحالة غير معروفة',
  'subSessionFleet.reconnecting': 'إعادة الاتصال',
  'subSessionFleet.chip.running': (v) =>
    `جلسات فرعية: ${num(v, 'running')} (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.runningFailed': (v) =>
    `${num(v, 'running')} فرعية · فشل ${num(v, 'failed')} (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.waiting': (v) =>
    `بانتظارك ${num(v, 'waiting')} فرعية (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.failed': (v) =>
    `فشل ${num(v, 'failed')} فرعية (${num(v, 'completed')}/${num(v, 'total')})`,
  'subSessionFleet.chip.remoteWaiting': (v) =>
    `بانتظارك ${num(v, 'count')} مهمة بعيدة`,
};
