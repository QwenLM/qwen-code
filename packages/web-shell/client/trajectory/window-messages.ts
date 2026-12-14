/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { plural, ruPlural } from '../utils/plural.js';

type WindowMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const TRAJECTORY_WINDOW_MESSAGES_EN: Record<string, WindowMessage> = {
  'trajectory.summary.elapsed': 'elapsed',
  'trajectory.summary.active': 'active',
  'trajectory.summary.model': 'model',
  'trajectory.summary.requests': (v) => plural(v?.count, 'request'),
  'trajectory.summary.tools': (v) => plural(v?.count, 'tool'),
  'trajectory.turnSummaryCompact': (v) =>
    `${v?.requests ?? 0} req · ${plural(v?.tools, 'tool')} · ${v?.duration ?? ''}`,
  'trajectory.turnSummaryNoRequestsCompact': (v) =>
    `— · ${plural(v?.tools, 'tool')} · ${v?.duration ?? ''}`,
  'trajectory.summary.tokens': 'tokens',
  'trajectory.summary.failed': (v) => `${v?.count ?? 0} failed`,
  'trajectory.summary.failedFilter': 'Show only failed records',
  'trajectory.pill.live': 'Live',
  'trajectory.pill.connecting': 'Connecting…',
  'trajectory.pill.reconnecting': 'Reconnecting…',
  'trajectory.pill.paused': 'Paused',
  'trajectory.pill.returning': 'Updating…',
  'trajectory.pill.history': 'Earlier window',
  'trajectory.pill.pause': 'Pause following',
  'trajectory.pill.resume': 'Return to latest',
  'trajectory.jumpLatest': 'Jump to latest',
  'trajectory.jumpLatest.updated': 'New executions arrived',
  'trajectory.warnings': 'Warnings',
  'trajectory.about': 'About this view',
  'trajectory.about.scope': (v) =>
    `Totals cover the loaded records: ${plural(v?.pages, 'page')}, ${plural(v?.turns, 'turn')}. Selection and zoom don't change them.`,
  'trajectory.about.tokens':
    'Tokens: main-session input → output. Cached input is part of input.',
  'trajectory.about.numbering':
    'Request numbers count from the start of the loaded records.',
  'trajectory.boundary.earlier': 'Earlier records aren’t loaded',
  'trajectory.boundary.loadEarlier': 'Load earlier',
  'trajectory.boundary.start': 'Start of session',
  'trajectory.boundary.newer': 'Newer records',
  'trajectory.window.outside':
    'Earlier records outside this window are not loaded.',
  'trajectory.window.return': 'Back to latest',
  'trajectory.window.released':
    'Newer navigation bookmarks were released. Return to latest to read newer records.',
  'trajectory.window.changed': 'Window changed. Select a record to inspect it.',
  'trajectory.window.failed':
    'Navigation failed; the displayed window is retained.',
  'trajectory.window.expired':
    'This history snapshot is unavailable. Return to latest.',
  'trajectory.window.protocol':
    'History could not continue: the page cursor did not advance. Return to latest.',
  'trajectory.window.budget':
    'The history cursor exceeds the navigation budget. Return to latest.',
  'trajectory.detail.back': 'Back to records',
  'trajectory.detail.previous': 'Previous record',
  'trajectory.detail.next': 'Next record',
  'trajectory.detail.notRecorded': 'Not recorded',
  'trajectory.detail.generating': (v) => `${v?.duration ?? ''} generating`,
  'trajectory.detail.tokens': 'Tokens',
  'trajectory.detail.steps': 'Steps',
  'trajectory.detail.tools': 'Tools',
  'trajectory.detail.modelTime': 'Model time',
  'trajectory.detail.resize': 'Resize details',
  'trajectory.detail.tokenCounts': (v) =>
    `${v?.input ?? 0} in · ${v?.cached ?? 0} cached · ${v?.output ?? 0} out`,
  'trajectory.detail.input': 'Input',
  'trajectory.detail.output': 'Output',
  'trajectory.detail.text': 'Text',
  'trajectory.detail.other': 'Other arguments and metadata',
  'trajectory.detail.identifiers': 'Identifiers',
  'trajectory.detail.lifecycle': 'Lifecycle',
  'trajectory.detail.copySection': (v) => `Copy ${v?.section ?? ''}`,
};

