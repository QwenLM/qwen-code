/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ruPlural } from '../../utils/plural.js';

type TokenUsageMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const TOKEN_USAGE_MESSAGES_EN: Record<string, TokenUsageMessage> = {
  'tokenUsage.executionOnly':
    'Tool execution time excludes approval and queue waits.',
  'tokenUsage.otherModels': 'Other models',
  'tokenUsage.otherTools': 'Other tools',
  'tokenUsage.partial':
    'Some usage data is unavailable. Totals may be incomplete.',
  'tokenUsage.selfOnly':
    'Some statistics cover only this session, not its child sessions.',
  'tokenUsage.omittedChildren': 'Some child sessions were omitted.',
  'tokenUsage.recentOnly': 'The trend shows recent samples only.',
  'tokenUsage.incompleteTiming':
    'Tool timing is incomplete. Averages use measured calls only.',
  'tokenUsage.total': 'Total tokens',
  'tokenUsage.avgLatency': 'Avg latency',
  'tokenUsage.firstToken': 'First token',
  'tokenUsage.generation': 'Generation',
  'tokenUsage.outputSpeed': 'Output speed',
  'tokenUsage.tokensPerSecond': (v) => `${v?.rate ?? ''} tok/s`,
  'tokenUsage.cachedDetail': (v) =>
    `Cache: ${v?.count ?? 0} (${v?.percent ?? '0.0'}%)`,
  'tokenUsage.input': 'Input',
  'tokenUsage.inputWithCacheRate': (v) =>
    `${v?.count ?? 0} (cache rate: ${v?.percent ?? '0.0'}%)`,
  'tokenUsage.loadError': 'Failed to load usage.',
  'tokenUsage.models': 'By model',
  'tokenUsage.noData': 'No API calls in this session yet.',
  'tokenUsage.open': 'Session usage and time',
  'tokenUsage.output': 'Total output',
  'tokenUsage.refresh': 'Refresh',
  'tokenUsage.retry': 'Retry',
  'tokenUsage.agents': 'By agent',
  'tokenUsage.mainAgent': 'Main Agent',
  'tokenUsage.thoughts': 'Reasoning',
  'tokenUsage.title': 'Usage & Time',
  'tokenUsage.updatedAt': (v) => `Updated ${v?.time ?? ''}`,
  'tokenUsage.successDetail': (v) =>
    String(v?.failed ?? '0') === '0'
      ? `All ${v?.requests ?? 0} requests succeeded`
      : `${v?.failed} of ${v?.requests ?? 0} requests failed`,
  'tokenUsage.totalTime': 'Total time',
  'tokenUsage.attributedTime': 'Attributed time',
  'tokenUsage.tokens': 'Tokens',
  'tokenUsage.inputTotal': (v) => `Input: ${v?.count ?? 0}`,
  'tokenUsage.time': 'Time',
  'tokenUsage.performance': 'Models',
  'tokenUsage.timeTotal': (v) => `${v?.duration ?? ''} total`,
  'tokenUsage.attributedTimeTotal': (v) => `${v?.duration ?? ''} attributed`,
  'tokenUsage.tokenComposition': (v) =>
    `Input ${v?.input ?? 0} (cache rate: ${v?.percent ?? '0.0'}%) · Output ${v?.output ?? 0}`,
  'tokenUsage.uncachedDetail': (v) => `Uncached input: ${v?.count ?? 0}`,
  'tokenUsage.outputDetail': (v) =>
    `Output: ${v?.count ?? 0} (reasoning ${v?.thoughts ?? 0})`,
  'tokenUsage.rowCacheRate': (v) => `cache ${v?.percent ?? '0.0'}%`,
  'tokenUsage.timeComposition': (v) =>
    `API ${v?.api ?? '0.0'}% · Tools ${v?.tools ?? '0.0'}%`,
  'tokenUsage.apiTime': (v) =>
    `API ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.toolTime': (v) =>
    `Tools ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.apiRequests': (v) =>
    `API · ${v?.count ?? 0} ${String(v?.count) === '1' ? 'request' : 'requests'}`,
  'tokenUsage.calls': (v) =>
    `${v?.count ?? 0} ${String(v?.count) === '1' ? 'call' : 'calls'}`,
  'tokenUsage.unsuccessfulCount': (v) => `${v?.count ?? 0} unsuccessful`,
  'tokenUsage.toolDetail': (v) =>
    `${v?.name ?? ''} · avg ${v?.duration ?? ''} · ${v?.success ?? 0}/${v?.count ?? 0} succeeded`,
  'tokenUsage.fullToolDetail': (v) =>
    `${v?.name ?? ''} · ${v?.duration ?? ''} average per full call · ${v?.success ?? 0}/${v?.count ?? 0} succeeded`,
  'tokenUsage.showMore': (v) =>
    `Show ${v?.count ?? 0} more · ${v?.duration ?? ''}`,
  'tokenUsage.showFewer': 'Show fewer',
  'tokenUsage.approvalTimeNote':
    'Tool durations include time spent waiting for approval.',
  'tokenUsage.excludedTime': 'Excluded tool time',
  'tokenUsage.overlapTime': (v) => `Overlap: ${v?.duration ?? ''}`,
  'tokenUsage.unallocatedTime': (v) => `Unallocated: ${v?.duration ?? ''}`,
  'tokenUsage.overlapTimeNote':
    'Overlapping time also appears in nested tool or API calls.',
  'tokenUsage.unallocatedTimeNote':
    'Unallocated time may include work already counted elsewhere or work missing from the total.',
  'tokenUsage.cached': 'Cache',
  'tokenUsage.speedDetails': 'Speed trend',
  'tokenUsage.cacheHit': 'Cache hit',
  'tokenUsage.modelCount': (v) =>
    `${v?.count ?? 0} ${String(v?.count) === '1' ? 'model' : 'models'}`,
  'tokenUsage.tools': 'Tools',
  'tokenUsage.toolAverage': (v) => `avg ${v?.duration ?? ''}`,
  'tokenUsage.timedRequests': (v) => `${v?.count ?? 0} timed requests`,
  'tokenUsage.trendTitle': 'Speed over time',
  'tokenUsage.trendSeconds': 'seconds',
  'tokenUsage.trendFailed': 'Failed',
  'tokenUsage.trendNote':
    'Each dot is one request; the line is the median of five neighbors. × marks a failed request.',
  'tokenUsage.trendSummary': (v) =>
    `${v?.metric ?? ''} per request over time. Median: ${v?.models ?? ''}`,
  'tokenUsage.trendFailure': (v) => `Failed · ${v?.kind ?? ''}`,
  'tokenUsage.trendSpeed': (v) =>
    `${v?.rate ?? ''} tok/s · first token ${v?.ttft ?? ''}`,
  'tokenUsage.trendTtftOnly': (v) => `First token ${v?.ttft ?? ''}`,
  'tokenUsage.trendOutput': (v) =>
    `${v?.count ?? 0} output tokens in ${v?.duration ?? ''}`,
  'tokenUsage.speedSpread': (v) =>
    `p50 ${v?.p50 ?? ''} · p10–p90 ${v?.p10 ?? ''}–${v?.p90 ?? ''} tok/s`,
  'tokenUsage.failuresByKind': (v) => `Failed: ${v?.kinds ?? ''}`,
  'tokenUsage.unavailable': 'Usage is unavailable for this session.',
  'tokenUsage.bar.turns': (v) =>
    `${v?.count ?? 0} ${Number(v?.count) === 1 ? 'turn' : 'turns'}`,
  'tokenUsage.bar.tokens': (v) => `${v?.count ?? 0} tok`,
  'tokenUsage.bar.cacheHit': (v) => `${v?.percent ?? 0}% cache hit`,
  'tokenUsage.bar.detailTokens': (v) =>
    `Total ${v?.total ?? 0} · Input ${v?.input ?? 0} (cache ${v?.cached ?? 0}) · Output ${v?.output ?? 0}`,
};

