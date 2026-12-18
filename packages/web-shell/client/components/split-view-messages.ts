/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Interactive-only Split View copy (layout toggle, dividers, pane reorder,
// new-pane creation, sharing, sidebar coordination). The exported transcript
// document renders none of these surfaces, so the transcript build swaps this
// module for `split-view-messages.transcript-stub.ts` to keep the renderer
// inside its byte ceiling.

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const SPLIT_VIEW_MESSAGES_EN: Record<string, MessageEntry> = {
  'splitView.layoutGroup': 'Split layout',
  'splitView.layoutColumns': 'Columns',
  'splitView.layoutGrid': 'Grid',
  'splitView.resizePanes': (v) =>
    `Resize ${v?.['left'] ?? ''} and ${v?.['right'] ?? ''} (double-click to reset)`,
  'splitView.resizeHint':
    'Arrow keys resize. Home and End jump this pair to its narrowest and widest. Enter resets to equal widths.',
  'splitView.dragPaneToReorder': (v) => `Drag to reorder ${v?.['title'] ?? ''}`,
  'splitView.reorderHint': 'Use Left or Right arrow keys to reorder this pane.',
  'splitView.movePaneEarlier': 'Move pane earlier',
  'splitView.movePaneLater': 'Move pane later',
  'splitView.newSession': 'New session',
  'splitView.newSessionCreating': 'Creating…',
  'splitView.newSessionSelectWorkspace': 'New session in workspace',
  'splitView.newSessionFailed': 'Failed to create session',
  'splitView.newSessionControlledReadonly':
    'This controlled pane list cannot accept new panes.',
  'splitView.newSessionNotAdopted': 'The host did not accept the new pane.',
  'splitView.newSessionUnsupportedHost':
    'New panes are not supported for this session host.',
  'splitView.newSessionOverloadPaused':
    'System overloaded — new sessions paused',
  'splitView.newSessionUntrustedWorkspace':
    'No trusted workspace is available for a new pane.',
  'splitView.copyLink': 'Copy split link',
  'splitView.linkCopied': 'Split link copied',
  'splitView.copyLinkFailed': 'Failed to copy split link',
  'splitView.openInNewTab': 'Open split in new tab',
  'sidebar.splitPaneBadge': (v) =>
    `Split pane ${v?.['index'] ?? 1} — focus pane`,
  'sidebar.focusSplitPane': (v) => `Focus pane ${v?.['index'] ?? 1}`,
};

export const SPLIT_VIEW_MESSAGES_ZH: Record<string, MessageEntry> = {
  'splitView.layoutGroup': '分屏布局',
  'splitView.layoutColumns': '列布局',
  'splitView.layoutGrid': '网格布局',
  'splitView.resizePanes': (v) =>
    `调整 ${v?.['left'] ?? ''} 与 ${v?.['right'] ?? ''} 宽度（双击恢复均分）`,
  'splitView.resizeHint':
    '方向键调整宽度。Home 与 End 将这一对窗格推到最窄与最宽。Enter 恢复均分。',
  'splitView.dragPaneToReorder': (v) => `拖拽以重排 ${v?.['title'] ?? ''}`,
  'splitView.reorderHint': '使用左右方向键重排此窗格。',
  'splitView.movePaneEarlier': '前移窗格',
  'splitView.movePaneLater': '后移窗格',
  'splitView.newSession': '新建会话',
  'splitView.newSessionCreating': '创建中…',
  'splitView.newSessionSelectWorkspace': '选择工作区新建会话',
  'splitView.newSessionFailed': '创建会话失败',
  'splitView.newSessionControlledReadonly': '此受控窗格列表不能接纳新窗格。',
  'splitView.newSessionNotAdopted': '宿主未接纳新窗格。',
  'splitView.newSessionUnsupportedHost': '此会话宿主不支持新建窗格。',
  'splitView.newSessionOverloadPaused': '系统过载 — 新建会话已暂停',
  'splitView.newSessionUntrustedWorkspace':
    '没有可用于新建窗格的受信任工作区。',
  'splitView.copyLink': '复制分屏链接',
  'splitView.linkCopied': '已复制分屏链接',
  'splitView.copyLinkFailed': '复制分屏链接失败',
  'splitView.openInNewTab': '在新标签页打开分屏',
  'sidebar.splitPaneBadge': (v) => `分屏窗格 ${v?.['index'] ?? 1} — 聚焦此窗格`,
  'sidebar.focusSplitPane': (v) => `聚焦窗格 ${v?.['index'] ?? 1}`,
};

export const SPLIT_VIEW_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'splitView.layoutGroup': '分屏佈局',
  'splitView.layoutColumns': '列佈局',
  'splitView.layoutGrid': '網格佈局',
  'splitView.resizePanes': (v) =>
    `調整 ${v?.['left'] ?? ''} 與 ${v?.['right'] ?? ''} 寬度（雙擊恢復均分）`,
  'splitView.resizeHint':
    '方向鍵調整寬度。Home 與 End 將這一對窗格推到最窄與最寬。Enter 恢復均分。',
  'splitView.dragPaneToReorder': (v) => `拖曳以重排 ${v?.['title'] ?? ''}`,
  'splitView.reorderHint': '使用左右方向鍵重排此窗格。',
  'splitView.movePaneEarlier': '前移窗格',
  'splitView.movePaneLater': '後移窗格',
  'splitView.newSession': '新建會話',
  'splitView.newSessionCreating': '建立中…',
  'splitView.newSessionSelectWorkspace': '選擇工作區新建會話',
  'splitView.newSessionFailed': '建立會話失敗',
  'splitView.newSessionControlledReadonly': '此受控窗格清單不能接納新窗格。',
  'splitView.newSessionNotAdopted': '宿主未接納新窗格。',
  'splitView.newSessionUnsupportedHost': '此工作階段宿主不支援新增窗格。',
  'splitView.newSessionOverloadPaused': '系統過載 — 新建會話已暫停',
  'splitView.newSessionUntrustedWorkspace':
    '沒有可用於新增窗格的受信任工作區。',
  'splitView.copyLink': '複製分屏連結',
  'splitView.linkCopied': '已複製分屏連結',
  'splitView.copyLinkFailed': '複製分屏連結失敗',
  'splitView.openInNewTab': '在新分頁開啟分屏',
  'sidebar.splitPaneBadge': (v) => `分屏窗格 ${v?.['index'] ?? 1} — 聚焦此窗格`,
  'sidebar.focusSplitPane': (v) => `聚焦窗格 ${v?.['index'] ?? 1}`,
};

