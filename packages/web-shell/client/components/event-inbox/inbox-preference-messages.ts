/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

const labels: Record<
  string,
  [
    MessageEntry,
    MessageEntry,
    MessageEntry,
    MessageEntry,
    MessageEntry,
    MessageEntry,
  ]
> = {
  region: [
    'Handling preference suggestion',
    '处理偏好建议',
    '處理偏好建議',
    'Рекомендация правила',
    'اقتراح قاعدة معالجة',
    '処理の好みの提案',
  ],
  summary: [
    (v) =>
      `Approved ${v?.['count'] ?? 0}× · ${v?.['event'] ?? ''} → ${v?.['action'] ?? ''}`,
    (v) =>
      `已批准 ${v?.['count'] ?? 0} 次 · ${v?.['event'] ?? ''} → ${v?.['action'] ?? ''}`,
    (v) =>
      `已核准 ${v?.['count'] ?? 0} 次 · ${v?.['event'] ?? ''} → ${v?.['action'] ?? ''}`,
    (v) => {
      const count = v?.['count'] ?? 0;
      return `Одобрено ${count} ${ruPlural(count, 'раз', 'раза', 'раз')} · ${v?.['event'] ?? ''} → ${v?.['action'] ?? ''}`;
    },
    (v) => {
      const count = v?.['count'] ?? 0;
      return `تمت الموافقة ${count} ${arPlural(count, 'مرات', 'مرة', 'مرتين', 'مرات', 'مرةً', 'مرة')} · ${v?.['event'] ?? ''} → ${v?.['action'] ?? ''}`;
    },
    (v) =>
      `承認 ${v?.['count'] ?? 0} 回 · ${v?.['event'] ?? ''} → ${v?.['action'] ?? ''}`,
  ],
  reviewDraft: [
    'Review draft',
    '查看草稿',
    '檢視草稿',
    'Проверить черновик',
    'مراجعة المسودة',
    '下書きを確認',
  ],
  notNow: [
    'Not now',
    '暂不需要',
    '暫不需要',
    'Не сейчас',
    'ليس الآن',
    '今はしない',
  ],
  'action.dispatch_playbook': [
    'Dispatch playbook',
    '派发剧本',
    '派發劇本',
    'Запустить сценарий',
    'تشغيل خطة العمل',
    'プレイブックを実行',
  ],
  'action.create_session': [
    'Create session',
    '新建会话',
    '新增工作階段',
    'Создать сеанс',
    'إنشاء جلسة',
    'セッションを作成',
  ],
  'action.dismiss_event': [
    'Dismiss event',
    '忽略事件',
    '忽略事件',
    'Скрыть событие',
    'تجاهل الحدث',
    'イベントを無視',
  ],
  'event.permission_requested': [
    'Permission request',
    '权限审批',
    '權限核准',
    'Запрос разрешения',
    'طلب إذن',
    '権限リクエスト',
  ],
  'event.question_asked': [
    'Question asked',
    '等待回答',
    '等待回覆',
    'Ожидание ответа',
    'سؤال بانتظار الرد',
    '回答を待機中',
  ],
  'event.turn_errored': [
    'Turn failed',
    '回合出错',
    '回合錯誤',
    'Ошибка шага',
    'خطأ في الجولة',
    'ターンの失敗',
  ],
  'event.sub_session_failed': [
    'Sub-session failed',
    '子会话出错',
    '子工作階段錯誤',
    'Ошибка подсеанса',
    'فشل الجلسة الفرعية',
    'サブセッションの失敗',
  ],
  'event.turn_completed': [
    'Turn completed',
    '回合完成',
    '回合完成',
    'Шаг завершён',
    'اكتمال الجولة',
    'ターン完了',
  ],
  'event.sub_session_completed': [
    'Sub-session completed',
    '子会话完成',
    '子工作階段完成',
    'Подсеанс завершён',
    'اكتمال الجلسة الفرعية',
    'サブセッション完了',
  ],
  'event.pr_attention': [
    'PR attention',
    'PR 待处理',
    'PR 待處理',
    'Внимание к PR',
    'طلب سحب يحتاج متابعة',
    'PR の確認が必要',
  ],
  'event.pr_ready_to_merge': [
    'PR ready to merge',
    'PR 已可合并',
    'PR 已可合併',
    'PR готов к слиянию',
    'طلب السحب جاهز للدمج',
    'PR はマージ可能',
  ],
  'event.pr_merged_cleanup': [
    'PR merged cleanup',
    'PR 合并收尾',
    'PR 合併收尾',
    'Очистка после слияния PR',
    'تنظيف بعد دمج طلب السحب',
    'マージ済み PR の整理',
  ],
  'event.daemon_issue': [
    'Daemon alert',
    'Daemon 告警',
    'Daemon 警示',
    'Предупреждение daemon',
    'تنبيه الخدمة',
    'デーモンアラート',
  ],
  'event.main_ci_guard': [
    'Branch CI guard',
    '主干 CI 守护',
    '主幹 CI 守護',
    'Защита CI ветки',
    'حماية CI للفرع',
    'ブランチ CI ガード',
  ],
  'signal.conflict': [
    'Merge conflict',
    '合并冲突',
    '合併衝突',
    'Конфликт слияния',
    'تعارض دمج',
    'マージ競合',
  ],
  'signal.failingCi': [
    'Failing CI',
    'CI 失败',
    'CI 失敗',
    'Сбой CI',
    'فشل CI',
    'CI の失敗',
  ],
  'signal.changesRequested': [
    'Changes requested',
    '评审要求修改',
    '審查要求修改',
    'Запрошены правки',
    'مطلوب تعديلات',
    '変更リクエスト',
  ],
  'signal.unresolvedThreads': [
    'Unresolved threads',
    '未解决评论',
    '未解決評論',
    'Нерешённые обсуждения',
    'محادثات غير محلولة',
    '未解決のスレッド',
  ],
  'signal.behind': [
    'Branch behind',
    '分支落后',
    '分支落後',
    'Ветка отстаёт',
    'الفرع متأخر',
    'ブランチが遅延',
  ],
  'signal.mergeReady': [
    'Ready to merge',
    '可合并',
    '可合併',
    'Готов к слиянию',
    'جاهز للدمج',
    'マージ可能',
  ],
  'signal.merged': [
    'Merged',
    '已合并',
    '已合併',
    'Слит',
    'تم الدمج',
    'マージ済み',
  ],
};

export function preferenceMessages(
  index: number,
): Record<string, MessageEntry> {
  return Object.fromEntries(
    Object.entries(labels).map(([key, translations]) => [
      `eventInbox.preference.${key}`,
      translations[index] ?? translations[0],
    ]),
  );
}