export const TOKEN_USAGE_MESSAGES_ZH: Record<string, TokenUsageMessage> = {
  'tokenUsage.executionOnly': '工具执行耗时不含审批和排队等待。',
  'tokenUsage.otherModels': '其他模型',
  'tokenUsage.otherTools': '其他工具',
  'tokenUsage.partial': '部分用量数据不可用，合计可能不完整。',
  'tokenUsage.selfOnly': '部分统计仅涵盖当前会话，不含子会话。',
  'tokenUsage.omittedChildren': '部分子会话未计入。',
  'tokenUsage.recentOnly': '趋势图仅展示最近的样本。',
  'tokenUsage.incompleteTiming':
    '工具耗时记录不完整，平均值仅按有记录的调用计算。',
  'tokenUsage.total': '总 Token',
  'tokenUsage.avgLatency': '平均延迟',
  'tokenUsage.firstToken': '首 token',
  'tokenUsage.generation': '生成',
  'tokenUsage.outputSpeed': '输出速度',
  'tokenUsage.tokensPerSecond': (v) => `${v?.rate ?? ''} tok/s`,
  'tokenUsage.cachedDetail': (v) =>
    `缓存：${v?.count ?? 0}（${v?.percent ?? '0.0'}%）`,
  'tokenUsage.input': '输入',
  'tokenUsage.inputWithCacheRate': (v) =>
    `${v?.count ?? 0}（缓存率：${v?.percent ?? '0.0'}%）`,
  'tokenUsage.loadError': '用量加载失败。',
  'tokenUsage.models': '按模型',
  'tokenUsage.noData': '本会话还没有 API 调用。',
  'tokenUsage.open': '会话用量与耗时',
  'tokenUsage.output': '总输出',
  'tokenUsage.refresh': '刷新',
  'tokenUsage.retry': '重试',
  'tokenUsage.agents': '按agent',
  'tokenUsage.mainAgent': '主Agent',
  'tokenUsage.thoughts': '思考',
  'tokenUsage.title': '用量与耗时',
  'tokenUsage.updatedAt': (v) => `更新于 ${v?.time ?? ''}`,
  'tokenUsage.successDetail': (v) =>
    String(v?.failed ?? '0') === '0'
      ? `${v?.requests ?? 0} 次请求全部成功`
      : `${v?.requests ?? 0} 次请求中 ${v?.failed} 次失败`,
  'tokenUsage.totalTime': '累计耗时',
  'tokenUsage.attributedTime': '已归类耗时',
  'tokenUsage.tokens': 'Token',
  'tokenUsage.inputTotal': (v) => `输入：${v?.count ?? 0}`,
  'tokenUsage.time': '耗时',
  'tokenUsage.performance': '模型',
  'tokenUsage.timeTotal': (v) => `累计 ${v?.duration ?? ''}`,
  'tokenUsage.attributedTimeTotal': (v) => `已归类 ${v?.duration ?? ''}`,
  'tokenUsage.tokenComposition': (v) =>
    `输入 ${v?.input ?? 0}（缓存率 ${v?.percent ?? '0.0'}%） · 输出 ${v?.output ?? 0}`,
  'tokenUsage.uncachedDetail': (v) => `未命中输入：${v?.count ?? 0}`,
  'tokenUsage.outputDetail': (v) =>
    `输出：${v?.count ?? 0}（思考 ${v?.thoughts ?? 0}）`,
  'tokenUsage.rowCacheRate': (v) => `缓存 ${v?.percent ?? '0.0'}%`,
  'tokenUsage.timeComposition': (v) =>
    `API ${v?.api ?? '0.0'}% · 工具 ${v?.tools ?? '0.0'}%`,
  'tokenUsage.apiTime': (v) =>
    `API ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.toolTime': (v) =>
    `工具 ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.apiRequests': (v) => `API · ${v?.count ?? 0} 次`,
  'tokenUsage.calls': (v) => `${v?.count ?? 0} 次`,
  'tokenUsage.unsuccessfulCount': (v) => `${v?.count ?? 0} 次未成功`,
  'tokenUsage.toolDetail': (v) =>
    `${v?.name ?? ''} · 平均 ${v?.duration ?? ''} · 成功 ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.fullToolDetail': (v) =>
    `${v?.name ?? ''} · 全程平均 ${v?.duration ?? ''} · 成功 ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.showMore': (v) =>
    `显示其余 ${v?.count ?? 0} 项 · ${v?.duration ?? ''}`,
  'tokenUsage.showFewer': '收起',
  'tokenUsage.approvalTimeNote': '工具耗时包含等待审批的时间。',
  'tokenUsage.excludedTime': '未计入的工具耗时',
  'tokenUsage.overlapTime': (v) => `重叠：${v?.duration ?? ''}`,
  'tokenUsage.unallocatedTime': (v) => `未归类：${v?.duration ?? ''}`,
  'tokenUsage.overlapTimeNote': '重叠耗时也记录在嵌套工具调用或 API 请求中。',
  'tokenUsage.unallocatedTimeNote':
    '未归类耗时可能包含已计入其他项目的工作，也可能包含累计耗时中没有记录的工作。',
  'tokenUsage.cached': '缓存',
  'tokenUsage.speedDetails': '速度趋势',
  'tokenUsage.cacheHit': '缓存命中',
  'tokenUsage.modelCount': (v) => `${v?.count ?? 0} 个`,
  'tokenUsage.tools': '工具',
  'tokenUsage.toolAverage': (v) => `平均 ${v?.duration ?? ''}`,
  'tokenUsage.timedRequests': (v) => `${v?.count ?? 0} 次计时请求`,
  'tokenUsage.trendTitle': '速度趋势',
  'tokenUsage.trendSeconds': '秒',
  'tokenUsage.trendFailed': '失败',
  'tokenUsage.trendNote':
    '每个点是一次请求，线是相邻 5 次的中位数。× 表示失败的请求。',
  'tokenUsage.trendSummary': (v) =>
    `每次请求的${v?.metric ?? ''}随时间变化。中位数：${v?.models ?? ''}`,
  'tokenUsage.trendFailure': (v) => `失败 · ${v?.kind ?? ''}`,
  'tokenUsage.trendSpeed': (v) =>
    `${v?.rate ?? ''} tok/s · 首 token ${v?.ttft ?? ''}`,
  'tokenUsage.trendTtftOnly': (v) => `首 token ${v?.ttft ?? ''}`,
  'tokenUsage.trendOutput': (v) =>
    `输出 ${v?.count ?? 0} token，耗时 ${v?.duration ?? ''}`,
  'tokenUsage.speedSpread': (v) =>
    `p50 ${v?.p50 ?? ''} · p10–p90 ${v?.p10 ?? ''}–${v?.p90 ?? ''} tok/s`,
  'tokenUsage.failuresByKind': (v) => `失败：${v?.kinds ?? ''}`,
  'tokenUsage.unavailable': '当前会话无法读取用量。',
  'tokenUsage.bar.turns': (v) => `${v?.count ?? 0} 轮`,
  'tokenUsage.bar.tokens': (v) => `${v?.count ?? 0} tok`,
  'tokenUsage.bar.cacheHit': (v) => `缓存命中 ${v?.percent ?? 0}%`,
  'tokenUsage.bar.detailTokens': (v) =>
    `总计 ${v?.total ?? 0} · 输入 ${v?.input ?? 0}（缓存 ${v?.cached ?? 0}） · 输出 ${v?.output ?? 0}`,
};

