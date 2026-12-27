/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

const en = {
  tasksLoadFailed:
    'Scheduled tasks could not be loaded for {count} workspace(s) — session ownership and verify controls may be incomplete. Refresh to retry.',
  ownerUnknown:
    'Scheduled task ownership could not be verified. Refresh before stopping or resuming this watch.',
  ownerPending:
    'Checking scheduled tasks to confirm session ownership before enabling watch actions.',
  unavailable:
    'PR watches are temporarily unavailable — the workspace’s Git status could not be read.',
  unavailableNotGit:
    'PR watches are unavailable because the current workspace is not a Git repository.',
};

const ja: typeof en = {
  tasksLoadFailed:
    '{count} 件のワークスペースでスケジュールタスクを読み込めませんでした — セッションの所有権と Verify 操作が不完全な場合があります。更新して再試行してください。',
  ownerUnknown:
    'スケジュールタスクの所有権を確認できませんでした。このウォッチを停止または再開する前に更新してください。',
  ownerPending:
    'セッションの所有権を確認するためスケジュールタスクを確認しています。確認が完了するまで監視操作は無効です。',
  unavailable:
    '現在のワークスペースの Git 状態を確認できないため、PR ウォッチを一時的に読み込めません。',
  unavailableNotGit:
    '現在のワークスペースは Git リポジトリではないため、PR ウォッチは利用できません。',
};

export const watchReliability: Record<WebShellLanguage, typeof en> = {
  en,
  'zh-CN': {
    tasksLoadFailed:
      '有 {count} 个工作区的定时任务读取失败，会话归属与 Verify 控制可能不完整，请刷新重试。',
    ownerUnknown: '无法读取定时任务状态，暂无法确认所属会话，请刷新后重试。',
    ownerPending: '正在读取定时任务以确认会话归属，完成前暂不提供监视操作。',
    unavailable: '暂时无法读取当前工作区的 PR 监视，请稍后重试。',
    unavailableNotGit: '当前工作区不是 Git 仓库，无法使用 PR 监视。',
  },
  'zh-TW': {
    tasksLoadFailed:
      '有 {count} 個工作區的定時任務讀取失敗，工作階段歸屬與 Verify 控制可能不完整，請重新整理重試。',
    ownerUnknown:
      '無法讀取定時任務狀態，暫時無法確認所屬工作階段，請重新整理後重試。',
    ownerPending:
      '正在讀取定時任務以確認工作階段歸屬，完成前暫不提供監視操作。',
    unavailable: '暫時無法讀取目前工作區的 PR 監視，請稍後重試。',
    unavailableNotGit: '目前工作區不是 Git 儲存庫，無法使用 PR 監視。',
  },
  ru: {
    tasksLoadFailed:
      'Не удалось загрузить задачи по расписанию для рабочих областей: {count} — сведения о владельце и управлении Verify могут быть неполными. Обновите страницу.',
    ownerUnknown:
      'Не удалось подтвердить владельца задачи по расписанию. Обновите список перед остановкой или возобновлением наблюдения.',
    ownerPending:
      'Проверяем задачи по расписанию, чтобы подтвердить владельца сеанса; действия наблюдения недоступны до завершения проверки.',
    unavailable:
      'Наблюдение за PR временно недоступно — не удалось определить состояние Git рабочей области.',
    unavailableNotGit:
      'Наблюдение за PR недоступно, так как текущая рабочая область не является Git-репозиторием.',
  },
  ar: {
    tasksLoadFailed:
      'تعذّر تحميل المهام المجدولة لـ {count} من مساحات العمل — قد تكون ملكية الجلسة وعناصر تحكم Verify غير مكتملة. أعد التحديث للمحاولة مجددًا.',
    ownerUnknown:
      'تعذّر التحقق من ملكية المهمة المجدولة. أعد التحديث قبل إيقاف هذه المراقبة أو استئنافها.',
    ownerPending:
      'جارٍ التحقق من المهام المجدولة لتأكيد ملكية الجلسة؛ تبقى إجراءات المراقبة معطّلة حتى اكتمال التحقق.',
    unavailable:
      'مراقبة طلبات السحب غير متاحة مؤقتًا — تعذّر قراءة حالة Git لمساحة العمل.',
    unavailableNotGit:
      'مراقبة طلبات السحب غير متاحة لأن مساحة العمل الحالية ليست مستودع Git.',
  },
  ja,
};