export const TRAJECTORY_WINDOW_MESSAGES_ZH: Record<string, WindowMessage> = {
  'trajectory.summary.elapsed': '总历时',
  'trajectory.summary.active': '活跃',
  'trajectory.summary.model': '模型',
  'trajectory.summary.requests': (v) => `${v?.count ?? 0} 次请求`,
  'trajectory.summary.tools': (v) => `${v?.count ?? 0} 次工具`,
  'trajectory.turnSummaryCompact': (v) =>
    `${v?.requests ?? 0} 请求 · ${v?.tools ?? 0} 工具 · ${v?.duration ?? ''}`,
  'trajectory.turnSummaryNoRequestsCompact': (v) =>
    `— · ${v?.tools ?? 0} 工具 · ${v?.duration ?? ''}`,
  'trajectory.summary.tokens': 'token',
  'trajectory.summary.failed': (v) => `${v?.count ?? 0} 项失败`,
  'trajectory.summary.failedFilter': '只看失败记录',
  'trajectory.pill.live': '实时',
  'trajectory.pill.connecting': '正在连接…',
  'trajectory.pill.reconnecting': '正在重连…',
  'trajectory.pill.paused': '已暂停',
  'trajectory.pill.returning': '正在更新…',
  'trajectory.pill.history': '更早的记录',
  'trajectory.pill.pause': '暂停跟随',
  'trajectory.pill.resume': '回到最新',
  'trajectory.jumpLatest': '跳到最新',
  'trajectory.jumpLatest.updated': '有新的执行',
  'trajectory.warnings': '警告',
  'trajectory.about': '关于此视图',
  'trajectory.about.scope': (v) =>
    `总计只统计已加载的记录：${v?.pages ?? 0} 页、${v?.turns ?? 0} 轮。时间框选和缩放不影响总计。`,
  'trajectory.about.tokens': 'token：主会话的输入 → 输出，缓存输入计入输入。',
  'trajectory.about.numbering': '请求序号从已加载记录的开头计数。',
  'trajectory.boundary.earlier': '更早的记录未加载',
  'trajectory.boundary.loadEarlier': '加载更早记录',
  'trajectory.boundary.start': '会话开始',
  'trajectory.boundary.newer': '较新的记录',
  'trajectory.window.outside': '当前窗口之前的更早记录没有加载。',
  'trajectory.window.return': '回到最新',
  'trajectory.window.released':
    '较新历史导航记录已释放，可回到最新读取较新记录。',
  'trajectory.window.changed': '已切换窗口，请重新选择记录查看详情。',
  'trajectory.window.failed': '导航失败，当前窗口仍可阅读。',
  'trajectory.window.expired': '历史快照已不可用，请回到最新。',
  'trajectory.window.protocol':
    '历史读取无法继续：分页游标没有推进。请回到最新。',
  'trajectory.window.budget': '历史游标超过导航预算，请回到最新。',
  'trajectory.detail.back': '返回记录列表',
  'trajectory.detail.previous': '上一条记录',
  'trajectory.detail.next': '下一条记录',
  'trajectory.detail.notRecorded': '未记录',
  'trajectory.detail.generating': (v) => `生成 ${v?.duration ?? ''}`,
  'trajectory.detail.tokens': 'token',
  'trajectory.detail.steps': '步骤',
  'trajectory.detail.tools': '工具',
  'trajectory.detail.modelTime': '模型耗时',
  'trajectory.detail.resize': '调整详情宽度',
  'trajectory.detail.tokenCounts': (v) =>
    `输入 ${v?.input ?? 0} · 缓存 ${v?.cached ?? 0} · 输出 ${v?.output ?? 0}`,
  'trajectory.detail.input': '输入',
  'trajectory.detail.output': '输出',
  'trajectory.detail.text': '正文',
  'trajectory.detail.other': '其他参数与元数据',
  'trajectory.detail.identifiers': '标识符',
  'trajectory.detail.lifecycle': '生命周期',
  'trajectory.detail.copySection': (v) => `复制${v?.section ?? ''}`,
};

