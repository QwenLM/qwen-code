/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n, type WebShellLanguage } from '../../i18n';

export const MANAGED_PERMISSION_RULES_MESSAGES_EN = {
  modeStructured: 'Structured',
  modeRaw: 'Raw text',
  modeLabel: 'Editor mode',
  actionLabel: 'Action',
  actionAllowShort: 'Allow',
  actionAskShort: 'Ask',
  actionDenyShort: 'Deny',
  toolLabel: 'Tool',
  toolCustom: 'Custom rule',
  toolMcp: 'MCP tool',
  patternLabel: 'Pattern',
  patternBashPlaceholder: 'Optional command, e.g. git status*',
  patternWebFetchPlaceholder: 'Optional domain, e.g. example.com',
  patternMcpPlaceholder: 'e.g. mcp__server__tool',
  patternCustomPlaceholder: 'e.g. Bash(git status*) or mcp__server__tool',
  previewLabel: 'Rule preview',
  addRule: 'Add',
  quickPresets: 'Quick add',
  quotaSummary: 'Total {total}/{maxTotal}',
  quotaBuckets:
    'Allow {allow}/{maxAllow} · Ask {ask}/{maxAsk} · Deny {deny}/{maxDeny}',
  precedenceNote: 'Precedence: Deny > Ask > Allow',
  emptyTitle: 'No session permission rules yet',
  emptyHint:
    'Add rules above or pick a quick preset below to override tool permissions for this session.',
  removeRule: 'Remove rule {rule}',
  switchActionForRule: 'Action for {rule}',
  errorInvalidRule:
    'Invalid rule syntax. Use a tool name, Bash(pattern), WebFetch(domain:host), or mcp__server__tool. Path rules are not supported.',
  errorDuplicate: 'This rule already exists in {action}.',
  errorLimit:
    'Rule limit reached: up to 64 in Allow, 32 each in Ask and Deny, 64 total, and 8 KiB max.',
  errorRawSwitch:
    'Fix invalid lines or limits in Raw text before switching back to Structured view.',
  cancel: 'Cancel',
} as const;

export type ManagedPermissionRulesMessageKey =
  keyof typeof MANAGED_PERMISSION_RULES_MESSAGES_EN;

type MessageCatalog = Record<ManagedPermissionRulesMessageKey, string>;

export const MANAGED_PERMISSION_RULES_MESSAGES_ZH_CN: MessageCatalog = {
  modeStructured: '可视化配置',
  modeRaw: '批量文本',
  modeLabel: '编辑模式',
  actionLabel: '动作',
  actionAllowShort: '允许',
  actionAskShort: '询问',
  actionDenyShort: '拒绝',
  toolLabel: '工具',
  toolCustom: '自定义规则',
  toolMcp: 'MCP 工具',
  patternLabel: '匹配条件',
  patternBashPlaceholder: '可选命令模式，例如 git status*',
  patternWebFetchPlaceholder: '可选域名，例如 example.com',
  patternMcpPlaceholder: '例如 mcp__server__tool',
  patternCustomPlaceholder: '例如 Bash(git status*) 或 mcp__server__tool',
  previewLabel: '规则预览',
  addRule: '添加',
  quickPresets: '快速添加',
  quotaSummary: '共 {total}/{maxTotal} 条',
  quotaBuckets:
    '允许 {allow}/{maxAllow} · 询问 {ask}/{maxAsk} · 拒绝 {deny}/{maxDeny}',
  precedenceNote: '优先级：拒绝 > 询问 > 允许',
  emptyTitle: '当前会话尚未配置权限规则',
  emptyHint: '可在上方添加规则，或点击下方常用预设快速添加。',
  removeRule: '移除规则 {rule}',
  switchActionForRule: '切换 {rule} 的动作',
  errorInvalidRule:
    '规则语法无效。请使用工具名、Bash(命令模式)、WebFetch(domain:域名) 或 mcp__server__tool，暂不支持路径规则。',
  errorDuplicate: '该规则已存在于“{action}”列表中。',
  errorLimit:
    '已达规则容量上限：允许最多 64 条，询问与拒绝各最多 32 条，合计 64 条且不超过 8 KiB。',
  errorRawSwitch: '请先修正批量文本中的语法或容量问题，再切换回可视化配置。',
  cancel: '取消',
};

