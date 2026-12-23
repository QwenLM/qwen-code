/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { WebShellLanguage } from '../../i18n';

export const usageAnalysisMessages = {
  en: {
    title: 'AI analysis',
    disclosure:
      'Generate sends your question and all-project totals for this period to the configured model. Estimates are not a bill.',
    question: 'Ask about this period',
    cache: 'Cache savings',
    cachePrompt:
      'How much could I save by increasing cache reads? Let me change the target rate and token prices.',
    forecast: 'Forecast',
    forecastPrompt:
      'Project token use for the next 30 days. Let me adjust growth and the number of days.',
    cost: 'Cost estimate',
    costPrompt:
      'Estimate the cost of this usage with editable prices per million input, cached and output tokens.',
    submit: 'Generate',
    busy: 'Analyzing…',
    failed:
      'No analysis available. Check the configured model and Generated UI access.',
    stale: 'Refresh usage to analyze the latest totals.',
    clockSkew:
      'Usage timestamp is ahead of this device clock. Sync system time or update the daemon, then refresh.',
  },
  'zh-CN': {
    title: 'AI 分析',
    disclosure:
      '生成时会将问题和本时段所有项目的汇总数字发送给已配置的模型。估算不代表实际账单。',
    question: '输入关于本时段用量的问题',
    cache: '缓存收益',
    cachePrompt: '提高缓存读取率能节省多少费用？让我调整目标缓存率和单价。',
    forecast: '用量预测',
    forecastPrompt: '预测未来 30 天的 Token 用量，让我调整增长率和天数。',
    cost: '成本估算',
    costPrompt:
      '估算本时段的费用，让我调整每百万输入、缓存和输出 Token 的单价。',
    submit: '生成分析',
    busy: '正在分析…',
    failed: '无法生成分析，请检查模型配置和交互视图权限。',
    stale: '请先刷新用量，再分析最新数据。',
    clockSkew: '用量时间戳超前于本机时钟，请校准设备或服务端时间后刷新。',
  },
  'zh-TW': {
    title: 'AI 分析',
    disclosure:
      '產生分析時會將問題和本時段所有專案的彙總數字傳送給已設定的模型。估算不代表實際帳單。',
    question: '輸入關於本時段用量的問題',
    cache: '快取效益',
    cachePrompt: '提高快取讀取率能節省多少費用？讓我調整目標讀取率和單價。',
    forecast: '用量預測',
    forecastPrompt: '預測未來 30 天的 Token 用量，讓我調整成長率和天數。',
    cost: '成本估算',
    costPrompt:
      '估算本時段的費用，讓我調整每百萬輸入、快取和輸出 Token 的單價。',
    submit: '產生分析',
    busy: '正在分析…',
    failed: '無法產生分析，請檢查模型設定及互動檢視權限。',
    stale: '請先重新整理用量，再分析最新資料。',
    clockSkew: '用量時間戳記超前本機時鐘，請校準裝置或伺服器時間後重新整理。',
  },
  ja: {
    title: 'AI 分析',
    disclosure:
      '生成時に質問とこの期間の全プロジェクトの集計値を設定済みのモデルに送ります。見積もりは実際の請求額ではありません。',
    question: 'この期間の使用量について質問',
    cache: 'キャッシュ効果',
    cachePrompt:
      'キャッシュ読み取り率を上げるといくら節約できますか？目標の率と単価を調整できるようにしてください。',
    forecast: '使用量予測',
    forecastPrompt:
      '今後30日間のトークン使用量を予測し、増加率と日数を調整できるようにしてください。',
    cost: '費用見積もり',
    costPrompt:
      '入力・キャッシュ・出力の各100万トークンあたりの単価を調整して、この期間の費用を見積もりたいです。',
    submit: '分析を生成',
    busy: '分析中…',
    failed:
      '分析できません。モデル設定とインタラクティブビューの権限を確認してください。',
    stale: '最新の集計を分析するには、使用量を更新してください。',
    clockSkew:
      '使用量の時刻がこの端末の時計より進んでいます。時刻を合わせてから更新してください。',
  },
  ru: {
    title: 'ИИ-анализ',
    disclosure:
      'При запуске вопрос и итоговые показатели всех проектов за период передаются настроенной модели. Оценка не является счётом.',
    question: 'Вопрос о расходе за период',
    cache: 'Экономия на кэше',
    cachePrompt:
      'Какова экономия при повышении доли чтения из кэша? Дайте менять долю и цены токенов.',
    forecast: 'Прогноз',
    forecastPrompt:
      'Оцените расход токенов за следующие 30 дней с настройкой темпа роста и числа дней.',
    cost: 'Стоимость',
    costPrompt:
      'Оцените затраты за период с настройкой цен за миллион токенов ввода, кэша и вывода.',
    submit: 'Запустить анализ',
    busy: 'Анализ…',
    failed:
      'Анализ недоступен. Проверьте модель и доступ к интерактивным представлениям.',
    stale: 'Обновите статистику перед анализом.',
    clockSkew:
      'Метка времени статистики опережает часы устройства. Синхронизируйте время и обновите.',
  },
  ar: {
    title: 'تحليل ذكي',
    disclosure:
      'عند البدء، يُرسل السؤال وإجماليات كل المشاريع لهذه الفترة إلى النموذج المضبوط. التقدير ليس فاتورة.',
    question: 'اسأل عن استخدام هذه الفترة',
    cache: 'توفير التخزين المؤقت',
    cachePrompt:
      'كم أوفر برفع نسبة القراءة من الذاكرة المؤقتة؟ أريد تعديل النسبة والأسعار.',
    forecast: 'توقع الاستخدام',
    forecastPrompt:
      'توقّع استهلاك الرموز في الأيام الثلاثين المقبلة مع تعديل معدل النمو وعدد الأيام.',
    cost: 'تقدير التكلفة',
    costPrompt:
      'قدّر تكلفة الفترة مع إمكانية تعديل أسعار كل مليون رمز للإدخال والذاكرة المؤقتة والإخراج.',
    submit: 'بدء التحليل',
    busy: 'جارٍ التحليل…',
    failed: 'تعذر التحليل. تحقّق من إعدادات النموذج وأذونات العرض التفاعلي.',
    stale: 'حدّث الاستخدام لتحليل أحدث الإجماليات.',
    clockSkew:
      'طابع وقت الاستخدام يسبق ساعة هذا الجهاز. زامن الوقت ثم حدّث البيانات.',
  },
} satisfies Record<WebShellLanguage, Record<string, string>>;
