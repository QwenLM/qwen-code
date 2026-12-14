/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, plural, ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const OVERVIEW_MESSAGES_EN: Record<string, MessageEntry> = {
  'sessionsOverview.status.error': 'Error',
  'sessionsOverview.filter.error': 'Errors',
  'sessionsOverview.filter.background': 'Background',
  'sessionsOverview.filter.prAttention': 'PR needs action',
  'sessionsOverview.filter.prMerged': 'PR merged',
  'sessionsOverview.groupByParent': 'Group sub-sessions',
  'sessionsOverview.groupByParentHint':
    'Fold sub-sessions under their parent session within each workspace',
  'sessionsOverview.expandGroup': (v) =>
    `Expand sub-sessions for ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseGroup': (v) =>
    `Collapse sub-sessions for ${v?.['name'] ?? ''}`,
  'sessionsOverview.childCount': (v) => plural(v?.['count'], 'sub-session'),
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} waiting`,
  'sessionsOverview.childErrorCount': (v) => plural(v?.['count'], 'error'),
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} running`,
  'sessionsOverview.childBackgroundCount': (v) =>
    `${v?.['count'] ?? 0} background`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} PR alert`,
  'sessionsOverview.subsessionBadge': 'Sub-session',
  'sessionsOverview.progress.queued': (v) => `+${v?.['count'] ?? 0} queued`,
  'sessionsOverview.progress.background': 'Background',
  'sessionsOverview.progress.prConflict': 'PR conflict',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1
      ? `CI failing (${v?.['count']})`
      : 'CI failing',
  'sessionsOverview.progress.prChangesRequested': 'Changes requested',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} unresolved`,
  'sessionsOverview.progress.prBehind': 'Branch behind',
  'sessionsOverview.progress.prBlocked': 'Merge blocked',
  'sessionsOverview.progress.prReady': 'Ready to merge',
  'sessionsOverview.progress.prPendingCi': 'CI running',
  'sessionsOverview.progress.prMerged': 'PR merged',
  'sessionsOverview.stopTurn': 'Stop turn',
  'sessionsOverview.stopTurnHint': 'Cancel the active turn for this session',
  'sessionsOverview.bulkStop': 'Stop turn',
  'sessionsOverview.bulkStopCount': (v) => `Stop (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `Cancel active turns for ${plural(v?.['count'], 'selected session')}`,
  'sessionsOverview.confirmStopTitle': 'Stop active turn?',
  'sessionsOverview.confirmStop': (v) =>
    `Cancel the active turn in "${v?.['name'] ?? ''}"? The session and its history will be kept.`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `Stop ${plural(v?.['count'], 'active session')}?`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `Cancel active turns in ${plural(v?.['count'], 'selected session')}? Their sessions and history will be kept.`,
  'sessionsOverview.stopFailed': 'Failed to stop turn',
  'sessionsOverview.stopPartialFailure': (v) =>
    `Stopped ${v?.['succeeded'] ?? 0} of ${v?.['total'] ?? 0} sessions; ${v?.['failed'] ?? 0} failed (${v?.['details'] ?? ''})`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `Failed to stop ${plural(v?.['failed'], 'session')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseSession': 'Release session',
  'sessionsOverview.releaseSessionHint':
    'Unload this idle session from daemon memory and free its ACP slot (history stays on disk)',
  'sessionsOverview.bulkRelease': 'Release',
  'sessionsOverview.bulkReleaseCount': (v) => `Release (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `Unload ${plural(v?.['count'], 'idle live session')} from daemon memory to free ACP slots`,
  'sessionsOverview.confirmReleaseTitle': 'Release idle session?',
  'sessionsOverview.confirmRelease': (v) =>
    `Unload "${v?.['name'] ?? ''}" from daemon memory and free its ACP slot? Persisted history stays on disk and can be reopened later.`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `Release ${plural(v?.['count'], 'idle session')}?`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `Unload ${plural(v?.['count'], 'selected idle session')} from daemon memory and free their ACP slots? Persisted history stays on disk.`,
  'sessionsOverview.releaseFailed': 'Failed to release session',
  'sessionsOverview.releasePartialFailure': (v) =>
    `Released ${v?.['succeeded'] ?? 0} of ${v?.['total'] ?? 0} sessions; ${v?.['failed'] ?? 0} failed (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `Failed to release ${plural(v?.['failed'], 'session')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.ambiguousSessionUnavailable':
    'Unavailable while another workspace has a live session with the same ID.',
  'sessionsOverview.sidePanelToggle': 'Side panel',
  'sessionsOverview.sidePanelToggleHint':
    'Open clicked sessions in a side panel without leaving the overview',
  'sessionsOverview.sidePaneRegion': 'Session side panel',
  'sessionsOverview.sidePaneBack': 'Back to overview',
  'sessionsOverview.sidePaneClose': 'Close side panel',
  'sessionsOverview.sidePaneOpenFull': 'Open full screen',
  'sessionsOverview.sidePaneOpenNewTab': 'Open in new tab',
  'sessionsOverview.sidePanePrevious': 'Previous session (Alt+↑)',
  'sessionsOverview.sidePaneNext': 'Next session (Alt+↓)',
  'sessionsOverview.sidePaneResize': 'Resize session overview and side panel',
  'sessionsOverview.sidePaneError': 'Failed to render session',
  'sessionsOverview.sidePaneArchivedNotice': 'This session was archived.',
};

export const OVERVIEW_MESSAGES_ZH: Record<string, MessageEntry> = {
  'sessionsOverview.status.error': '报错',
  'sessionsOverview.filter.error': '报错',
  'sessionsOverview.filter.background': '后台任务',
  'sessionsOverview.filter.prAttention': 'PR 需处理',
  'sessionsOverview.filter.prMerged': 'PR 已合并待收尾',
  'sessionsOverview.groupByParent': '父子归组',
  'sessionsOverview.groupByParentHint':
    '在同一工作区内将子会话折叠归组到父会话下',
  'sessionsOverview.expandGroup': (v) => `展开「${v?.['name'] ?? ''}」的子会话`,
  'sessionsOverview.collapseGroup': (v) =>
    `折叠「${v?.['name'] ?? ''}」的子会话`,
  'sessionsOverview.childCount': (v) => `${v?.['count'] ?? 0} 个子会话`,
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} 待处理`,
  'sessionsOverview.childErrorCount': (v) => `${v?.['count'] ?? 0} 报错`,
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} 运行中`,
  'sessionsOverview.childBackgroundCount': (v) => `${v?.['count'] ?? 0} 后台`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} PR 告警`,
  'sessionsOverview.subsessionBadge': '子会话',
  'sessionsOverview.progress.queued': (v) => `排队 +${v?.['count'] ?? 0}`,
  'sessionsOverview.progress.background': '后台任务',
  'sessionsOverview.progress.prConflict': 'PR 冲突',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `CI 失败 (${v?.['count']})` : 'CI 失败',
  'sessionsOverview.progress.prChangesRequested': '需修改',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} 条未解评论`,
  'sessionsOverview.progress.prBehind': '分支落后',
  'sessionsOverview.progress.prBlocked': '合并受阻',
  'sessionsOverview.progress.prReady': '可合并',
  'sessionsOverview.progress.prPendingCi': 'CI 运行中',
  'sessionsOverview.progress.prMerged': 'PR 已合并',
  'sessionsOverview.stopTurn': '停止回合',
  'sessionsOverview.stopTurnHint': '取消该会话当前正在执行的回合',
  'sessionsOverview.bulkStop': '停止回合',
  'sessionsOverview.bulkStopCount': (v) => `停止 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `取消已选中 ${v?.['count'] ?? 0} 个活跃会话的当前回合`,
  'sessionsOverview.confirmStopTitle': '停止当前回合？',
  'sessionsOverview.confirmStop': (v) =>
    `确认取消「${v?.['name'] ?? ''}」当前正在运行的回合？会话与历史记录将保留。`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `停止 ${v?.['count'] ?? 0} 个活跃会话？`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `确认取消已选中 ${v?.['count'] ?? 0} 个会话的当前回合？会话与历史记录均会保留。`,
  'sessionsOverview.stopFailed': '停止回合失败',
  'sessionsOverview.stopPartialFailure': (v) =>
    `已停止 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 个会话，${v?.['failed'] ?? 0} 个失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `停止 ${v?.['failed'] ?? 0} 个会话失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseSession': '释放空闲会话',
  'sessionsOverview.releaseSessionHint':
    '从 Daemon 内存中卸载此空闲会话并释放 ACP 槽位（历史仍保留在磁盘）',
  'sessionsOverview.bulkRelease': '释放空闲会话',
  'sessionsOverview.bulkReleaseCount': (v) => `释放 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `从 Daemon 内存中释放已选中 ${v?.['count'] ?? 0} 个空闲常驻会话并回收 ACP 槽位`,
  'sessionsOverview.confirmReleaseTitle': '释放空闲会话？',
  'sessionsOverview.confirmRelease': (v) =>
    `确认从 Daemon 内存中卸载「${v?.['name'] ?? ''}」以释放内存与 ACP 槽位？持久化历史将保留在磁盘上，后续可重新打开。`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `释放 ${v?.['count'] ?? 0} 个空闲会话？`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `确认从 Daemon 内存中卸载已选中 ${v?.['count'] ?? 0} 个空闲会话并回收 ACP 槽位？持久化历史将保留在磁盘上。`,
  'sessionsOverview.releaseFailed': '释放会话失败',
  'sessionsOverview.releasePartialFailure': (v) =>
    `已释放 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 个会话，${v?.['failed'] ?? 0} 个失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `释放 ${v?.['failed'] ?? 0} 个会话失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.ambiguousSessionUnavailable':
    '其他工作区存在同 ID 的活跃会话，无法在总览中直接操作。',
  'sessionsOverview.sidePanelToggle': '右侧打开',
  'sessionsOverview.sidePanelToggleHint':
    '点击会话时在右侧分栏直接打开，不离开总览',
  'sessionsOverview.sidePaneRegion': '右侧会话面板',
  'sessionsOverview.sidePaneBack': '返回总览',
  'sessionsOverview.sidePaneClose': '关闭右侧会话',
  'sessionsOverview.sidePaneOpenFull': '全屏打开',
  'sessionsOverview.sidePaneOpenNewTab': '新标签页打开',
  'sessionsOverview.sidePanePrevious': '上一条会话 (Alt+↑)',
  'sessionsOverview.sidePaneNext': '下一条会话 (Alt+↓)',
  'sessionsOverview.sidePaneResize': '调整总览与右侧会话宽度比例',
  'sessionsOverview.sidePaneError': '会话渲染失败',
  'sessionsOverview.sidePaneArchivedNotice': '该会话已归档。',
};

