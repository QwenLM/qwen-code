/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { WebShellLanguage } from '../../i18n';

const en = {
  title: 'Estimates',
  forecast: 'Forecast',
  tokensUnit: 'Tokens',
  cost: 'Cost estimate',
  cache: 'Cache savings',
  custom: 'Custom analysis',
  edit: 'Edit question',
  days: 'Days (1–365)',
  growth: 'Change vs. average (%)',
  average: 'Daily average · last 7 full days',
  noHistory: 'Seven full days of usage are required.',
  prices:
    'Selected period · enter blended prices per million tokens in one currency. Not a bill.',
  input: 'Uncached input',
  cached: 'Cached input',
  output: 'Output',
  target: 'Target cache read (%)',
  extra: 'Additional cost',
  enterPrices: 'Enter all unit prices to calculate.',
  invalid: 'Check the numbers and allowed ranges.',
  team: 'Team growth',
  teamPrompt:
    'Model the impact of changing both team size and per-person usage on this period’s total. Let me enter current and future headcount and adjust usage per person.',
  budget: 'Budget trade-offs',
  budgetPrompt:
    'Compare two budgets as I adjust workload, cache rate and token prices. Let me enter the budgets and prices.',
  disclosure:
    'Generate sends your question and all-project totals for this period to the configured model. Estimates are not a bill.',
  question: 'Ask about this period',
  submit: 'Generate',
  busy: 'Analyzing…',
  failed:
    'No analysis available. Check the configured model and Generated UI access.',
  stale: 'Refresh usage to analyze the latest totals.',
  clockSkew:
    'Usage timestamp is ahead of this device clock. Sync system time or update the daemon, then refresh.',
};
export const usageAnalysisMessages = {
  en,
  'zh-CN': {
    title: '用量测算',
    forecast: '用量预测',
    tokensUnit: 'Token',
    cost: '成本估算',
    cache: '缓存收益',
    custom: '自定义分析',
    edit: '编辑问题',
    days: '天数（1–365）',
    growth: '相对日均变化（%）',
    average: '最近 7 个完整自然日的日均用量',
    noHistory: '需要 7 个完整自然日的用量数据。',
    prices:
      '按所选周期估算。请用同一币种填写每百万 Token 的混合单价，结果不代表账单。',
    input: '非缓存输入',
    cached: '缓存输入',
    output: '输出',
    target: '目标缓存读取率（%）',
    extra: '额外成本',
    enterPrices: '请填齐单价后查看估算。',
    invalid: '请检查数值和取值范围。',
    team: '团队扩容',
    teamPrompt:
      '以本时段总用量为基准，让我输入当前和未来人数，调整人均用量变化，模拟团队扩容后的总用量。',
    budget: '预算取舍',
    budgetPrompt:
      '让我输入两套预算和 Token 单价，调整工作量和缓存率，比较各方案的预算余额。',
    disclosure:
      '生成时会将问题和本时段所有项目的汇总数字发送给已配置的模型。估算不代表实际账单。',
    question: '输入关于本时段用量的问题',
    submit: '生成分析',
    busy: '正在分析…',
    failed: '无法生成分析，请检查模型配置和交互视图权限。',
    stale: '请先刷新用量，再分析最新数据。',
    clockSkew: '用量时间戳超前于本机时钟，请校准设备或服务端时间后刷新。',
  },
  'zh-TW': {
    title: '用量試算',
    forecast: '用量預測',
    tokensUnit: 'Token',
    cost: '成本估算',
    cache: '快取效益',
    custom: '自訂分析',
    edit: '編輯問題',
    days: '天數（1–365）',
    growth: '相對日均變化（%）',
    average: '最近 7 個完整日的日均用量',
    noHistory: '需要 7 個完整日的用量資料。',
    prices:
      '依所選期間估算。請以同一幣別填寫每百萬 Token 的混合單價，結果不代表帳單。',
    input: '非快取輸入',
    cached: '快取輸入',
    output: '輸出',
    target: '目標快取讀取率（%）',
    extra: '額外成本',
    enterPrices: '請填齊單價後查看估算。',
    invalid: '請檢查數值和範圍。',
    team: '團隊擴編',
    teamPrompt:
      '以本期總用量為基準，讓我輸入目前和未來人數，調整人均用量變化，模擬團隊擴編後的總用量。',
    budget: '預算取捨',
    budgetPrompt:
      '讓我輸入兩套預算和 Token 單價，調整工作量和快取率，比較各方案的預算餘額。',
    disclosure:
      '產生分析時會將問題和本時段所有專案的彙總數字傳送給已設定的模型。估算不代表實際帳單。',
    question: '輸入關於本時段用量的問題',
    submit: '產生分析',
    busy: '正在分析…',
    failed: '無法產生分析，請檢查模型設定及互動檢視權限。',
    stale: '請先重新整理用量，再分析最新資料。',
    clockSkew: '用量時間戳記超前本機時鐘，請校準裝置或伺服器時間後重新整理。',
  },
  ja: {
    title: '使用量の試算',
    forecast: '使用量予測',
    tokensUnit: 'トークン',
    cost: '費用見積もり',
    cache: 'キャッシュ効果',
    custom: 'カスタム分析',
    edit: '質問を編集',
    days: '日数（1–365）',
    growth: '日平均からの増減（%）',
    average: '昨日までの7日間の平均使用量',
    noHistory: '7日分の使用量が必要です。',
    prices:
      '選択期間の概算です。同一通貨で100万トークンあたりの平均単価を入力してください。実際の請求額ではありません。',
    input: '通常入力',
    cached: 'キャッシュ入力',
    output: '出力',
    target: '目標キャッシュ率（%）',
    extra: '追加費用',
    enterPrices: '各単価を入力してください。',
    invalid: '入力値と範囲を確認してください。',
    team: 'チーム拡大',
    teamPrompt:
      '期間の総量を基に現在と将来の人数、1人あたりの使用量の変化を調整して、拡大後の使用量を試算したいです。',
    budget: '予算比較',
    budgetPrompt:
      '2つの予算と単価を入力し、作業量とキャッシュ率を変えて予算残高を比較したいです。',
    disclosure:
      '生成時に質問とこの期間の全プロジェクトの集計値を設定済みのモデルに送ります。見積もりは実際の請求額ではありません。',
    question: 'この期間の使用量について質問',
    submit: '分析を生成',
    busy: '分析中…',
    failed:
      '分析できません。モデル設定とインタラクティブビューの権限を確認してください。',
    stale: '最新の集計を分析するには、使用量を更新してください。',
    clockSkew:
      '使用量の時刻がこの端末の時計より進んでいます。時刻を合わせてから更新してください。',
  },
  ru: {
    title: 'Расчёты',
    forecast: 'Прогноз',
    tokensUnit: 'токенов',
    cost: 'Стоимость',
    cache: 'Экономия на кэше',
    custom: 'Свой анализ',
    edit: 'Изменить вопрос',
    days: 'Дни (1–365)',
    growth: 'Изменение к среднему (%)',
    average: 'Среднее за 7 полных дней',
    noHistory: 'Нужны данные за 7 полных дней.',
    prices:
      'Оценка за выбранный период. Укажите средние цены за миллион токенов в одной валюте. Это не счёт.',
    input: 'Ввод без кэша',
    cached: 'Ввод из кэша',
    output: 'Вывод',
    target: 'Целевая доля кэша (%)',
    extra: 'Доплата',
    enterPrices: 'Заполните все цены.',
    invalid: 'Проверьте значения и диапазоны.',
    team: 'Рост команды',
    teamPrompt:
      'Рассчитайте общий расход за период при изменении численности команды и расхода на человека. Дайте ввести начальное и новое число участников.',
    budget: 'Сравнение бюджетов',
    budgetPrompt:
      'Сравните остаток двух бюджетов при изменении нагрузки и доли кэша. Цены и бюджеты я введу сам.',
    disclosure:
      'При запуске вопрос и итоговые показатели всех проектов за период передаются настроенной модели. Оценка не является счётом.',
    question: 'Вопрос о расходе за период',
    submit: 'Запустить анализ',
    busy: 'Анализ…',
    failed:
      'Анализ недоступен. Проверьте модель и доступ к интерактивным представлениям.',
    stale: 'Обновите статистику перед анализом.',
    clockSkew:
      'Метка времени статистики опережает часы устройства. Синхронизируйте время и обновите.',
  },
  ar: {
    title: 'تقديرات',
    forecast: 'توقع الاستخدام',
    tokensUnit: 'رمز',
    cost: 'تقدير التكلفة',
    cache: 'توفير التخزين المؤقت',
    custom: 'تحليل مخصص',
    edit: 'تعديل السؤال',
    days: 'الأيام (1–365)',
    growth: 'التغير عن المتوسط (%)',
    average: 'المتوسط اليومي لآخر 7 أيام كاملة',
    noHistory: 'يلزم توفر بيانات 7 أيام كاملة.',
    prices:
      'تقدير للفترة المحددة. أدخل متوسط الأسعار لكل مليون رمز بعملة واحدة. هذا ليس فاتورة.',
    input: 'إدخال غير مخزن',
    cached: 'إدخال مخزن',
    output: 'الإخراج',
    target: 'نسبة التخزين المستهدفة (%)',
    extra: 'تكلفة إضافية',
    enterPrices: 'أدخل جميع الأسعار.',
    invalid: 'تحقق من القيم والنطاقات.',
    team: 'توسع الفريق',
    teamPrompt:
      'قدّر الاستخدام الإجمالي للفترة مع تعديل عدد أفراد الفريق الحالي والمستقبلي وتغير الاستهلاك للفرد.',
    budget: 'مقارنة الميزانيات',
    budgetPrompt:
      'قارن رصيد ميزانيتين مع تعديل حجم العمل ونسبة التخزين المؤقت. سأدخل الميزانيتين والأسعار.',
    disclosure:
      'عند البدء، يُرسل السؤال وإجماليات كل المشاريع لهذه الفترة إلى النموذج المضبوط. التقدير ليس فاتورة.',
    question: 'اسأل عن استخدام هذه الفترة',
    submit: 'بدء التحليل',
    busy: 'جارٍ التحليل…',
    failed: 'تعذر التحليل. تحقّق من إعدادات النموذج وأذونات العرض التفاعلي.',
    stale: 'حدّث الاستخدام لتحليل أحدث الإجماليات.',
    clockSkew:
      'طابع وقت الاستخدام يسبق ساعة هذا الجهاز. زامن الوقت ثم حدّث البيانات.',
  },
} satisfies Record<WebShellLanguage, typeof en>;