export const SPLIT_VIEW_MESSAGES_RU: Record<string, MessageEntry> = {
  'splitView.layoutGroup': 'Раскладка разделения',
  'splitView.layoutColumns': 'Колонки',
  'splitView.layoutGrid': 'Сетка',
  'splitView.resizePanes': (v) =>
    `Изменить ширину ${v?.['left'] ?? ''} и ${v?.['right'] ?? ''} (двойной клик для сброса)`,
  'splitView.resizeHint':
    'Стрелки меняют ширину. Home и End доводят эту пару до минимума и максимума. Enter возвращает равную ширину.',
  'splitView.dragPaneToReorder': (v) =>
    `Перетащите для перемещения ${v?.['title'] ?? ''}`,
  'splitView.reorderHint':
    'Используйте стрелки влево и вправо для перемещения этой панели.',
  'splitView.movePaneEarlier': 'Переместить панель назад',
  'splitView.movePaneLater': 'Переместить панель вперёд',
  'splitView.newSession': 'Новая сессия',
  'splitView.newSessionCreating': 'Создание…',
  'splitView.newSessionSelectWorkspace': 'Новая сессия в рабочей области',
  'splitView.newSessionFailed': 'Не удалось создать сессию',
  'splitView.newSessionControlledReadonly':
    'Этот управляемый список панелей не может принять новые панели.',
  'splitView.newSessionNotAdopted': 'Хост не принял новую панель.',
  'splitView.newSessionUnsupportedHost':
    'В этом хосте новые панели не поддерживаются.',
  'splitView.newSessionOverloadPaused':
    'Система перегружена — создание новых сессий приостановлено',
  'splitView.newSessionUntrustedWorkspace':
    'Нет доверенной рабочей области для новой панели.',
  'splitView.copyLink': 'Копировать ссылку на разделение',
  'splitView.linkCopied': 'Ссылка на разделение скопирована',
  'splitView.copyLinkFailed': 'Не удалось скопировать ссылку на разделение',
  'splitView.openInNewTab': 'Открыть разделение в новой вкладке',
  'sidebar.splitPaneBadge': (v) =>
    `Панель ${v?.['index'] ?? 1} — перейти к панели`,
  'sidebar.focusSplitPane': (v) => `Перейти к панели ${v?.['index'] ?? 1}`,
};

