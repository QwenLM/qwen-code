/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const FONT_SCALE_MESSAGES_EN: Record<string, MessageEntry> = {
  'settings.label.ui.fontSize': 'Font size',
  'settings.description.ui.fontSize':
    'Adjust text size across messages, composer, sidebar, and terminal without zooming the entire page.',
  'fontScale.groupLabel': 'Font size options',
  'fontScale.option.system': 'System',
  'fontScale.option.system.detail': 'Follow browser',
  'fontScale.option.standard': 'Standard',
  'fontScale.option.large': 'Large',
  'fontScale.option.xlarge': 'Extra large',
  'fontScale.option.xxlarge': 'Largest',
  'fontScale.embeddedSystemHint':
    'Embedded view does not read the host page font size; System stays at 100%.',
  'fontScale.preview.label': 'Live preview',
  'fontScale.preview.heading': 'Readable conversation headings',
  'fontScale.preview.body':
    'Body copy and line spacing adjust together so long replies stay clear and comfortable to read.',
  'fontScale.preview.meta': 'Updated just now · Secondary caption',
  'fontScale.quick.label': 'Text size',
  'fontScale.quick.decrease': 'Decrease font size',
  'fontScale.quick.increase': 'Increase font size',
  'fontScale.quick.current': (v) =>
    `Current font size: ${v?.['label'] ?? ''} (${v?.['percent'] ?? '100%'})`,
  'fontScale.quick.cycle': (v) =>
    `Font size: ${v?.['label'] ?? ''} (${v?.['percent'] ?? '100%'}). Click to switch to ${v?.['next'] ?? ''}`,
};
export const FONT_SCALE_MESSAGES_JA: Record<string, MessageEntry> = {
  'settings.label.ui.fontSize': 'フォントサイズ',
  'settings.description.ui.fontSize':
    'ページ全体をズームせずに、メッセージ、入力欄、サイドバー、ターミナルの文字サイズを調整します。',
  'fontScale.groupLabel': 'フォントサイズのオプション',
  'fontScale.option.system': 'システム',
  'fontScale.option.system.detail': 'ブラウザーに従う',
  'fontScale.option.standard': '標準',
  'fontScale.option.large': '大',
  'fontScale.option.xlarge': '特大',
  'fontScale.option.xxlarge': '最大',
  'fontScale.embeddedSystemHint':
    '埋め込みビューはホストページのフォントサイズを読み取りません。システムは 100% のままです。',
  'fontScale.preview.label': 'ライブプレビュー',
  'fontScale.preview.heading': '読みやすい会話見出し',
  'fontScale.preview.body':
    '本文と行間は連動して調整されるため、長い返信も見やすく読みやすいまま保たれます。',
  'fontScale.preview.meta': 'たった今更新 · セカンダリキャプション',
  'fontScale.quick.label': '文字サイズ',
  'fontScale.quick.decrease': 'フォントサイズを小さくする',
  'fontScale.quick.increase': '文字サイズを大きくする',
  'fontScale.quick.current': (v) =>
    `現在のフォントサイズ: ${v?.['label'] ?? ''} (${v?.['percent'] ?? '100%'})`,
  'fontScale.quick.cycle': (v) =>
    `フォントサイズ: ${v?.['label'] ?? ''} (${v?.['percent'] ?? '100%'}）。クリックして切り替え: ${v?.['next'] ?? ''}`,
};

export const FONT_SCALE_MESSAGES_ZH: Record<string, MessageEntry> = {
  'settings.label.ui.fontSize': '字号大小',
  'settings.description.ui.fontSize':
    '调节对话正文、输入框、侧栏与终端的文字大小，无需整页缩放。',
  'fontScale.groupLabel': '字号档位选择',
  'fontScale.option.system': '跟随系统',
  'fontScale.option.system.detail': '跟随浏览器',
  'fontScale.option.standard': '标准',
  'fontScale.option.large': '大号',
  'fontScale.option.xlarge': '特大',
  'fontScale.option.xxlarge': '超大',
  'fontScale.embeddedSystemHint':
    '嵌入场景不读取宿主页面字号，选择“跟随系统”时将保持 100%。',
  'fontScale.preview.label': '实时预览',
  'fontScale.preview.heading': '清晰易读的对话标题',
  'fontScale.preview.body':
    '正文大小与行距会同步放宽，长段回复阅读起来更轻松舒适。',
  'fontScale.preview.meta': '刚刚更新 · 辅助说明文字',
  'fontScale.quick.label': '字号',
  'fontScale.quick.decrease': '缩小字号',
  'fontScale.quick.increase': '放大字号',
  'fontScale.quick.current': (v) =>
    `当前字号：${v?.['label'] ?? ''}（${v?.['percent'] ?? '100%'}）`,
  'fontScale.quick.cycle': (v) =>
    `字号：${v?.['label'] ?? ''}（${v?.['percent'] ?? '100%'}），点击切换为${v?.['next'] ?? ''}`,
};

