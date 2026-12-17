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
  'trajectory.empty': 'No records in this session yet.',
  'trajectory.noTiming':
    'No request or tool durations are recorded for these records.',
  'trajectory.loadingPages': (v) =>
    `Loading records… (${v?.pages ?? 0} ${Number(v?.pages) === 1 ? 'page' : 'pages'} so far)`,
  'trajectory.olderFailed': (v) =>
    `Earlier records could not be read: ${v?.message ?? ''}`,
  'trajectory.olderPartial':
    'Earlier records could only be read in part, so they are left out.',
  'trajectory.loadFailed': (v) =>
    `Could not read the transcript: ${v?.message ?? ''}`,
  'trajectory.partial':
    'Part of this transcript could not be read, so some records are missing.',
  'trajectory.trend.time': 'Duration',
  'trajectory.trend.tokens': 'Tokens',
  'trajectory.trend.context': 'Context',
  'trajectory.trend.tokensSource':
    'Loaded main requests · usage: input + output tokens',
  'trajectory.trend.contextSource':
    'Loaded main requests · input tokens, not occupancy · ↓ compression (~ estimate)',
  'trajectory.trend.missing': 'Not recorded',
  'trajectory.trend.compression': 'Compression',
  'trajectory.trend.insights': 'Insights',
  'trajectory.trend.scope': 'Loaded main session · rule matches only',
  'trajectory.trend.first': 'First token ≥ 5 s',
  'trajectory.trend.growth': 'Input tokens ≥ 2× (+1000 or more)',
  'trajectory.trend.read': 'Same read path',
  'trajectory.trend.failure': 'Same command failed',
  'trajectory.summary.scope': 'Loaded window',
  'trajectory.summary.coverage':
    'Timed intervals only. Overlaps count once per category; do not add categories.',
  'trajectory.summary.usage': (v) =>
    `Main requests reporting tokens: ${v?.count}`,
  'trajectory.summary.partialUsage': (v) =>
    `Reported input: ${v?.input} · output: ${v?.output} · both: ${v?.complete}. Each total sums only its reporting requests; the token ranking uses the ${v?.complete} reporting both.`,
  'trajectory.summary.io': 'Input / output / cached input',
  'trajectory.summary.longest': 'Longest calls',
  'trajectory.summary.mostTokens': 'Most tokens · input + output',
  'trajectory.filter.slow': 'Slow calls',
  'trajectory.filter.noLimit': 'No threshold',
  'trajectory.filter.firstToken': 'First token > 2 s',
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
  'trajectory.link.open': 'Show in trajectory',
  'trajectory.link.chat': 'Show in chat',
  'trajectory.link.missing':
    'No unique match in the loaded history of the current session.',
  'trajectory.detail.raw': 'Raw JSON',
  'trajectory.detail.path': 'Path',
  'trajectory.detail.pattern': 'Search pattern',
  'trajectory.detail.parallel': 'Parallel tools',
  'trajectory.detail.wall': 'Group wall time',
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
  'trajectory.empty': '这个会话还没有记录。',
  'trajectory.noTiming': '这些记录没有请求或工具的耗时数据。',
  'trajectory.loadingPages': (v) => `正在读取记录…（已 ${v?.pages ?? 0} 页）`,
  'trajectory.olderFailed': (v) => `更早的记录没有读到：${v?.message ?? ''}`,
  'trajectory.olderPartial': '更早的记录只读到一部分，所以没有显示。',
  'trajectory.loadFailed': (v) => `读取会话记录失败：${v?.message ?? ''}`,
  'trajectory.partial': '这份会话记录有一部分读不出来，缺少了一些记录。',
  'trajectory.trend.time': '耗时',
  'trajectory.trend.tokens': 'Token 趋势',
  'trajectory.trend.context': '上下文趋势',
  'trajectory.trend.tokensSource': '已加载主请求 · 用量：输入 + 输出 Token',
  'trajectory.trend.contextSource':
    '已加载主请求 · 输入 Token，非实际占用 · ↓ 压缩（~ 估算）',
  'trajectory.trend.missing': '未记录',
  'trajectory.trend.compression': '压缩',
  'trajectory.trend.insights': '执行洞察',
  'trajectory.trend.scope': '已加载主会话 · 仅展示规则匹配项',
  'trajectory.trend.first': '首 Token ≥ 5 秒',
  'trajectory.trend.growth': '输入 Token ≥ 2 倍（增加 ≥ 1000）',
  'trajectory.trend.read': '读取相同路径',
  'trajectory.trend.failure': '相同命令失败',
  'trajectory.summary.scope': '已加载窗口',
  'trajectory.summary.coverage':
    '仅统计起止时间已知的区间。每类内重叠只计一次，类别间不可相加。',
  'trajectory.summary.usage': (v) => `上报 Token 的主会话请求：${v?.count}`,
  'trajectory.summary.partialUsage': (v) =>
    `上报输入：${v?.input} · 输出：${v?.output} · 两者都有：${v?.complete}。每项总计只累加上报该项的请求；Token 排行只取两者都上报的 ${v?.complete} 次。`,
  'trajectory.summary.io': '输入 / 输出 / 其中缓存输入',
  'trajectory.summary.longest': '耗时排行',
  'trajectory.summary.mostTokens': 'Token 排行 · 输入 + 输出',
  'trajectory.filter.slow': '慢调用',
  'trajectory.filter.noLimit': '不限耗时',
  'trajectory.filter.firstToken': '首 Token > 2 秒',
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
  'trajectory.link.open': '在轨迹中定位',
  'trajectory.link.chat': '在聊天中定位',
  'trajectory.link.missing': '在当前会话已加载的历史中无法唯一定位。',
  'trajectory.detail.raw': '原始 JSON',
  'trajectory.detail.path': '路径',
  'trajectory.detail.pattern': '搜索模式',
  'trajectory.detail.parallel': '并行工具',
  'trajectory.detail.wall': '并行组墙钟时长',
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
  'trajectory.empty': 'В этой сессии пока нет записей.',
  'trajectory.noTiming':
    'Для этих записей нет длительностей запросов или инструментов.',
  'trajectory.loadingPages': (v) =>
    `Загрузка записей… (${v?.pages ?? 0} ${ruPlural(v?.pages, 'страница', 'страницы', 'страниц')} пока)`,
  'trajectory.olderFailed': (v) =>
    `Более ранние записи не удалось прочитать: ${v?.message ?? ''}`,
  'trajectory.olderPartial':
    'Более ранние записи удалось прочитать лишь частично, поэтому они не показаны.',
  'trajectory.loadFailed': (v) =>
    `Не удалось прочитать журнал: ${v?.message ?? ''}`,
  'trajectory.partial':
    'Часть журнала не удалось прочитать, поэтому некоторые записи отсутствуют.',
  'trajectory.trend.time': 'Время',
  'trajectory.trend.tokens': 'Токены',
  'trajectory.trend.context': 'Контекст',
  'trajectory.trend.tokensSource':
    'Загруженные основные запросы · входные + выходные токены',
  'trajectory.trend.contextSource':
    'Основные запросы в окне · входные токены, не заполнение · ↓ сжатие (~ оценка)',
  'trajectory.trend.missing': 'Нет данных',
  'trajectory.trend.compression': 'Сжатие',
  'trajectory.trend.insights': 'Факты',
  'trajectory.trend.scope': 'Основная сессия в окне · совпадения по правилам',
  'trajectory.trend.first': 'Первый токен ≥ 5 с',
  'trajectory.trend.growth': 'Входные токены ≥ 2× (прирост ≥ 1000)',
  'trajectory.trend.read': 'Чтение по тому же пути',
  'trajectory.trend.failure': 'Сбой той же команды',
  'trajectory.summary.scope': 'Загружено',
  'trajectory.summary.coverage':
    'Только известные интервалы. Пересечения внутри категории учтены один раз. Не складывайте категории.',
  'trajectory.summary.usage': (v) =>
    `Запросы основной сессии с данными о токенах: ${v?.count}`,
  'trajectory.summary.partialUsage': (v) =>
    `Сообщено ввода: ${v?.input} · вывода: ${v?.output} · обоих: ${v?.complete}. Каждая сумма учитывает только сообщившие запросы; рейтинг токенов берёт ${v?.complete} с обоими.`,
  'trajectory.summary.io': 'Ввод / вывод / из них ввод из кэша',
  'trajectory.summary.longest': 'Самые долгие вызовы',
  'trajectory.summary.mostTokens': 'Больше всего токенов · ввод + вывод',
  'trajectory.filter.slow': 'Медленные вызовы',
  'trajectory.filter.noLimit': 'Без порога',
  'trajectory.filter.firstToken': 'Первый токен > 2 с',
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
  'trajectory.link.open': 'Показать в траектории',
  'trajectory.link.chat': 'Показать в чате',
  'trajectory.link.missing':
    'Нет однозначного совпадения в загруженной истории текущего сеанса.',
  'trajectory.detail.raw': 'Исходный JSON',
  'trajectory.detail.path': 'Путь',
  'trajectory.detail.pattern': 'Шаблон поиска',
  'trajectory.detail.parallel': 'Параллельные инструменты',
  'trajectory.detail.wall': 'Время группы по часам',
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
