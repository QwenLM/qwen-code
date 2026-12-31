type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const CARE_MODE_MESSAGES_EN: Record<string, MessageEntry> = {
  'careMode.title': 'Care mode',
  'careMode.description':
    'One-click senior-friendly preset: larger text, higher contrast, bigger buttons, prominent voice input, and always-visible message actions.',
  'careMode.statusOn': 'On',
  'careMode.statusOff': 'Off',
  'careMode.toggleAria': 'Toggle Care mode',
  'careMode.quickLabelOn': 'Care mode: On',
  'careMode.quickLabelOff': 'Care mode',
  'careMode.quickActionTurnOff': 'Turn off Care mode',
  'careMode.quickActionTurnOn': 'Turn on Care mode',
  'careMode.feature.largeText': 'Large text & spacing',
  'careMode.feature.highContrast': 'High contrast',
  'careMode.feature.largeTargets': 'Large buttons',
  'careMode.feature.visibleActions': 'Always-visible actions',
};
export const CARE_MODE_MESSAGES_JA: Record<string, MessageEntry> = {
  'careMode.title': 'ケアモード',
  'careMode.description':
    'ワンクリックの高齢者向けプリセット: 文字を大きく、コントラストを高く、ボタンを大きく、音声入力を目立たせ、メッセージ操作を常に表示します。',
  'careMode.statusOn': 'オン',
  'careMode.statusOff': 'オフ',
  'careMode.toggleAria': 'Care モードを切り替え',
  'careMode.quickLabelOn': 'ケアモード: オン',
  'careMode.quickLabelOff': 'ケアモード',
  'careMode.quickActionTurnOff': 'Care モードをオフにする',
  'careMode.quickActionTurnOn': 'Care モードをオンにする',
  'careMode.feature.largeText': '大きな文字と間隔',
  'careMode.feature.highContrast': 'ハイコントラスト',
  'careMode.feature.largeTargets': '大きなボタン',
  'careMode.feature.visibleActions': '常に表示する操作',
};

export const CARE_MODE_MESSAGES_ZH: Record<string, MessageEntry> = {
  'careMode.title': '关怀模式',
  'careMode.description':
    '一键开启适老阅读与操作体验：更大字号与宽松行高、高对比清晰轮廓、大尺寸防误触按钮、醒目语音入口，且消息操作按钮常显不隐藏。',
  'careMode.statusOn': '已开启',
  'careMode.statusOff': '已关闭',
  'careMode.toggleAria': '切换关怀模式',
  'careMode.quickLabelOn': '关怀模式 · 已开启',
  'careMode.quickLabelOff': '关怀模式',
  'careMode.quickActionTurnOff': '关闭关怀模式',
  'careMode.quickActionTurnOn': '开启关怀模式',
  'careMode.feature.largeText': '大字号与宽松行高',
  'careMode.feature.highContrast': '高对比清晰轮廓',
  'careMode.feature.largeTargets': '大按钮防误触',
  'careMode.feature.visibleActions': '操作按钮常显',
};

export const CARE_MODE_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'careMode.title': '關懷模式',
  'careMode.description':
    '一鍵開啟適老閱讀與操作體驗：更大字級與寬鬆行高、高對比清晰輪廓、大尺寸防誤觸按鈕、醒目語音入口，且訊息操作按鈕常顯不隱藏。',
  'careMode.statusOn': '已開啟',
  'careMode.statusOff': '已關閉',
  'careMode.toggleAria': '切換關懷模式',
  'careMode.quickLabelOn': '關懷模式 · 已開啟',
  'careMode.quickLabelOff': '關懷模式',
  'careMode.quickActionTurnOff': '關閉關懷模式',
  'careMode.quickActionTurnOn': '開啟關懷模式',
  'careMode.feature.largeText': '大字級與寬鬆行高',
  'careMode.feature.highContrast': '高對比清晰輪廓',
  'careMode.feature.largeTargets': '大按鈕防誤觸',
  'careMode.feature.visibleActions': '操作按鈕常顯',
};

export const CARE_MODE_MESSAGES_RU: Record<string, MessageEntry> = {
  'careMode.title': 'Режим заботы',
  'careMode.description':
    'Удобный режим в один клик: крупный шрифт, высокий контраст, большие кнопки, заметный голосовой ввод и всегда видимые действия сообщений.',
  'careMode.statusOn': 'Вкл.',
  'careMode.statusOff': 'Выкл.',
  'careMode.toggleAria': 'Переключить режим заботы',
  'careMode.quickLabelOn': 'Режим заботы: вкл.',
  'careMode.quickLabelOff': 'Режим заботы',
  'careMode.quickActionTurnOff': 'Выключить режим заботы',
  'careMode.quickActionTurnOn': 'Включить режим заботы',
  'careMode.feature.largeText': 'Крупный шрифт',
  'careMode.feature.highContrast': 'Высокий контраст',
  'careMode.feature.largeTargets': 'Большие кнопки',
  'careMode.feature.visibleActions': 'Видимые действия',
};

export const CARE_MODE_MESSAGES_AR: Record<string, MessageEntry> = {
  'careMode.title': 'وضع الرعاية',
  'careMode.description':
    'إعداد مريح للقراءة بضغطة واحدة: خط أكبر وتباعد أوسع، تباين عالٍ وحدود واضحة، أزرار كبيرة سهلة اللمس، إدخال صوتي بارز، وإظهار أزرار الرسائل دائمًا.',
  'careMode.statusOn': 'مفعّل',
  'careMode.statusOff': 'متوقف',
  'careMode.toggleAria': 'تبديل وضع الرعاية',
  'careMode.quickLabelOn': 'وضع الرعاية: مفعّل',
  'careMode.quickLabelOff': 'وضع الرعاية',
  'careMode.quickActionTurnOff': 'إيقاف وضع الرعاية',
  'careMode.quickActionTurnOn': 'تفعيل وضع الرعاية',
  'careMode.feature.largeText': 'خط كبير وتباعد مريح',
  'careMode.feature.highContrast': 'تباين عالٍ',
  'careMode.feature.largeTargets': 'أزرار كبيرة',
  'careMode.feature.visibleActions': 'إظهار الأزرار دائمًا',
};