export const SPLIT_VIEW_MESSAGES_AR: Record<string, MessageEntry> = {
  'splitView.layoutGroup': 'تخطيط العرض المقسم',
  'splitView.layoutColumns': 'أعمدة',
  'splitView.layoutGrid': 'شبكة',
  'splitView.resizePanes': (v) =>
    `تغيير حجم ${v?.['left'] ?? ''} و${v?.['right'] ?? ''} (نقر مزدوج لإعادة التعيين)`,
  'splitView.resizeHint':
    'مفاتيح الأسهم تغيّر الحجم. Home وEnd يوصلان هذا الزوج إلى أضيق وأوسع حد. Enter يعيد التساوي.',
  'splitView.dragPaneToReorder': (v) =>
    `اسحب لإعادة ترتيب ${v?.['title'] ?? ''}`,
  'splitView.reorderHint':
    'استخدم مفتاحي السهم الأيسر والأيمن لإعادة ترتيب هذا الجزء.',
  'splitView.movePaneEarlier': 'نقل الجزء للخلف',
  'splitView.movePaneLater': 'نقل الجزء للأمام',
  'splitView.newSession': 'جلسة جديدة',
  'splitView.newSessionCreating': 'جارٍ الإنشاء…',
  'splitView.newSessionSelectWorkspace': 'جلسة جديدة في مساحة العمل',
  'splitView.newSessionFailed': 'تعذر إنشاء الجلسة',
  'splitView.newSessionControlledReadonly':
    'لا يمكن لقائمة الأجزاء المتحكم فيها قبول أجزاء جديدة.',
  'splitView.newSessionNotAdopted': 'لم يقبل المضيف الجزء الجديد.',
  'splitView.newSessionUnsupportedHost':
    'إنشاء أجزاء جديدة غير مدعوم في مضيف الجلسة هذا.',
  'splitView.newSessionOverloadPaused':
    'النظام محمّل بشكل زائد — تم إيقاف الجلسات الجديدة مؤقتًا',
  'splitView.newSessionUntrustedWorkspace':
    'لا توجد مساحة عمل موثوقة متاحة لجزء جديد.',
  'splitView.copyLink': 'نسخ رابط العرض المقسم',
  'splitView.linkCopied': 'تم نسخ رابط العرض المقسم',
  'splitView.copyLinkFailed': 'تعذر نسخ رابط العرض المقسم',
  'splitView.openInNewTab': 'فتح العرض المقسم في علامة تبويب جديدة',
  'sidebar.splitPaneBadge': (v) =>
    `الجزء ${v?.['index'] ?? 1} — التركيز على الجزء`,
  'sidebar.focusSplitPane': (v) => `التركيز على الجزء ${v?.['index'] ?? 1}`,
};
