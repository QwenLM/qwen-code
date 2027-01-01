/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  WEB_SHELL_LANGUAGES,
  type WebShellLanguage,
} from '../../i18n-language';

export const inboxCaseRoutingMessages = {
  selected: [
    'Model routing: selected',
    '模型路由：已选择',
    '模型路由：已選擇',
    'Маршрутизация: модель выбрана',
    'توجيه النموذج: تم الاختيار',
    'モデルルーティング：選択済み',
  ],
  paused: [
    'Model routing: paused',
    '模型路由：已暂停',
    '模型路由：已暫停',
    'Маршрутизация приостановлена',
    'توجيه النموذج: متوقف مؤقتًا',
    'モデルルーティング：一時停止中',
  ],
  pool: [
    'Model pool',
    '模型池',
    '模型池',
    'Пул моделей',
    'مجموعة النماذج',
    'モデルプール',
  ],
  model: ['Model', '模型', '模型', 'Модель', 'النموذج', 'モデル'],
  effort: [
    'Reasoning effort',
    '推理强度',
    '推理強度',
    'Глубина рассуждений',
    'جهد الاستدلال',
    '推論強度',
  ],
  fallback: [
    'Fallback reason',
    '回退原因',
    '回退原因',
    'Причина переключения',
    'سبب الانتقال إلى البديل',
    'フォールバックの理由',
  ],
  pause: [
    'Pause reason',
    '暂停原因',
    '暫停原因',
    'Причина приостановки',
    'سبب التوقف المؤقت',
    '一時停止の理由',
  ],
  skipped: [
    'Skipped candidates',
    '跳过的候选模型',
    '略過的候選模型',
    'Пропущенные кандидаты',
    'النماذج المرشحة التي تم تخطيها',
    'スキップした候補',
  ],
  quota: [
    'Quota exhausted',
    '配额耗尽',
    '配額耗盡',
    'Квота исчерпана',
    'نفدت الحصة',
    'クォータ不足',
  ],
  'rate-limit': [
    'Rate limited',
    '触发限流',
    '觸發限流',
    'Превышен лимит запросов',
    'تم تجاوز معدل الطلبات',
    'レート制限',
  ],
  'service-unavailable': [
    'Service unavailable',
    '服务不可用',
    '服務無法使用',
    'Сервис недоступен',
    'الخدمة غير متاحة',
    'サービス利用不可',
  ],
  'context-incompatible': [
    'Incompatible context',
    '上下文不兼容',
    '上下文不相容',
    'Несовместимый контекст',
    'السياق غير متوافق',
    'コンテキスト非対応',
  ],
  'config-invalid': [
    'Invalid configuration',
    '配置无效',
    '設定無效',
    'Неверная конфигурация',
    'إعداد غير صالح',
    '設定が無効',
  ],
  'task-category-mismatch': [
    'Task category mismatch',
    '任务类别不匹配',
    '任務類別不符',
    'Категория задачи не совпадает',
    'فئة المهمة غير مطابقة',
    'タスクのカテゴリが不一致',
  ],
  'no-available-candidate': [
    'No available candidates',
    '没有可用的候选模型',
    '沒有可用的候選模型',
    'Нет доступных кандидатов',
    'لا توجد نماذج مرشحة متاحة',
    '利用可能な候補なし',
  ],
  'settings-unreadable': [
    'Cannot read settings',
    '无法读取设置',
    '無法讀取設定',
    'Не удалось прочитать настройки',
    'تعذرت قراءة الإعدادات',
    '設定を読み取れません',
  ],
  'preferences-unreadable': [
    'Cannot read preferences',
    '无法读取偏好',
    '無法讀取偏好',
    'Не удалось прочитать предпочтения',
    'تعذرت قراءة التفضيلات',
    '優先設定を読み取れません',
  ],
  'conflicting-preferences': [
    'Conflicting preferences',
    '偏好冲突',
    '偏好衝突',
    'Конфликт предпочтений',
    'تفضيلات متعارضة',
    '優先設定が競合',
  ],
  'missing-preferred-tier-pool': [
    'No pool for the preferred tier',
    '偏好档位没有模型池',
    '偏好等級沒有模型池',
    'Нет пула нужного уровня',
    'لا توجد مجموعة للمستوى المفضل',
    '優先レベルのプールなし',
  ],
  'multiple-preferred-tier-pools': [
    'Multiple pools for the preferred tier',
    '偏好档位有多个模型池',
    '偏好等級有多個模型池',
    'Несколько пулов нужного уровня',
    'عدة مجموعات للمستوى المفضل',
    '優先レベルのプールが複数あります',
  ],
  'multiple-flash-pools': [
    'Multiple Flash pools',
    '有多个 Flash 模型池',
    '有多個 Flash 模型池',
    'Несколько пулов Flash',
    'عدة مجموعات Flash',
    'Flash プールが複数あります',
  ],
  'multiple-high-pools': [
    'Multiple High pools',
    '有多个 High 模型池',
    '有多個 High 模型池',
    'Несколько пулов High',
    'عدة مجموعات High',
    'High プールが複数あります',
  ],
  'multiple-purpose-pools': [
    'Multiple pools for this purpose',
    '该用途有多个模型池',
    '此用途有多個模型池',
    'Несколько пулов для этой цели',
    'عدة مجموعات لهذا الغرض',
    'この用途のプールが複数あります',
  ],
} satisfies Record<string, [string, string, string, string, string, string]>;

export function routingMessages(language: WebShellLanguage) {
  const index = WEB_SHELL_LANGUAGES.indexOf(language);
  return (key: keyof typeof inboxCaseRoutingMessages) =>
    inboxCaseRoutingMessages[key][index];
}
