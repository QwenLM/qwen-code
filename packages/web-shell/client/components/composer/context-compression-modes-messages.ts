/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type ContextCompressionModesMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const MAX_COMPRESS_INSTRUCTIONS_CHARS = 2000;

export const CONTEXT_COMPRESSION_MODES_MESSAGES_EN: Record<
  string,
  ContextCompressionModesMessage
> = {
  'local.compressArgumentHint': '[focus instructions]',
  'contextCompressionModes.viewSnapshot': 'View snapshot',
  'contextCompressionModes.addInstructions':
    '+ Add focus instructions (optional)',
  'contextCompressionModes.hideInstructions': 'Hide focus instructions',
  'contextCompressionModes.instructionsLabel': 'Focus instructions',
  'contextCompressionModes.instructionsPlaceholder':
    'Optional: mention what the summary should keep, drop, or emphasize',
  'contextCompressionModes.instructionsHint':
    'Enter to compress · Shift+Enter for a new line',
  'contextCompressionModes.instructionsCounter': (v) =>
    `${v?.count ?? 0} / ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS}`,
  'contextCompressionModes.instructionsLimit': (v) =>
    `Reached the ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS}-character limit.`,
  'contextCompressionModes.compressWithInstructions':
    'Compress with instructions',
};
export const CONTEXT_COMPRESSION_MODES_MESSAGES_JA: Record<
  string,
  ContextCompressionModesMessage
> = {
  'local.compressArgumentHint': '[フォーカス指示]',
  'contextCompressionModes.viewSnapshot': 'スナップショットを表示',
  'contextCompressionModes.addInstructions': '+ フォーカス指示を追加（任意）',
  'contextCompressionModes.hideInstructions': 'フォーカス指示を非表示',
  'contextCompressionModes.instructionsLabel': 'フォーカス指示',
  'contextCompressionModes.instructionsPlaceholder':
    '任意: サマリーに残す内容、省く内容、強調する内容を指定できます',
  'contextCompressionModes.instructionsHint':
    'Enter で圧縮 · Shift+Enter で改行',
  'contextCompressionModes.instructionsCounter': (v) =>
    `${v?.count ?? 0} / ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS}`,
  'contextCompressionModes.instructionsLimit': (v) =>
    `到達しました ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS}文字制限。`,
  'contextCompressionModes.compressWithInstructions': '指示を指定して圧縮',
};

export const CONTEXT_COMPRESSION_MODES_MESSAGES_ZH: Record<
  string,
  ContextCompressionModesMessage
> = {
  'local.compressArgumentHint': '[保留重点说明]',
  'contextCompressionModes.viewSnapshot': '查看快照',
  'contextCompressionModes.addInstructions': '+ 添加保留说明（可选）',
  'contextCompressionModes.hideInstructions': '收起保留说明',
  'contextCompressionModes.instructionsLabel': '保留说明',
  'contextCompressionModes.instructionsPlaceholder':
    '可选：说明摘要中要保留、忽略或强调的内容',
  'contextCompressionModes.instructionsHint': 'Enter 提交 · Shift+Enter 换行',
  'contextCompressionModes.instructionsCounter': (v) =>
    `${v?.count ?? 0} / ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS}`,
  'contextCompressionModes.instructionsLimit': (v) =>
    `已达 ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS} 字符上限。`,
  'contextCompressionModes.compressWithInstructions': '带说明压缩',
};

export const CONTEXT_COMPRESSION_MODES_MESSAGES_ZH_TW: Record<
  string,
  ContextCompressionModesMessage
> = {
  'local.compressArgumentHint': '[保留重點說明]',
  'contextCompressionModes.viewSnapshot': '檢視快照',
  'contextCompressionModes.addInstructions': '+ 新增保留說明（可選）',
  'contextCompressionModes.hideInstructions': '收起保留說明',
  'contextCompressionModes.instructionsLabel': '保留說明',
  'contextCompressionModes.instructionsPlaceholder':
    '可選：說明摘要中要保留、忽略或強調的內容',
  'contextCompressionModes.instructionsHint': 'Enter 提交 · Shift+Enter 換行',
  'contextCompressionModes.instructionsCounter': (v) =>
    `${v?.count ?? 0} / ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS}`,
  'contextCompressionModes.instructionsLimit': (v) =>
    `已達 ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS} 字元上限。`,
  'contextCompressionModes.compressWithInstructions': '帶說明壓縮',
};

export const CONTEXT_COMPRESSION_MODES_MESSAGES_RU: Record<
  string,
  ContextCompressionModesMessage
> = {
  'local.compressArgumentHint': '[пояснения к сжатию]',
  'contextCompressionModes.viewSnapshot': 'Показать снимок',
  'contextCompressionModes.addInstructions':
    '+ Добавить пояснения (необязательно)',
  'contextCompressionModes.hideInstructions': 'Скрыть пояснения',
  'contextCompressionModes.instructionsLabel': 'Пояснения к сжатию',
  'contextCompressionModes.instructionsPlaceholder':
    'Необязательно: что сохранить, опустить или выделить в сводке',
  'contextCompressionModes.instructionsHint':
    'Enter — сжать · Shift+Enter — новая строка',
  'contextCompressionModes.instructionsCounter': (v) =>
    `${v?.count ?? 0} / ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS}`,
  'contextCompressionModes.instructionsLimit': (v) =>
    `Достигнут лимит в ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS} символов.`,
  'contextCompressionModes.compressWithInstructions': 'Сжать с пояснениями',
};

export const CONTEXT_COMPRESSION_MODES_MESSAGES_AR: Record<
  string,
  ContextCompressionModesMessage
> = {
  'local.compressArgumentHint': '[تعليمات التركيز]',
  'contextCompressionModes.viewSnapshot': 'عرض اللقطة',
  'contextCompressionModes.addInstructions':
    '+ إضافة تعليمات للتركيز (اختياري)',
  'contextCompressionModes.hideInstructions': 'إخفاء تعليمات التركيز',
  'contextCompressionModes.instructionsLabel': 'تعليمات التركيز',
  'contextCompressionModes.instructionsPlaceholder':
    'اختياري: ما الذي يجب أن يحتفظ به الملخص أو يحذفه أو يبرزه',
  'contextCompressionModes.instructionsHint':
    'Enter للضغط · Shift+Enter لسطر جديد',
  'contextCompressionModes.instructionsCounter': (v) =>
    `${v?.count ?? 0} / ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS}`,
  'contextCompressionModes.instructionsLimit': (v) =>
    `تم بلوغ الحد الأقصى ${v?.max ?? MAX_COMPRESS_INSTRUCTIONS_CHARS} حرف.`,
  'contextCompressionModes.compressWithInstructions': 'ضغط مع التعليمات',
};