export const OVERVIEW_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'sessionsOverview.status.error': '錯誤',
  'sessionsOverview.filter.error': '錯誤',
  'sessionsOverview.filter.background': '背景工作',
  'sessionsOverview.filter.prAttention': 'PR 待處理',
  'sessionsOverview.filter.prMerged': 'PR 已合併待收尾',
  'sessionsOverview.groupByParent': '父子分組',
  'sessionsOverview.groupByParentHint':
    '在同一工作區內將子工作階段摺疊分組到父工作階段下',
  'sessionsOverview.expandGroup': (v) =>
    `展開「${v?.['name'] ?? ''}」的子工作階段`,
  'sessionsOverview.collapseGroup': (v) =>
    `摺疊「${v?.['name'] ?? ''}」的子工作階段`,
  'sessionsOverview.childCount': (v) => `${v?.['count'] ?? 0} 個子工作階段`,
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} 待處理`,
  'sessionsOverview.childErrorCount': (v) => `${v?.['count'] ?? 0} 錯誤`,
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} 執行中`,
  'sessionsOverview.childBackgroundCount': (v) => `${v?.['count'] ?? 0} 背景`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} PR 警示`,
  'sessionsOverview.subsessionBadge': '子工作階段',
  'sessionsOverview.progress.queued': (v) => `佇列 +${v?.['count'] ?? 0}`,
  'sessionsOverview.progress.background': '背景工作',
  'sessionsOverview.progress.prConflict': 'PR 衝突',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `CI 失敗 (${v?.['count']})` : 'CI 失敗',
  'sessionsOverview.progress.prChangesRequested': '需修改',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} 則未解決討論`,
  'sessionsOverview.progress.prBehind': '分支落後',
  'sessionsOverview.progress.prBlocked': '合併受阻',
  'sessionsOverview.progress.prReady': '可合併',
  'sessionsOverview.progress.prPendingCi': 'CI 執行中',
  'sessionsOverview.progress.prMerged': 'PR 已合併',
  'sessionsOverview.stopTurn': '停止回合',
  'sessionsOverview.stopTurnHint': '取消此工作階段目前執行中的回合',
  'sessionsOverview.bulkStop': '停止回合',
  'sessionsOverview.bulkStopCount': (v) => `停止 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `取消已選取 ${v?.['count'] ?? 0} 個作用中工作階段的目前回合`,
  'sessionsOverview.confirmStopTitle': '停止目前回合？',
  'sessionsOverview.confirmStop': (v) =>
    `確定要取消「${v?.['name'] ?? ''}」目前執行中的回合？工作階段與歷史紀錄將會保留。`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `停止 ${v?.['count'] ?? 0} 個作用中工作階段？`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `確定要取消已選取 ${v?.['count'] ?? 0} 個工作階段的目前回合？工作階段與歷史紀錄皆會保留。`,
  'sessionsOverview.stopFailed': '停止回合失敗',
  'sessionsOverview.stopPartialFailure': (v) =>
    `已停止 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 個工作階段，${v?.['failed'] ?? 0} 個失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `停止 ${v?.['failed'] ?? 0} 個工作階段失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseSession': '釋放閒置工作階段',
  'sessionsOverview.releaseSessionHint':
    '從 Daemon 記憶體卸載此閒置工作階段並釋放 ACP 插槽（歷史紀錄仍保留於磁碟）',
  'sessionsOverview.bulkRelease': '釋放閒置工作階段',
  'sessionsOverview.bulkReleaseCount': (v) => `釋放 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `從 Daemon 記憶體釋放已選取 ${v?.['count'] ?? 0} 個閒置常駐工作階段並回收 ACP 插槽`,
  'sessionsOverview.confirmReleaseTitle': '釋放閒置工作階段？',
  'sessionsOverview.confirmRelease': (v) =>
    `確定要從 Daemon 記憶體卸載「${v?.['name'] ?? ''}」以釋放記憶體與 ACP 插槽？持久化歷史紀錄仍保留在磁碟上，之後可重新開啟。`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `釋放 ${v?.['count'] ?? 0} 個閒置工作階段？`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `確定要從 Daemon 記憶體卸載已選取 ${v?.['count'] ?? 0} 個閒置工作階段並回收 ACP 插槽？持久化歷史紀錄仍保留在磁碟上。`,
  'sessionsOverview.releaseFailed': '釋放工作階段失敗',
  'sessionsOverview.releasePartialFailure': (v) =>
    `已釋放 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 個工作階段，${v?.['failed'] ?? 0} 個失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `釋放 ${v?.['failed'] ?? 0} 個工作階段失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.ambiguousSessionUnavailable':
    '其他工作區存在相同 ID 的作用中工作階段，無法於總覽直接操作。',
  'sessionsOverview.sidePanelToggle': '右側開啟',
  'sessionsOverview.sidePanelToggleHint':
    '點擊工作階段時於右側分欄直接開啟，無需離開總覽',
  'sessionsOverview.sidePaneRegion': '右側工作階段面板',
  'sessionsOverview.sidePaneBack': '返回總覽',
  'sessionsOverview.sidePaneClose': '關閉右側工作階段',
  'sessionsOverview.sidePaneOpenFull': '全螢幕開啟',
  'sessionsOverview.sidePaneOpenNewTab': '在新分頁開啟',
  'sessionsOverview.sidePanePrevious': '上一筆工作階段 (Alt+↑)',
  'sessionsOverview.sidePaneNext': '下一筆工作階段 (Alt+↓)',
  'sessionsOverview.sidePaneResize': '調整總覽與右側工作階段寬度比例',
  'sessionsOverview.sidePaneError': '工作階段算繪失敗',
  'sessionsOverview.sidePaneArchivedNotice': '此工作階段已封存。',
};