export const TOKEN_USAGE_MESSAGES_RU: Record<string, TokenUsageMessage> = {
  'tokenUsage.executionOnly':
    'Время выполнения инструментов не включает ожидание одобрения и очереди.',
  'tokenUsage.otherModels': 'Другие модели',
  'tokenUsage.otherTools': 'Другие инструменты',
  'tokenUsage.partial': 'Часть данных недоступна. Итоги могут быть неполными.',
  'tokenUsage.selfOnly': 'Часть статистики не включает дочерние сеансы.',
  'tokenUsage.omittedChildren': 'Некоторые дочерние сеансы не учтены.',
  'tokenUsage.recentOnly': 'График показывает только последние измерения.',
  'tokenUsage.incompleteTiming':
    'Данные о времени неполные. Среднее рассчитано только по измеренным вызовам.',
  'tokenUsage.total': 'Всего токенов',
  'tokenUsage.avgLatency': 'Средняя задержка',
  'tokenUsage.firstToken': 'Первый токен',
  'tokenUsage.generation': 'Генерация',
  'tokenUsage.outputSpeed': 'Скорость вывода',
  'tokenUsage.tokensPerSecond': (v) => `${v?.rate ?? ''} ток/с`,
  'tokenUsage.cachedDetail': (v) =>
    `Кэш: ${v?.count ?? 0} (${v?.percent ?? '0.0'}%)`,
  'tokenUsage.input': 'Ввод',
  'tokenUsage.inputWithCacheRate': (v) =>
    `${v?.count ?? 0} (доля кэша: ${v?.percent ?? '0.0'}%)`,
  'tokenUsage.loadError': 'Не удалось загрузить расход.',
  'tokenUsage.models': 'По моделям',
  'tokenUsage.noData': 'В этой сессии ещё не было вызовов API.',
  'tokenUsage.open': 'Расход и время сессии',
  'tokenUsage.output': 'Всего вывода',
  'tokenUsage.refresh': 'Обновить',
  'tokenUsage.retry': 'Повторить',
  'tokenUsage.agents': 'По агентам',
  'tokenUsage.mainAgent': 'Основной Agent',
  'tokenUsage.thoughts': 'Рассуждение',
  'tokenUsage.title': 'Расход и время',
  'tokenUsage.updatedAt': (v) => `Обновлено ${v?.time ?? ''}`,
  'tokenUsage.successDetail': (v) =>
    String(v?.failed ?? '0') === '0'
      ? `Все ${v?.requests ?? 0} ${ruPlural(v?.requests, 'запрос успешен', 'запроса успешны', 'запросов успешны')}`
      : `${v?.failed} из ${v?.requests ?? 0} ${ruPlural(v?.requests, 'запроса', 'запросов', 'запросов')} не удались`,
  'tokenUsage.totalTime': 'Общее время',
  'tokenUsage.attributedTime': 'Учтённое время',
  'tokenUsage.tokens': 'Токены',
  'tokenUsage.inputTotal': (v) => `Ввод: ${v?.count ?? 0}`,
  'tokenUsage.time': 'Время',
  'tokenUsage.performance': 'Модели',
  'tokenUsage.timeTotal': (v) => `всего ${v?.duration ?? ''}`,
  'tokenUsage.attributedTimeTotal': (v) => `учтено ${v?.duration ?? ''}`,
  'tokenUsage.tokenComposition': (v) =>
    `Ввод ${v?.input ?? 0} (доля кэша: ${v?.percent ?? '0.0'}%) · Вывод ${v?.output ?? 0}`,
  'tokenUsage.uncachedDetail': (v) => `Ввод без кэша: ${v?.count ?? 0}`,
  'tokenUsage.outputDetail': (v) =>
    `Вывод: ${v?.count ?? 0} (рассуждение ${v?.thoughts ?? 0})`,
  'tokenUsage.rowCacheRate': (v) => `кэш ${v?.percent ?? '0.0'}%`,
  'tokenUsage.timeComposition': (v) =>
    `API ${v?.api ?? '0.0'}% · Инструменты ${v?.tools ?? '0.0'}%`,
  'tokenUsage.apiTime': (v) =>
    `API ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.toolTime': (v) =>
    `Инструменты ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.apiRequests': (v) =>
    `API · ${v?.count ?? 0} ${ruPlural(v?.count, 'запрос', 'запроса', 'запросов')}`,
  'tokenUsage.calls': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'вызов', 'вызова', 'вызовов')}`,
  'tokenUsage.unsuccessfulCount': (v) => `безуспешно: ${v?.count ?? 0}`,
  'tokenUsage.toolDetail': (v) =>
    `${v?.name ?? ''} · в среднем ${v?.duration ?? ''} · успешно ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.fullToolDetail': (v) =>
    `${v?.name ?? ''} · в среднем ${v?.duration ?? ''} за полный вызов · успешно ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.showMore': (v) =>
    `Показать ещё ${v?.count ?? 0} · ${v?.duration ?? ''}`,
  'tokenUsage.showFewer': 'Свернуть',
  'tokenUsage.approvalTimeNote':
    'Время инструментов включает ожидание подтверждения.',
  'tokenUsage.excludedTime': 'Время инструментов вне итога',
  'tokenUsage.overlapTime': (v) => `Пересечение: ${v?.duration ?? ''}`,
  'tokenUsage.unallocatedTime': (v) => `Не распределено: ${v?.duration ?? ''}`,
  'tokenUsage.overlapTimeNote':
    'Пересекающееся время также учтено во вложенных вызовах инструментов или API.',
  'tokenUsage.unallocatedTimeNote':
    'Нераспределённое время может включать операции, уже учтённые в других строках, или операции, отсутствующие в итоге.',
  'tokenUsage.cached': 'Кэш',
  'tokenUsage.speedDetails': 'Динамика скорости',
  'tokenUsage.cacheHit': 'Попадания в кэш',
  'tokenUsage.modelCount': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'модель', 'модели', 'моделей')}`,
  'tokenUsage.tools': 'Инструменты',
  'tokenUsage.toolAverage': (v) => `в среднем ${v?.duration ?? ''}`,
  'tokenUsage.timedRequests': (v) => `запросов с замером: ${v?.count ?? 0}`,
  'tokenUsage.trendTitle': 'Скорость во времени',
  'tokenUsage.trendSeconds': 'секунды',
  'tokenUsage.trendFailed': 'Ошибка',
  'tokenUsage.trendNote':
    'Каждая точка — один запрос; линия — медиана пяти соседей. × отмечает неудачный запрос.',
  'tokenUsage.trendSummary': (v) =>
    `${v?.metric ?? ''} на запрос во времени. Медиана: ${v?.models ?? ''}`,
  'tokenUsage.trendFailure': (v) => `Ошибка · ${v?.kind ?? ''}`,
  'tokenUsage.trendSpeed': (v) =>
    `${v?.rate ?? ''} ток/с · первый токен ${v?.ttft ?? ''}`,
  'tokenUsage.trendTtftOnly': (v) => `Первый токен ${v?.ttft ?? ''}`,
  'tokenUsage.trendOutput': (v) =>
    `${v?.count ?? 0} выходных токенов за ${v?.duration ?? ''}`,
  'tokenUsage.speedSpread': (v) =>
    `p50 ${v?.p50 ?? ''} · p10–p90 ${v?.p10 ?? ''}–${v?.p90 ?? ''} ток/с`,
  'tokenUsage.failuresByKind': (v) => `Ошибки: ${v?.kinds ?? ''}`,
  'tokenUsage.unavailable': 'Расход для этой сессии недоступен.',
  'tokenUsage.bar.turns': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'ход', 'хода', 'ходов')}`,
  'tokenUsage.bar.tokens': (v) => `${v?.count ?? 0} ток`,
  'tokenUsage.bar.cacheHit': (v) => `${v?.percent ?? 0}% попаданий в кэш`,
  'tokenUsage.bar.detailTokens': (v) =>
    `Всего ${v?.total ?? 0} · Ввод ${v?.input ?? 0} (кэш ${v?.cached ?? 0}) · Вывод ${v?.output ?? 0}`,
};

export const TOKEN_USAGE_MESSAGES_AR: Record<string, TokenUsageMessage> = {
  'tokenUsage.executionOnly':
    'لا يشمل وقت تنفيذ الأدوات انتظار الموافقة أو الانتظار في الطابور.',
  'tokenUsage.otherModels': 'نماذج أخرى',
  'tokenUsage.otherTools': 'أدوات أخرى',
  'tokenUsage.partial':
    'بعض بيانات الاستخدام غير متاحة. قد تكون الإجماليات غير مكتملة.',
  'tokenUsage.selfOnly':
    'بعض الإحصاءات تخص هذه الجلسة فقط دون الجلسات الفرعية.',
  'tokenUsage.omittedChildren': 'لم تُحتسب بعض الجلسات الفرعية.',
  'tokenUsage.recentOnly': 'يعرض المخطط العينات الأخيرة فقط.',
  'tokenUsage.incompleteTiming':
    'توقيت الأدوات غير مكتمل. يعتمد المتوسط على الاستدعاءات المقاسة فقط.',
  'tokenUsage.total': 'إجمالي الرموز',
  'tokenUsage.avgLatency': 'متوسط الكمون',
  'tokenUsage.firstToken': 'أول رمز',
  'tokenUsage.generation': 'التوليد',
  'tokenUsage.outputSpeed': 'سرعة الإخراج',
  'tokenUsage.tokensPerSecond': (v) => `${v?.rate ?? ''} رمز/ث`,
  'tokenUsage.cachedDetail': (v) =>
    `الذاكرة المؤقتة: ${v?.count ?? 0} (${v?.percent ?? '0.0'}%)`,
  'tokenUsage.input': 'الإدخال',
  'tokenUsage.inputWithCacheRate': (v) =>
    `${v?.count ?? 0} (نسبة التخزين المؤقت: ${v?.percent ?? '0.0'}%)`,
  'tokenUsage.loadError': 'تعذّر تحميل بيانات الاستخدام.',
  'tokenUsage.models': 'حسب النموذج',
  'tokenUsage.noData': 'لا توجد استدعاءات API في هذه الجلسة بعد.',
  'tokenUsage.open': 'استخدام الجلسة ووقتها',
  'tokenUsage.output': 'إجمالي الإخراج',
  'tokenUsage.refresh': 'تحديث',
  'tokenUsage.retry': 'إعادة المحاولة',
  'tokenUsage.agents': 'حسب الوكيل',
  'tokenUsage.mainAgent': 'الوكيل الرئيسي',
  'tokenUsage.thoughts': 'الاستدلال',
  'tokenUsage.title': 'الاستخدام والوقت',
  'tokenUsage.updatedAt': (v) => `تم التحديث ${v?.time ?? ''}`,
  'tokenUsage.successDetail': (v) =>
    String(v?.failed ?? '0') === '0'
      ? `نجحت جميع الطلبات البالغة ${v?.requests ?? 0}`
      : `فشل ${v?.failed} من أصل ${v?.requests ?? 0} طلبات`,
  'tokenUsage.totalTime': 'إجمالي الوقت',
  'tokenUsage.attributedTime': 'الوقت المحتسب',
  'tokenUsage.tokens': 'الرموز',
  'tokenUsage.inputTotal': (v) => `الإدخال: ${v?.count ?? 0}`,
  'tokenUsage.time': 'الوقت',
  'tokenUsage.performance': 'النماذج',
  'tokenUsage.timeTotal': (v) => `الإجمالي ${v?.duration ?? ''}`,
  'tokenUsage.attributedTimeTotal': (v) => `الوقت المحتسب ${v?.duration ?? ''}`,
  'tokenUsage.tokenComposition': (v) =>
    `الإدخال ${v?.input ?? 0} (نسبة التخزين المؤقت: ${v?.percent ?? '0.0'}%) · الإخراج ${v?.output ?? 0}`,
  'tokenUsage.uncachedDetail': (v) =>
    `الإدخال غير المخزّن مؤقتاً: ${v?.count ?? 0}`,
  'tokenUsage.outputDetail': (v) =>
    `الإخراج: ${v?.count ?? 0} (الاستدلال ${v?.thoughts ?? 0})`,
  'tokenUsage.rowCacheRate': (v) => `تخزين مؤقت ${v?.percent ?? '0.0'}%`,
  'tokenUsage.timeComposition': (v) =>
    `API ${v?.api ?? '0.0'}% · الأدوات ${v?.tools ?? '0.0'}%`,
  'tokenUsage.apiTime': (v) =>
    `API ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.toolTime': (v) =>
    `الأدوات ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.apiRequests': (v) => `API · عدد الطلبات ${v?.count ?? 0}`,
  'tokenUsage.calls': (v) => `عدد الاستدعاءات ${v?.count ?? 0}`,
  'tokenUsage.unsuccessfulCount': (v) =>
    `الاستدعاءات غير الناجحة ${v?.count ?? 0}`,
  'tokenUsage.toolDetail': (v) =>
    `${v?.name ?? ''} · المتوسط ${v?.duration ?? ''} · نجح ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.fullToolDetail': (v) =>
    `${v?.name ?? ''} · متوسط مدة الاستدعاء الكامل ${v?.duration ?? ''} · نجح ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.showMore': (v) =>
    `عرض ${v?.count ?? 0} إضافية · ${v?.duration ?? ''}`,
  'tokenUsage.showFewer': 'عرض أقل',
  'tokenUsage.approvalTimeNote':
    'تشمل مدة استدعاء الأدوات وقت انتظار الموافقة.',
  'tokenUsage.excludedTime': 'الوقت المستبعد من حساب الأدوات',
  'tokenUsage.overlapTime': (v) => `الوقت المتداخل: ${v?.duration ?? ''}`,
  'tokenUsage.unallocatedTime': (v) =>
    `الوقت غير المنسوب: ${v?.duration ?? ''}`,
  'tokenUsage.overlapTimeNote':
    'يظهر الوقت المتداخل أيضاً ضمن استدعاءات الأدوات المتداخلة أو طلبات API.',
  'tokenUsage.unallocatedTimeNote':
    'قد يتضمن الوقت غير المنسوب عملاً احتُسب في موضع آخر أو لم يُحتسب في الإجمالي.',
  'tokenUsage.cached': 'الذاكرة المؤقتة',
  'tokenUsage.speedDetails': 'اتجاه السرعة',
  'tokenUsage.cacheHit': 'نسبة التخزين المؤقت',
  'tokenUsage.modelCount': (v) => `عدد النماذج ${v?.count ?? 0}`,
  'tokenUsage.tools': 'الأدوات',
  'tokenUsage.toolAverage': (v) => `المتوسط ${v?.duration ?? ''}`,
  'tokenUsage.timedRequests': (v) => `طلبات مسجّلة المدة: ${v?.count ?? 0}`,
  'tokenUsage.trendTitle': 'السرعة عبر الزمن',
  'tokenUsage.trendSeconds': 'ثوانٍ',
  'tokenUsage.trendFailed': 'فشل',
  'tokenUsage.trendNote':
    'كل نقطة تمثل طلباً واحداً؛ والخط يمثل الوسيط لخمس نقاط متجاورة. × يشير إلى طلب فاشل.',
  'tokenUsage.trendSummary': (v) =>
    `${v?.metric ?? ''} لكل طلب عبر الزمن. الوسيط: ${v?.models ?? ''}`,
  'tokenUsage.trendFailure': (v) => `فشل · ${v?.kind ?? ''}`,
  'tokenUsage.trendSpeed': (v) =>
    `${v?.rate ?? ''} رمز/ث · أول رمز ${v?.ttft ?? ''}`,
  'tokenUsage.trendTtftOnly': (v) => `أول رمز ${v?.ttft ?? ''}`,
  'tokenUsage.trendOutput': (v) =>
    `${v?.count ?? 0} رمز إخراج خلال ${v?.duration ?? ''}`,
  'tokenUsage.speedSpread': (v) =>
    `p50 ${v?.p50 ?? ''} · p10–p90 ${v?.p10 ?? ''}–${v?.p90 ?? ''} رمز/ث`,
  'tokenUsage.failuresByKind': (v) => `فشل: ${v?.kinds ?? ''}`,
  'tokenUsage.unavailable': 'بيانات الاستخدام غير متوفرة لهذه الجلسة.',
  'tokenUsage.bar.turns': (v) => `${v?.count ?? 0} جولات`,
  'tokenUsage.bar.tokens': (v) => `${v?.count ?? 0} رمز`,
  'tokenUsage.bar.cacheHit': (v) => `إصابة التخزين المؤقت ${v?.percent ?? 0}%`,
  'tokenUsage.bar.detailTokens': (v) =>
    `الإجمالي ${v?.total ?? 0} · الإدخال ${v?.input ?? 0} (الذاكرة المؤقتة ${v?.cached ?? 0}) · الإخراج ${v?.output ?? 0}`,
};