export const TRAJECTORY_WINDOW_MESSAGES_RU: Record<string, WindowMessage> = {
  'trajectory.summary.elapsed': 'прошло',
  'trajectory.summary.active': 'активно',
  'trajectory.summary.model': 'модель',
  'trajectory.summary.requests': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'запрос', 'запроса', 'запросов')}`,
  'trajectory.summary.tools': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'инструмент', 'инструмента', 'инструментов')}`,
  'trajectory.turnSummaryCompact': (v) =>
    `${v?.requests ?? 0} зап. · ${v?.tools ?? 0} инстр. · ${v?.duration ?? ''}`,
  'trajectory.turnSummaryNoRequestsCompact': (v) =>
    `— · ${v?.tools ?? 0} инстр. · ${v?.duration ?? ''}`,
  'trajectory.summary.tokens': 'токены',
  'trajectory.summary.failed': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'ошибка', 'ошибки', 'ошибок')}`,
  'trajectory.summary.failedFilter': 'Показать только неудачные записи',
  'trajectory.pill.live': 'Live',
  'trajectory.pill.connecting': 'Подключение…',
  'trajectory.pill.reconnecting': 'Переподключение…',
  'trajectory.pill.paused': 'Пауза',
  'trajectory.pill.returning': 'Обновление…',
  'trajectory.pill.history': 'Более раннее окно',
  'trajectory.pill.pause': 'Остановить следование',
  'trajectory.pill.resume': 'Вернуться к последнему',
  'trajectory.jumpLatest': 'Перейти к последнему',
  'trajectory.jumpLatest.updated': 'Появились новые выполнения',
  'trajectory.warnings': 'Предупреждения',
  'trajectory.about': 'Об этом виде',
  'trajectory.about.scope': (v) =>
    `Итоги охватывают загруженные записи: ${v?.pages ?? 0} ${ruPlural(v?.pages, 'страница', 'страницы', 'страниц')}, ${v?.turns ?? 0} ${ruPlural(v?.turns, 'ход', 'хода', 'ходов')}. Выделение и масштаб их не меняют.`,
  'trajectory.about.tokens':
    'Токены: ввод основной сессии → вывод. Кэшированный ввод входит во ввод.',
  'trajectory.about.numbering':
    'Номера запросов считаются с начала загруженных записей.',
  'trajectory.boundary.earlier': 'Более ранние записи не загружены',
  'trajectory.boundary.loadEarlier': 'Загрузить более ранние',
  'trajectory.boundary.start': 'Начало сессии',
  'trajectory.boundary.newer': 'Более новые записи',
  'trajectory.window.outside':
    'Более ранние записи вне этого окна не загружены.',
  'trajectory.window.return': 'Назад к последнему',
  'trajectory.window.released':
    'Более новые закладки навигации освобождены. Вернитесь к последнему, чтобы читать более новые записи.',
  'trajectory.window.changed':
    'Окно изменилось. Выберите запись, чтобы просмотреть её.',
  'trajectory.window.failed':
    'Навигация не удалась; отображаемое окно сохранено.',
  'trajectory.window.expired':
    'Этот снимок истории недоступен. Вернитесь к последнему.',
  'trajectory.window.protocol':
    'История не смогла продолжиться: курсор страницы не продвинулся. Вернитесь к последнему.',
  'trajectory.window.budget':
    'Курсор истории превышает бюджет навигации. Вернитесь к последнему.',
  'trajectory.detail.back': 'Назад к записям',
  'trajectory.detail.previous': 'Предыдущая запись',
  'trajectory.detail.next': 'Следующая запись',
  'trajectory.detail.notRecorded': 'Не записано',
  'trajectory.detail.generating': (v) => `${v?.duration ?? ''} генерации`,
  'trajectory.detail.tokens': 'Токены',
  'trajectory.detail.steps': 'Шаги',
  'trajectory.detail.tools': 'Инструменты',
  'trajectory.detail.modelTime': 'Время модели',
  'trajectory.detail.resize': 'Изменить размер подробностей',
  'trajectory.detail.tokenCounts': (v) =>
    `${v?.input ?? 0} ввод · ${v?.cached ?? 0} кэш · ${v?.output ?? 0} вывод`,
  'trajectory.detail.input': 'Ввод',
  'trajectory.detail.output': 'Вывод',
  'trajectory.detail.text': 'Текст',
  'trajectory.detail.other': 'Прочие аргументы и метаданные',
  'trajectory.detail.identifiers': 'Идентификаторы',
  'trajectory.detail.lifecycle': 'Жизненный цикл',
  'trajectory.detail.copySection': (v) => `Копировать ${v?.section ?? ''}`,
};

export const TRAJECTORY_WINDOW_MESSAGES_AR: Record<string, WindowMessage> = {
  'trajectory.summary.elapsed': 'المنقضي',
  'trajectory.summary.active': 'النشط',
  'trajectory.summary.model': 'النموذج',
  'trajectory.summary.requests': (v) => `${v?.count ?? 0} طلبات`,
  'trajectory.summary.tools': (v) => `${v?.count ?? 0} أدوات`,
  'trajectory.turnSummaryCompact': (v) =>
    `${v?.requests ?? 0} طلبات · ${v?.tools ?? 0} أدوات · ${v?.duration ?? ''}`,
  'trajectory.turnSummaryNoRequestsCompact': (v) =>
    `— · ${v?.tools ?? 0} أدوات · ${v?.duration ?? ''}`,
  'trajectory.summary.tokens': 'الرموز',
  'trajectory.summary.failed': (v) => `${v?.count ?? 0} فشل`,
  'trajectory.summary.failedFilter': 'إظهار السجلات الفاشلة فقط',
  'trajectory.pill.live': 'مباشر',
  'trajectory.pill.connecting': 'جارٍ الاتصال…',
  'trajectory.pill.reconnecting': 'جارٍ إعادة الاتصال…',
  'trajectory.pill.paused': 'متوقف مؤقتاً',
  'trajectory.pill.returning': 'جارٍ التحديث…',
  'trajectory.pill.history': 'نافذة أقدم',
  'trajectory.pill.pause': 'إيقاف المتابعة مؤقتاً',
  'trajectory.pill.resume': 'العودة إلى الأحدث',
  'trajectory.jumpLatest': 'الانتقال إلى الأحدث',
  'trajectory.jumpLatest.updated': 'وصلت تنفيذات جديدة',
  'trajectory.warnings': 'تحذيرات',
  'trajectory.about': 'حول هذا العرض',
  'trajectory.about.scope': (v) =>
    `تغطي الإجماليات السجلات المحمّلة: ${v?.pages ?? 0} صفحات، ${v?.turns ?? 0} جولات. لا يغيّرها التحديد أو التكبير.`,
  'trajectory.about.tokens':
    'الرموز: إدخال الجلسة الرئيسية ← إخراجها. الإدخال المخزن مؤقتاً جزء من الإدخال.',
  'trajectory.about.numbering': 'يبدأ ترقيم الطلبات من بداية السجلات المحمّلة.',
  'trajectory.boundary.earlier': 'السجلات الأقدم غير محمّلة',
  'trajectory.boundary.loadEarlier': 'تحميل الأقدم',
  'trajectory.boundary.start': 'بداية الجلسة',
  'trajectory.boundary.newer': 'سجلات أحدث',
  'trajectory.window.outside': 'السجلات الأقدم خارج هذه النافذة غير محمّلة.',
  'trajectory.window.return': 'العودة إلى الأحدث',
  'trajectory.window.released':
    'تم تحرير إشارات التنقل الأحدث. عد إلى الأحدث لقراءة السجلات الجديدة.',
  'trajectory.window.changed': 'تغيّرت النافذة. اختر سجلاً لمعاينته.',
  'trajectory.window.failed': 'فشل التنقل؛ تم الإبقاء على النافذة المعروضة.',
  'trajectory.window.expired': 'لقطة السجل هذه غير متوفرة. عد إلى الأحدث.',
  'trajectory.window.protocol':
    'تعذر متابعة السجل: لم يتقدم مؤشر الصفحة. عد إلى الأحدث.',
  'trajectory.window.budget': 'تجاوز مؤشر السجل ميزانية التنقل. عد إلى الأحدث.',
  'trajectory.detail.back': 'العودة إلى السجلات',
  'trajectory.detail.previous': 'السجل السابق',
  'trajectory.detail.next': 'السجل التالي',
  'trajectory.detail.notRecorded': 'غير مسجل',
  'trajectory.detail.generating': (v) => `${v?.duration ?? ''} قيد التوليد`,
  'trajectory.detail.tokens': 'الرموز',
  'trajectory.detail.steps': 'الخطوات',
  'trajectory.detail.tools': 'الأدوات',
  'trajectory.detail.modelTime': 'وقت النموذج',
  'trajectory.detail.resize': 'تغيير حجم التفاصيل',
  'trajectory.detail.tokenCounts': (v) =>
    `${v?.input ?? 0} إدخال · ${v?.cached ?? 0} مؤقت · ${v?.output ?? 0} إخراج`,
  'trajectory.detail.input': 'الإدخال',
  'trajectory.detail.output': 'الإخراج',
  'trajectory.detail.text': 'النص',
  'trajectory.detail.other': 'وسائط وبيانات وصفية أخرى',
  'trajectory.detail.identifiers': 'المعرّفات',
  'trajectory.detail.lifecycle': 'دورة الحياة',
  'trajectory.detail.copySection': (v) => `نسخ ${v?.section ?? ''}`,
};