export const OVERVIEW_MESSAGES_RU: Record<string, MessageEntry> = {
  'sessionsOverview.status.error': 'Ошибка',
  'sessionsOverview.filter.error': 'Ошибки',
  'sessionsOverview.filter.background': 'Фоновые',
  'sessionsOverview.filter.prAttention': 'PR требует действий',
  'sessionsOverview.filter.prMerged': 'PR влиты',
  'sessionsOverview.groupByParent': 'Группировать подсессии',
  'sessionsOverview.groupByParentHint':
    'Сворачивать дочерние сессии под родительской в пределах рабочей области',
  'sessionsOverview.expandGroup': (v) =>
    `Развернуть подсессии для ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseGroup': (v) =>
    `Свернуть подсессии для ${v?.['name'] ?? ''}`,
  'sessionsOverview.childCount': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'подсессия', 'подсессии', 'подсессий')}`,
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} ожидают`,
  'sessionsOverview.childErrorCount': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'ошибка', 'ошибки', 'ошибок')}`,
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} в работе`,
  'sessionsOverview.childBackgroundCount': (v) => `${v?.['count'] ?? 0} в фоне`,
  'sessionsOverview.childPrAttentionCount': (v) => `${v?.['count'] ?? 0} PR`,
  'sessionsOverview.subsessionBadge': 'Подсессия',
  'sessionsOverview.progress.queued': (v) => `+${v?.['count'] ?? 0} в очереди`,
  'sessionsOverview.progress.background': 'Фон',
  'sessionsOverview.progress.prConflict': 'Конфликт PR',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `Сбой CI (${v?.['count']})` : 'Сбой CI',
  'sessionsOverview.progress.prChangesRequested': 'Нужны правки',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} нереш.`,
  'sessionsOverview.progress.prBehind': 'Отстаёт',
  'sessionsOverview.progress.prBlocked': 'Заблокирован',
  'sessionsOverview.progress.prReady': 'Готов к слиянию',
  'sessionsOverview.progress.prPendingCi': 'CI идёт',
  'sessionsOverview.progress.prMerged': 'PR влит',
  'sessionsOverview.stopTurn': 'Остановить ход',
  'sessionsOverview.stopTurnHint': 'Отменить активный ход в этой сессии',
  'sessionsOverview.bulkStop': 'Остановить ход',
  'sessionsOverview.bulkStopCount': (v) => `Остановить (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `Отменить активные ходы для ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'выбранной сессии', 'выбранных сессий', 'выбранных сессий')}`,
  'sessionsOverview.confirmStopTitle': 'Остановить активный ход?',
  'sessionsOverview.confirmStop': (v) =>
    `Отменить активный ход в «${v?.['name'] ?? ''}»? Сессия и её история сохранятся.`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `Остановить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'активную сессию', 'активные сессии', 'активных сессий')}?`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `Отменить активные ходы в ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'выбранной сессии', 'выбранных сессиях', 'выбранных сессиях')}? Сессии и история сохранятся.`,
  'sessionsOverview.stopFailed': 'Не удалось остановить ход',
  'sessionsOverview.stopPartialFailure': (v) =>
    `Остановлено ${v?.['succeeded'] ?? 0} из ${v?.['total'] ?? 0} сессий; ошибок: ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `Не удалось остановить ${v?.['failed'] ?? 0} ${ruPlural(v?.['failed'], 'сессию', 'сессии', 'сессий')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseSession': 'Освободить сессию',
  'sessionsOverview.releaseSessionHint':
    'Выгрузить простаивающую сессию из памяти демона и освободить слот ACP (история останется на диске)',
  'sessionsOverview.bulkRelease': 'Освободить',
  'sessionsOverview.bulkReleaseCount': (v) =>
    `Освободить (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `Выгрузить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'простаивающую сессию', 'простаивающие сессии', 'простаивающих сессий')} из памяти демона`,
  'sessionsOverview.confirmReleaseTitle': 'Освободить простаивающую сессию?',
  'sessionsOverview.confirmRelease': (v) =>
    `Выгрузить «${v?.['name'] ?? ''}» из памяти демона и освободить слот ACP? История на диске сохранится.`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `Освободить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'простаивающую сессию', 'простаивающие сессии', 'простаивающих сессий')}?`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `Выгрузить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'выбранную простаивающую сессию', 'выбранные простаивающие сессии', 'выбранных простаивающих сессий')} из памяти демона и освободить слоты ACP? История на диске сохранится.`,
  'sessionsOverview.releaseFailed': 'Не удалось освободить сессию',
  'sessionsOverview.releasePartialFailure': (v) =>
    `Освобождено ${v?.['succeeded'] ?? 0} из ${v?.['total'] ?? 0} сессий; ошибок: ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `Не удалось освободить ${v?.['failed'] ?? 0} ${ruPlural(v?.['failed'], 'сессию', 'сессии', 'сессий')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.ambiguousSessionUnavailable':
    'Недоступно, пока в другой рабочей области есть активная сессия с тем же ID.',
  'sessionsOverview.sidePanelToggle': 'Боковая панель',
  'sessionsOverview.sidePanelToggleHint':
    'Открывать выбранные сессии в боковой панели, не покидая обзор',
  'sessionsOverview.sidePaneRegion': 'Боковая панель сессии',
  'sessionsOverview.sidePaneBack': 'Назад к обзору',
  'sessionsOverview.sidePaneClose': 'Закрыть боковую панель',
  'sessionsOverview.sidePaneOpenFull': 'Открыть на весь экран',
  'sessionsOverview.sidePaneOpenNewTab': 'Открыть в новой вкладке',
  'sessionsOverview.sidePanePrevious': 'Предыдущая сессия (Alt+↑)',
  'sessionsOverview.sidePaneNext': 'Следующая сессия (Alt+↓)',
  'sessionsOverview.sidePaneResize': 'Изменить ширину обзора и боковой панели',
  'sessionsOverview.sidePaneError': 'Не удалось отобразить сессию',
  'sessionsOverview.sidePaneArchivedNotice': 'Эта сессия архивирована.',
};

export const OVERVIEW_MESSAGES_AR: Record<string, MessageEntry> = {
  'sessionsOverview.status.error': 'خطأ',
  'sessionsOverview.filter.error': 'الأخطاء',
  'sessionsOverview.filter.background': 'في الخلفية',
  'sessionsOverview.filter.prAttention': 'طلبات سحب تحتاج إجراء',
  'sessionsOverview.filter.prMerged': 'طلبات سحب مدمجة',
  'sessionsOverview.groupByParent': 'تجميع الجلسات الفرعية',
  'sessionsOverview.groupByParentHint':
    'طيّ الجلسات الفرعية تحت الجلسة الأصلية داخل كل مساحة عمل',
  'sessionsOverview.expandGroup': (v) =>
    `توسيع الجلسات الفرعية لـ ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseGroup': (v) =>
    `طيّ الجلسات الفرعية لـ ${v?.['name'] ?? ''}`,
  'sessionsOverview.childCount': (v) =>
    arPlural(
      v?.['count'],
      '0 جلسات فرعية',
      'جلسة فرعية واحدة',
      'جلستان فرعيتان',
      `${v?.['count'] ?? 0} جلسات فرعية`,
      `${v?.['count'] ?? 0} جلسة فرعية`,
      `${v?.['count'] ?? 0} جلسة فرعية`,
    ),
  'sessionsOverview.childAttentionCount': (v) =>
    `${v?.['count'] ?? 0} بانتظار إجراء`,
  'sessionsOverview.childErrorCount': (v) =>
    arPlural(
      v?.['count'],
      '0 أخطاء',
      'خطأ واحد',
      'خطآن',
      `${v?.['count'] ?? 0} أخطاء`,
      `${v?.['count'] ?? 0} خطأ`,
      `${v?.['count'] ?? 0} خطأ`,
    ),
  'sessionsOverview.childRunningCount': (v) =>
    `${v?.['count'] ?? 0} قيد التشغيل`,
  'sessionsOverview.childBackgroundCount': (v) =>
    `${v?.['count'] ?? 0} في الخلفية`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} تنبيه PR`,
  'sessionsOverview.subsessionBadge': 'جلسة فرعية',
  'sessionsOverview.progress.queued': (v) =>
    `+${v?.['count'] ?? 0} في الانتظار`,
  'sessionsOverview.progress.background': 'خلفية',
  'sessionsOverview.progress.prConflict': 'تعارض PR',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `فشل CI (${v?.['count']})` : 'فشل CI',
  'sessionsOverview.progress.prChangesRequested': 'تعديلات مطلوبة',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} غير محلولة`,
  'sessionsOverview.progress.prBehind': 'الفرع متأخر',
  'sessionsOverview.progress.prBlocked': 'الدمج محظور',
  'sessionsOverview.progress.prReady': 'جاهز للدمج',
  'sessionsOverview.progress.prPendingCi': 'CI قيد التشغيل',
  'sessionsOverview.progress.prMerged': 'PR مدمج',
  'sessionsOverview.stopTurn': 'إيقاف الجولة',
  'sessionsOverview.stopTurnHint': 'إلغاء الجولة النشطة لهذه الجلسة',
  'sessionsOverview.bulkStop': 'إيقاف الجولة',
  'sessionsOverview.bulkStopCount': (v) => `إيقاف (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `إلغاء الجولات النشطة لعدد ${v?.['count'] ?? 0} من الجلسات المحددة`,
  'sessionsOverview.confirmStopTitle': 'إيقاف الجولة النشطة؟',
  'sessionsOverview.confirmStop': (v) =>
    `هل تريد إلغاء الجولة النشطة في «${v?.['name'] ?? ''}»؟ سيتم الاحتفاظ بالجلسة وسجلها.`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `إيقاف ${v?.['count'] ?? 0} جلسات نشطة؟`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `هل تريد إلغاء الجولات النشطة في ${v?.['count'] ?? 0} جلسات محددة؟ سيتم الاحتفاظ بالجلسات وسجلاتها.`,
  'sessionsOverview.stopFailed': 'فشل إيقاف الجولة',
  'sessionsOverview.stopPartialFailure': (v) =>
    `تم إيقاف ${v?.['succeeded'] ?? 0} من ${v?.['total'] ?? 0} جلسات؛ فشل ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `فشل إيقاف ${v?.['failed'] ?? 0} جلسات (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseSession': 'تحرير الجلسة',
  'sessionsOverview.releaseSessionHint':
    'تفريغ هذه الجلسة الخاملة من ذاكرة الخدمة وتحرير منفذ ACP مع بقاء السجل على القرص',
  'sessionsOverview.bulkRelease': 'تحرير',
  'sessionsOverview.bulkReleaseCount': (v) => `تحرير (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `تفريغ ${v?.['count'] ?? 0} جلسات خاملة نشطة من ذاكرة الخدمة لتحرير منافذ ACP`,
  'sessionsOverview.confirmReleaseTitle': 'تحرير الجلسة الخاملة؟',
  'sessionsOverview.confirmRelease': (v) =>
    `هل تريد تفريغ «${v?.['name'] ?? ''}» من ذاكرة الخدمة وتحرير منفذ ACP؟ سيبقى السجل المحفوظ على القرص ويمكن إعادة فتحه لاحقًا.`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `تحرير ${v?.['count'] ?? 0} جلسات خاملة؟`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `هل تريد تفريغ ${v?.['count'] ?? 0} جلسات خاملة محددة من ذاكرة الخدمة وتحرير منافذ ACP؟ سيبقى السجل المحفوظ على القرص.`,
  'sessionsOverview.releaseFailed': 'فشل تحرير الجلسة',
  'sessionsOverview.releasePartialFailure': (v) =>
    `تم تحرير ${v?.['succeeded'] ?? 0} من ${v?.['total'] ?? 0} جلسات؛ فشل ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `فشل تحرير ${v?.['failed'] ?? 0} جلسات (${v?.['details'] ?? ''})`,
  'sessionsOverview.ambiguousSessionUnavailable':
    'غير متاح طالما توجد جلسة نشطة بالمعرّف نفسه في مساحة عمل أخرى.',
  'sessionsOverview.sidePanelToggle': 'لوحة جانبية',
  'sessionsOverview.sidePanelToggleHint':
    'فتح الجلسات المحددة في لوحة جانبية دون مغادرة النظرة العامة',
  'sessionsOverview.sidePaneRegion': 'لوحة الجلسة الجانبية',
  'sessionsOverview.sidePaneBack': 'العودة إلى النظرة العامة',
  'sessionsOverview.sidePaneClose': 'إغلاق اللوحة الجانبية',
  'sessionsOverview.sidePaneOpenFull': 'فتح بملء الشاشة',
  'sessionsOverview.sidePaneOpenNewTab': 'فتح في علامة تبويب جديدة',
  'sessionsOverview.sidePanePrevious': 'الجلسة السابقة (Alt+↑)',
  'sessionsOverview.sidePaneNext': 'الجلسة التالية (Alt+↓)',
  'sessionsOverview.sidePaneResize': 'تغيير حجم النظرة العامة واللوحة الجانبية',
  'sessionsOverview.sidePaneError': 'تعذر عرض الجلسة',
  'sessionsOverview.sidePaneArchivedNotice': 'تمت أرشفة هذه الجلسة.',
};