export const FONT_SCALE_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'settings.label.ui.fontSize': '字體大小',
  'settings.description.ui.fontSize':
    '調整對話正文、輸入框、側欄與終端的文字大小，無需整頁縮放。',
  'fontScale.groupLabel': '字體大小選項',
  'fontScale.option.system': '跟隨系統',
  'fontScale.option.system.detail': '跟隨瀏覽器',
  'fontScale.option.standard': '標準',
  'fontScale.option.large': '大號',
  'fontScale.option.xlarge': '特大',
  'fontScale.option.xxlarge': '超大',
  'fontScale.embeddedSystemHint':
    '嵌入檢視不讀取宿主頁面字體大小，選擇「跟隨系統」時將維持 100%。',
  'fontScale.preview.label': '即時預覽',
  'fontScale.preview.heading': '清晰易讀的對話標題',
  'fontScale.preview.body':
    '正文大小與行距會同步放寬，長篇回覆閱讀起來更輕鬆舒適。',
  'fontScale.preview.meta': '剛剛更新 · 輔助說明文字',
  'fontScale.quick.label': '字體',
  'fontScale.quick.decrease': '縮小字體',
  'fontScale.quick.increase': '放大字體',
  'fontScale.quick.current': (v) =>
    `目前字體：${v?.['label'] ?? ''}（${v?.['percent'] ?? '100%'}）`,
  'fontScale.quick.cycle': (v) =>
    `字體：${v?.['label'] ?? ''}（${v?.['percent'] ?? '100%'}），點擊切換為${v?.['next'] ?? ''}`,
};

export const FONT_SCALE_MESSAGES_RU: Record<string, MessageEntry> = {
  'settings.label.ui.fontSize': 'Размер шрифта',
  'settings.description.ui.fontSize':
    'Изменяет размер текста в сообщениях, поле ввода, боковой панели и терминале без масштабирования всей страницы.',
  'fontScale.groupLabel': 'Параметры размера шрифта',
  'fontScale.option.system': 'Системный',
  'fontScale.option.system.detail': 'Как в браузере',
  'fontScale.option.standard': 'Обычный',
  'fontScale.option.large': 'Крупный',
  'fontScale.option.xlarge': 'Очень крупный',
  'fontScale.option.xxlarge': 'Максимальный',
  'fontScale.embeddedSystemHint':
    'Во встроенном режиме размер шрифта родительской страницы не считывается; «Системный» остаётся 100%.',
  'fontScale.preview.label': 'Предпросмотр',
  'fontScale.preview.heading': 'Читаемые заголовки диалога',
  'fontScale.preview.body':
    'Размер основного текста и межстрочный интервал увеличиваются вместе, чтобы длинные ответы читались легко.',
  'fontScale.preview.meta': 'Обновлено только что · Вспомогательная подпись',
  'fontScale.quick.label': 'Шрифт',
  'fontScale.quick.decrease': 'Уменьшить шрифт',
  'fontScale.quick.increase': 'Увеличить шрифт',
  'fontScale.quick.current': (v) =>
    `Текущий размер шрифта: ${v?.['label'] ?? ''} (${v?.['percent'] ?? '100%'})`,
  'fontScale.quick.cycle': (v) =>
    `Размер шрифта: ${v?.['label'] ?? ''} (${v?.['percent'] ?? '100%'}). Нажмите для перехода к «${v?.['next'] ?? ''}»`,
};

export const FONT_SCALE_MESSAGES_AR: Record<string, MessageEntry> = {
  'settings.label.ui.fontSize': 'حجم الخط',
  'settings.description.ui.fontSize':
    'اضبط حجم النص في الرسائل ومربع الإدخال والشريط الجانبي والطرفية دون تكبير الصفحة بالكامل.',
  'fontScale.groupLabel': 'خيارات حجم الخط',
  'fontScale.option.system': 'النظام',
  'fontScale.option.system.detail': 'حسب المتصفح',
  'fontScale.option.standard': 'قياسي',
  'fontScale.option.large': 'كبير',
  'fontScale.option.xlarge': 'كبير جداً',
  'fontScale.option.xxlarge': 'الأكبر',
  'fontScale.embeddedSystemHint':
    'لا يقرأ العرض المدمج حجم خط الصفحة المضيفة؛ يبقى خيار النظام عند 100%.',
  'fontScale.preview.label': 'معاينة فورية',
  'fontScale.preview.heading': 'عناوين محادثة واضحة وسهلة القراءة',
  'fontScale.preview.body':
    'يتغير حجم النص الأساسي وتباعد الأسطر معاً لتبقى الردود الطويلة واضحة ومريحة للقراءة.',
  'fontScale.preview.meta': 'تم التحديث للتو · نص توضيحي ثانوي',
  'fontScale.quick.label': 'حجم النص',
  'fontScale.quick.decrease': 'تصغير الخط',
  'fontScale.quick.increase': 'تكبير الخط',
  'fontScale.quick.current': (v) =>
    `حجم الخط الحالي: ${v?.['label'] ?? ''} (${v?.['percent'] ?? '100%'})`,
  'fontScale.quick.cycle': (v) =>
    `حجم الخط: ${v?.['label'] ?? ''} (${v?.['percent'] ?? '100%'}). انقر للتبديل إلى ${v?.['next'] ?? ''}`,
};