export const MANAGED_PERMISSION_RULES_MESSAGES_ZH_TW: MessageCatalog = {
  modeStructured: '視覺化設定',
  modeRaw: '批次文字',
  modeLabel: '編輯模式',
  actionLabel: '動作',
  actionAllowShort: '允許',
  actionAskShort: '詢問',
  actionDenyShort: '拒絕',
  toolLabel: '工具',
  toolCustom: '自訂規則',
  toolMcp: 'MCP 工具',
  patternLabel: '比對條件',
  patternBashPlaceholder: '選填命令模式，例如 git status*',
  patternWebFetchPlaceholder: '選填網域，例如 example.com',
  patternMcpPlaceholder: '例如 mcp__server__tool',
  patternCustomPlaceholder: '例如 Bash(git status*) 或 mcp__server__tool',
  previewLabel: '規則預覽',
  addRule: '新增',
  quickPresets: '快速新增',
  quotaSummary: '共 {total}/{maxTotal} 條',
  quotaBuckets:
    '允許 {allow}/{maxAllow} · 詢問 {ask}/{maxAsk} · 拒絕 {deny}/{maxDeny}',
  precedenceNote: '優先順序：拒絕 > 詢問 > 允許',
  emptyTitle: '目前會話尚未設定權限規則',
  emptyHint: '可在上方新增規則，或點選下方常用預設快速新增。',
  removeRule: '移除規則 {rule}',
  switchActionForRule: '切換 {rule} 的動作',
  errorInvalidRule:
    '規則語法無效。請使用工具名稱、Bash(命令模式)、WebFetch(domain:網域) 或 mcp__server__tool，暫不支援路徑規則。',
  errorDuplicate: '此規則已存在於「{action}」清單中。',
  errorLimit:
    '已達規則容量上限：允許最多 64 條，詢問與拒絕各最多 32 條，合計 64 條且不超過 8 KiB。',
  errorRawSwitch: '請先修正批次文字中的語法或容量問題，再切換回視覺化設定。',
  cancel: '取消',
};

export const MANAGED_PERMISSION_RULES_MESSAGES_RU: MessageCatalog = {
  modeStructured: 'Конструктор',
  modeRaw: 'Текст',
  modeLabel: 'Режим редактирования',
  actionLabel: 'Действие',
  actionAllowShort: 'Разрешить',
  actionAskShort: 'Спрашивать',
  actionDenyShort: 'Запретить',
  toolLabel: 'Инструмент',
  toolCustom: 'Своё правило',
  toolMcp: 'Инструмент MCP',
  patternLabel: 'Шаблон',
  patternBashPlaceholder: 'Команда (необязательно), напр. git status*',
  patternWebFetchPlaceholder: 'Домен (необязательно), напр. example.com',
  patternMcpPlaceholder: 'Напр. mcp__server__tool',
  patternCustomPlaceholder: 'Напр. Bash(git status*) или mcp__server__tool',
  previewLabel: 'Предпросмотр правила',
  addRule: 'Добавить',
  quickPresets: 'Быстрые пресеты',
  quotaSummary: 'Всего {total}/{maxTotal}',
  quotaBuckets:
    'Разрешить {allow}/{maxAllow} · Спрашивать {ask}/{maxAsk} · Запретить {deny}/{maxDeny}',
  precedenceNote: 'Приоритет: Запретить > Спрашивать > Разрешить',
  emptyTitle: 'Правила разрешений для сессии ещё не заданы',
  emptyHint:
    'Добавьте правило выше или выберите готовый пресет ниже для этой сессии.',
  removeRule: 'Удалить правило {rule}',
  switchActionForRule: 'Действие для {rule}',
  errorInvalidRule:
    'Неверный синтаксис правила. Используйте имя инструмента, Bash(шаблон), WebFetch(domain:домен) или mcp__server__tool. Правила путей не поддерживаются.',
  errorDuplicate: 'Это правило уже есть в списке «{action}».',
  errorLimit:
    'Достигнут лимит правил: до 64 в «Разрешить», по 32 в «Спрашивать» и «Запретить», всего 64 и не более 8 КиБ.',
  errorRawSwitch:
    'Исправьте ошибки синтаксиса или лимиты в текстовом режиме перед возвратом к конструктору.',
  cancel: 'Отмена',
};

