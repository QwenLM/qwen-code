/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

type MessageKind =
  | 'compressed_summary'
  | 'post_compact_attachment'
  | 'system_reminder'
  | 'task_notification'
  | 'tool_call'
  | 'tool_response'
  | 'user'
  | 'model'
  | 'unknown';

type MessagePartKind =
  | 'text'
  | 'system_reminder'
  | 'memory_recall'
  | 'task_notification'
  | 'function_call'
  | 'function_response'
  | 'media'
  | 'thought';

type MessageFilter = 'all' | 'compressed' | 'reminder' | 'tool' | 'user_model';
type MessageSort = 'order' | 'tokens_desc';

interface MessagesCopy {
  title: string;
  banner: string;
  unavailable: string;
  truncated: string;
  empty: string;
  filterLabel: string;
  sortLabel: string;
  filters: Record<MessageFilter, string>;
  sorts: Record<MessageSort, string>;
  loadMore: string;
  loadMoreFailed: string;
  billedSkills: string;
  media: string;
  entries: string;
  totalTokens: string;
  compressedPrefix: string;
  showAllParts: string;
  stale: string;
  retry: string;
  kinds: Record<MessageKind, string>;
  parts: Record<MessagePartKind, string>;
}

export const contextMessagesMessages: Record<WebShellLanguage, MessagesCopy> = {
  en: {
    title: 'Messages in context',
    banner:
      "Read-only view of the session's current in-memory context window (reflects compaction, slimming, and injected reminders; not raw provider HTTP payloads).",
    unavailable: 'Message unavailable. Refresh the message list and try again.',
    truncated: 'Truncated (bytes shown / total)',
    empty: 'No messages match this filter.',
    filterLabel: 'Filter messages',
    sortLabel: 'Sort messages',
    filters: {
      all: 'All',
      compressed: 'Compressed',
      reminder: 'Reminders',
      tool: 'Tools',
      user_model: 'User & model',
    },
    sorts: { order: 'Window order', tokens_desc: 'Largest first' },
    loadMore: 'Load more',
    loadMoreFailed: 'Failed to load more messages.',
    billedSkills: 'billed under Skills',
    media: 'Media',
    entries: 'Entries',
    totalTokens: 'Estimated tokens',
    compressedPrefix: 'Compressed prefix',
    showAllParts: 'All parts',
    stale: 'Context changed — refresh to reload.',
    retry: 'Retry',
    kinds: {
      compressed_summary: 'Compressed summary',
      post_compact_attachment: 'Post-compact attachment',
      system_reminder: 'System reminder',
      task_notification: 'Task notification',
      tool_call: 'Tool call',
      tool_response: 'Tool response',
      user: 'User',
      model: 'Model',
      unknown: 'Unknown',
    },
    parts: {
      text: 'Text',
      system_reminder: 'System reminder',
      memory_recall: 'Memory recall',
      task_notification: 'Task notification',
      function_call: 'Function call',
      function_response: 'Function response',
      media: 'Media',
      thought: 'Thought',
    },
  },
  'zh-CN': {
    title: '上下文消息',
    banner:
      '当前会话内存中有效上下文窗口的只读视图（已反映压缩、裁剪与注入提醒，不等同于服务商原始 HTTP 报文）。',
    unavailable: '该消息不可用，请刷新消息列表后重试。',
    truncated: '已截断（显示字节数 / 总字节数）',
    empty: '没有匹配当前筛选条件的消息。',
    filterLabel: '筛选消息',
    sortLabel: '排序消息',
    filters: {
      all: '全部',
      compressed: '压缩摘要',
      reminder: '系统提醒',
      tool: '工具',
      user_model: '用户与模型',
    },
    sorts: { order: '窗口顺序', tokens_desc: '占用从高到低' },
    loadMore: '加载更多',
    loadMoreFailed: '加载更多消息失败。',
    billedSkills: '计入 Skills',
    media: '媒体',
    entries: '条目',
    totalTokens: '估算 token',
    compressedPrefix: '压缩前缀',
    showAllParts: '全部片段',
    stale: '上下文已更新，请刷新重新加载。',
    retry: '重试',
    kinds: {
      compressed_summary: '压缩摘要',
      post_compact_attachment: '压缩后附件',
      system_reminder: '系统提醒',
      task_notification: '任务通知',
      tool_call: '工具调用',
      tool_response: '工具返回',
      user: '用户',
      model: '模型',
      unknown: '未知',
    },
    parts: {
      text: '文本',
      system_reminder: '系统提醒',
      memory_recall: '记忆召回',
      task_notification: '任务通知',
      function_call: '工具调用',
      function_response: '工具返回',
      media: '媒体',
      thought: '思考',
    },
  },
  'zh-TW': {
    title: '上下文訊息',
    banner:
      '目前工作階段記憶體中有效上下文視窗的唯讀檢視（已反映壓縮、裁減與注入提醒，不等同於服務商原始 HTTP 報文）。',
    unavailable: '此訊息無法使用，請重新整理訊息列表後再試。',
    truncated: '已截斷（顯示位元組數 / 總位元組數）',
    empty: '沒有符合目前篩選條件的訊息。',
    filterLabel: '篩選訊息',
    sortLabel: '排序訊息',
    filters: {
      all: '全部',
      compressed: '壓縮摘要',
      reminder: '系統提醒',
      tool: '工具',
      user_model: '使用者與模型',
    },
    sorts: { order: '視窗順序', tokens_desc: '佔用由高至低' },
    loadMore: '載入更多',
    loadMoreFailed: '載入更多訊息失敗。',
    billedSkills: '計入 Skills',
    media: '媒體',
    entries: '項目',
    totalTokens: '估算 token',
    compressedPrefix: '壓縮前綴',
    showAllParts: '全部片段',
    stale: '上下文已更新，請重新整理載入。',
    retry: '重試',
    kinds: {
      compressed_summary: '壓縮摘要',
      post_compact_attachment: '壓縮後附件',
      system_reminder: '系統提醒',
      task_notification: '任務通知',
      tool_call: '工具呼叫',
      tool_response: '工具回應',
      user: '使用者',
      model: '模型',
      unknown: '未知',
    },
    parts: {
      text: '文字',
      system_reminder: '系統提醒',
      memory_recall: '記憶召回',
      task_notification: '任務通知',
      function_call: '工具呼叫',
      function_response: '工具回應',
      media: '媒體',
      thought: '思考',
    },
  },
  ru: {
    title: 'Сообщения в контексте',
    banner:
      'Доступный только для чтения просмотр текущего окна контекста сеанса в памяти (учитывает сжатие, обработку и внедрённые напоминания; это не сырые HTTP-данные провайдера).',
    unavailable:
      'Сообщение недоступно. Обновите список сообщений и повторите попытку.',
    truncated: 'Обрезано (байт показано / всего)',
    empty: 'Нет сообщений, соответствующих фильтру.',
    filterLabel: 'Фильтр сообщений',
    sortLabel: 'Сортировка сообщений',
    filters: {
      all: 'Все',
      compressed: 'Сжатые',
      reminder: 'Напоминания',
      tool: 'Инструменты',
      user_model: 'Пользователь и модель',
    },
    sorts: { order: 'Порядок окна', tokens_desc: 'Сначала крупные' },
    loadMore: 'Загрузить ещё',
    loadMoreFailed: 'Не удалось загрузить ещё сообщения.',
    billedSkills: 'учтено в Skills',
    media: 'Медиа',
    entries: 'Записи',
    totalTokens: 'Оценка токенов',
    compressedPrefix: 'Сжатый префикс',
    showAllParts: 'Все части',
    stale: 'Контекст изменился — обновите для загрузки.',
    retry: 'Повторить',
    kinds: {
      compressed_summary: 'Сжатая сводка',
      post_compact_attachment: 'Вложение после сжатия',
      system_reminder: 'Системное напоминание',
      task_notification: 'Уведомление задачи',
      tool_call: 'Вызов инструмента',
      tool_response: 'Ответ инструмента',
      user: 'Пользователь',
      model: 'Модель',
      unknown: 'Неизвестно',
    },
    parts: {
      text: 'Текст',
      system_reminder: 'Системное напоминание',
      memory_recall: 'Вызов памяти',
      task_notification: 'Уведомление задачи',
      function_call: 'Вызов инструмента',
      function_response: 'Ответ инструмента',
      media: 'Медиа',
      thought: 'Размышление',
    },
  },
  ar: {
    title: 'رسائل السياق',
    banner:
      'عرض للقراءة فقط لنافذة السياق الحالية في ذاكرة الجلسة (يعكس الضغط والتقليم والتذكيرات المحقونة؛ وليس حمولة HTTP الخام من المزود).',
    unavailable: 'الرسالة غير متاحة. حدّث قائمة الرسائل وحاول مرة أخرى.',
    truncated: 'تم الاقتطاع (البايتات المعروضة / الإجمالي)',
    empty: 'لا توجد رسائل تطابق هذا المرشّح.',
    filterLabel: 'تصفية الرسائل',
    sortLabel: 'ترتيب الرسائل',
    filters: {
      all: 'الكل',
      compressed: 'مضغوط',
      reminder: 'تذكيرات',
      tool: 'أدوات',
      user_model: 'المستخدم والنموذج',
    },
    sorts: { order: 'ترتيب النافذة', tokens_desc: 'الأكبر أولاً' },
    loadMore: 'تحميل المزيد',
    loadMoreFailed: 'تعذّر تحميل المزيد من الرسائل.',
    billedSkills: 'محسوبة ضمن Skills',
    media: 'وسائط',
    entries: 'الإدخالات',
    totalTokens: 'الرموز المقدّرة',
    compressedPrefix: 'البادئة المضغوطة',
    showAllParts: 'كل الأجزاء',
    stale: 'تغيّر السياق — حدّث لإعادة التحميل.',
    retry: 'إعادة المحاولة',
    kinds: {
      compressed_summary: 'ملخص مضغوط',
      post_compact_attachment: 'مرفق بعد الضغط',
      system_reminder: 'تذكير نظام',
      task_notification: 'إشعار مهمة',
      tool_call: 'استدعاء أداة',
      tool_response: 'استجابة أداة',
      user: 'مستخدم',
      model: 'نموذج',
      unknown: 'غير معروف',
    },
    parts: {
      text: 'نص',
      system_reminder: 'تذكير نظام',
      memory_recall: 'استدعاء ذاكرة',
      task_notification: 'إشعار مهمة',
      function_call: 'استدعاء أداة',
      function_response: 'استجابة أداة',
      media: 'وسائط',
      thought: 'تفكير',
    },
  },
  ja: {
    title: 'コンテキスト内メッセージ',
    banner:
      'セッションの現在のメモリ内コンテキストウィンドウの読み取り専用ビューです（圧縮・スリム化・注入されたリマインダーを反映しており、プロバイダーの生の HTTP ペイロードではありません）。',
    unavailable:
      'メッセージを利用できません。メッセージ一覧を更新して再試行してください。',
    truncated: '省略されました（表示バイト数 / 合計）',
    empty: 'このフィルターに一致するメッセージはありません。',
    filterLabel: 'メッセージをフィルター',
    sortLabel: 'メッセージを並べ替え',
    filters: {
      all: 'すべて',
      compressed: '圧縮サマリー',
      reminder: 'リマインダー',
      tool: 'ツール',
      user_model: 'ユーザーとモデル',
    },
    sorts: { order: 'ウィンドウ順', tokens_desc: 'トークンが多い順' },
    loadMore: 'さらに読み込む',
    loadMoreFailed: 'さらにメッセージを読み込めませんでした。',
    billedSkills: 'Skills に計上',
    media: 'メディア',
    entries: 'エントリ',
    totalTokens: '推定トークン',
    compressedPrefix: '圧縮プレフィックス',
    showAllParts: 'すべてのパート',
    stale: 'コンテキストが変更されました — 更新して再読み込みしてください。',
    retry: '再試行',
    kinds: {
      compressed_summary: '圧縮サマリー',
      post_compact_attachment: '圧縮後の添付',
      system_reminder: 'システムリマインダー',
      task_notification: 'タスク通知',
      tool_call: 'ツール呼び出し',
      tool_response: 'ツール応答',
      user: 'ユーザー',
      model: 'モデル',
      unknown: '不明',
    },
    parts: {
      text: 'テキスト',
      system_reminder: 'システムリマインダー',
      memory_recall: 'メモリ呼び出し',
      task_notification: 'タスク通知',
      function_call: 'ツール呼び出し',
      function_response: 'ツール応答',
      media: 'メディア',
      thought: '思考',
    },
  },
};