export const MANAGED_PERMISSION_RULES_MESSAGES_JA: MessageCatalog = {
  modeStructured: '構造化編集',
  modeRaw: 'テキスト編集',
  modeLabel: '編集モード',
  actionLabel: 'アクション',
  actionAllowShort: '許可',
  actionAskShort: '確認',
  actionDenyShort: '拒否',
  toolLabel: 'ツール',
  toolCustom: 'カスタムルール',
  toolMcp: 'MCP ツール',
  patternLabel: 'パターン',
  patternBashPlaceholder: '任意のコマンド、例: git status*',
  patternWebFetchPlaceholder: '任意のドメイン、例: example.com',
  patternMcpPlaceholder: '例: mcp__server__tool',
  patternCustomPlaceholder: '例: Bash(git status*) または mcp__server__tool',
  previewLabel: 'ルールプレビュー',
  addRule: '追加',
  quickPresets: 'クイック追加',
  quotaSummary: '合計 {total}/{maxTotal}',
  quotaBuckets:
    '許可 {allow}/{maxAllow} · 確認 {ask}/{maxAsk} · 拒否 {deny}/{maxDeny}',
  precedenceNote: '優先順位: 拒否 > 確認 > 許可',
  emptyTitle: 'セッションの権限ルールはまだありません',
  emptyHint:
    '上でルールを追加するか、下のプリセットからワンクリックで追加できます。',
  removeRule: 'ルール {rule} を削除',
  switchActionForRule: '{rule} のアクション',
  errorInvalidRule:
    'ルール構文が無効です。ツール名、Bash(パターン)、WebFetch(domain:ホスト)、または mcp__server__tool を使用してください。パスルールは非対応です。',
  errorDuplicate: 'このルールは既に「{action}」に存在します。',
  errorLimit:
    'ルールの上限に達しました。許可は最大 64 件、確認と拒否は各最大 32 件、合計 64 件・最大 8 KiB です。',
  errorRawSwitch:
    '構造化編集に戻る前に、テキスト編集の構文エラーまたは上限超過を修正してください。',
  cancel: 'キャンセル',
};

export const MANAGED_PERMISSION_RULES_MESSAGES_AR: MessageCatalog = {
  modeStructured: 'محرر منظم',
  modeRaw: 'نص خام',
  modeLabel: 'وضع التحرير',
  actionLabel: 'الإجراء',
  actionAllowShort: 'سماح',
  actionAskShort: 'سؤال',
  actionDenyShort: 'رفض',
  toolLabel: 'الأداة',
  toolCustom: 'قاعدة مخصصة',
  toolMcp: 'أداة MCP',
  patternLabel: 'النمط',
  patternBashPlaceholder: 'أمر اختياري، مثل git status*',
  patternWebFetchPlaceholder: 'نطاق اختياري، مثل example.com',
  patternMcpPlaceholder: 'مثل mcp__server__tool',
  patternCustomPlaceholder: 'مثل Bash(git status*) أو mcp__server__tool',
  previewLabel: 'معاينة القاعدة',
  addRule: 'إضافة',
  quickPresets: 'إضافة سريعة',
  quotaSummary: 'الإجمالي {total}/{maxTotal}',
  quotaBuckets:
    'سماح {allow}/{maxAllow} · سؤال {ask}/{maxAsk} · رفض {deny}/{maxDeny}',
  precedenceNote: 'الأولوية: رفض > سؤال > سماح',
  emptyTitle: 'لا توجد قواعد أذونات لهذه الجلسة بعد',
  emptyHint:
    'أضف قواعد من الأعلى أو اختر إعداداً سريعاً أدناه لتخصيص أذونات الأدوات لهذه الجلسة.',
  removeRule: 'إزالة القاعدة {rule}',
  switchActionForRule: 'الإجراء للقاعدة {rule}',
  errorInvalidRule:
    'صيغة القاعدة غير صالحة. استخدم اسم أداة أو Bash(النمط) أو WebFetch(domain:النطاق) أو mcp__server__tool. قواعد المسارات غير مدعومة.',
  errorDuplicate: 'هذه القاعدة موجودة بالفعل في «{action}».',
  errorLimit:
    'تم بلوغ الحد الأقصى للقواعد: حتى 64 للسماح و32 لكل من السؤال والرفض، وبإجمالي 64 وبحد أقصى 8 كيلوبايت.',
  errorRawSwitch:
    'أصلح الأسطر غير الصالحة أو تجاوز الحدود في وضع النص الخام قبل العودة إلى المحرر المنظم.',
  cancel: 'إلغاء',
};

export function getManagedPermissionRulesMessages(
  language: WebShellLanguage,
): MessageCatalog {
  switch (language) {
    case 'zh-CN':
      return MANAGED_PERMISSION_RULES_MESSAGES_ZH_CN;
    case 'zh-TW':
      return MANAGED_PERMISSION_RULES_MESSAGES_ZH_TW;
    case 'ru':
      return MANAGED_PERMISSION_RULES_MESSAGES_RU;
    case 'ja':
      return MANAGED_PERMISSION_RULES_MESSAGES_JA;
    case 'ar':
      return MANAGED_PERMISSION_RULES_MESSAGES_AR;
    default:
      return MANAGED_PERMISSION_RULES_MESSAGES_EN;
  }
}

export function useManagedPermissionRulesText() {
  const { language } = useI18n();
  const catalog = getManagedPermissionRulesMessages(language);
  return (
    key: ManagedPermissionRulesMessageKey,
    vars?: Record<string, string | number>,
  ): string => {
    const template = catalog[key];
    if (!vars) return template;
    return template.replace(/\{(\w+)\}/gu, (_, name: string) =>
      String(vars[name] ?? ''),
    );
  };
}
