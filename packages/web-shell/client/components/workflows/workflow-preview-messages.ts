/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { WebShellLanguage } from '../../i18n';

const en = {
  noPhases: 'No phases declared',
  sites: 'Static agent call sites',
  depth: 'Max argument depth',
  warnings: 'Warnings (not hard limits)',
  notice:
    'Actual agent count and cost are unknown. Run history may retain inputs. Do not enter secrets.',
  invalid: 'Invalid meta.inputs declaration',
  raw: 'JSON arguments (blank to omit)',
  required: 'Required',
  number: 'Enter a finite number within the safe integer range',
  json: 'Invalid JSON or limit exceeded. Quote large integer IDs.',
  args: 'Arguments to send',
  none: 'No arguments',
  confirm: 'Confirm run',
  limits: 'This run only · Limits and model',
  maxAgents: 'Max agents',
  concurrency: 'Concurrency',
  maxOutputTokens: 'Output tokens',
  invalidLimit: 'Enter positive safe integers or leave blank.',
  limitNotice:
    'Leave fields blank to keep host limits. Only stricter limits apply. Reaching the reported output limit stops new agents. Active agents can exceed it.',
  defaultModel: 'Default agent model',
  keepModel: 'Keep existing settings',
  modelUnavailable:
    'This model is no longer available. Choose “Keep existing settings” to clear it.',
  modelNotice:
    'Only for calls without a model or agent type. Savings are not guaranteed.',
  budgetUnsupported:
    'Saved workflow budgets are not available in this session. Clear the limits below to run without them.',
};
const messages: Partial<Record<WebShellLanguage, typeof en>> = {
  'zh-CN': {
    noPhases: '未声明阶段',
    sites: '静态 agent 调用点',
    depth: '参数深度上限',
    warnings: '告警阈值（非硬上限）',
    notice: '实际代理数量与费用未知。参数可能保存在运行记录中，请勿填写密钥。',
    invalid: '无效的 meta.inputs 声明',
    raw: 'JSON 参数（留空不传）',
    required: '必填',
    number: '请输入安全整数范围内的有限数字',
    json: 'JSON 无效或超出限制。大整数 ID 请用引号包裹。',
    args: '将传入的参数',
    none: '无参数',
    confirm: '确认运行',
    limits: '仅本次运行 · 资源上限与模型',
    maxAgents: '代理总数',
    concurrency: '并发数',
    maxOutputTokens: '输出 token',
    invalidLimit: '请填写正安全整数或留空。',
    limitNotice:
      '留空沿用宿主限制，只能收紧。已报告输出达限后停止新派发，在途代理仍可超支。',
    defaultModel: '默认代理模型',
    keepModel: '沿用原设置',
    modelUnavailable: '此模型已不可用。选择“沿用原设置”可清除该选项。',
    modelNotice: '仅用于未指定模型或代理类型的调用，不保证降低费用。',
    budgetUnsupported:
      '当前会话不支持已保存工作流的运行预算，请清空下方限制后不带预算运行。',
  },
  'zh-TW': {
    noPhases: '未宣告階段',
    sites: '靜態 agent 呼叫點',
    depth: '參數深度上限',
    warnings: '警告門檻（非硬性上限）',
    notice: '實際代理數量與費用未知。參數可能保存在執行記錄中，請勿輸入密鑰。',
    invalid: '無效的 meta.inputs 宣告',
    raw: 'JSON 參數（留空則省略）',
    required: '必填',
    number: '請輸入有限數字',
    json: 'JSON 無效或超出限制',
    args: '將傳入的參數',
    none: '無參數',
    confirm: '確認執行',
    limits: '僅本次執行 · 資源上限與模型',
    maxAgents: '代理總數',
    concurrency: '並行數',
    maxOutputTokens: '輸出 token',
    invalidLimit: '請填寫正安全整數或留空。',
    limitNotice:
      '留空沿用主機限制，只能收緊。已回報輸出達上限後停止派發新代理，執行中的代理仍可能超額。',
    defaultModel: '預設代理模型',
    keepModel: '沿用原設定',
    modelUnavailable: '此模型已無法使用。選擇「沿用原設定」可清除此選項。',
    modelNotice: '僅用於未指定模型或代理類型的呼叫，不保證降低費用。',
    budgetUnsupported:
      '目前工作階段不支援已儲存工作流程的執行預算，請清除下方限制後不帶預算執行。',
  },
  ja: {
    noPhases: 'フェーズの宣言なし',
    sites: '静的な agent 呼び出し箇所',
    depth: '引数の最大深度',
    warnings: '警告のしきい値（上限ではありません）',
    notice:
      '実際のエージェント数と費用は不明です。引数は履歴に残る場合があります。機密情報は入力しないでください。',
    invalid: 'meta.inputs の宣言が無効です',
    raw: 'JSON 引数（空欄で省略）',
    required: '必須',
    number: '有限の数値を入力してください',
    json: 'JSON が無効か制限を超えています',
    args: '送信する引数',
    none: '引数なし',
    confirm: '実行を確定',
    limits: '今回のみ · 上限とモデル',
    maxAgents: 'エージェント数',
    concurrency: '同時実行数',
    maxOutputTokens: '出力トークン',
    invalidLimit: '正の安全な整数を入力するか、空欄にしてください。',
    limitNotice:
      '空欄ではホストの上限が適用されます。上限は引き下げのみ可能です。報告済みの出力が上限に達すると新規起動を停止します。実行中のエージェントは上限を超える場合があります。',
    defaultModel: '既定のエージェントモデル',
    keepModel: '現在の設定を維持',
    modelUnavailable:
      'このモデルは利用できなくなりました。「現在の設定を維持」を選ぶと指定を解除できます。',
    modelNotice:
      'モデルもエージェント種別も指定しない呼び出しに適用します。費用削減は保証されません。',
    budgetUnsupported:
      'このセッションでは保存済みワークフローの予算が利用できません。制限を空にして予算なしで実行してください。',
  },
  ru: {
    noPhases: 'Этапы не объявлены',
    sites: 'Места вызова agent в коде',
    depth: 'Макс. глубина аргументов',
    warnings: 'Пороги предупреждений (не лимиты)',
    notice:
      'Число агентов и стоимость неизвестны. Аргументы могут сохраняться в истории. Не вводите секреты.',
    invalid: 'Неверное объявление meta.inputs',
    raw: 'Аргументы JSON (оставьте пустым для пропуска)',
    required: 'Обязательное поле',
    number: 'Введите конечное число',
    json: 'Неверный JSON или превышен лимит',
    args: 'Аргументы для отправки',
    none: 'Без аргументов',
    confirm: 'Подтвердить запуск',
    limits: 'Только для этого запуска · Лимиты и модель',
    maxAgents: 'Агентов',
    concurrency: 'Одновременно',
    maxOutputTokens: 'Токены вывода',
    invalidLimit:
      'Введите положительные целые числа в безопасном диапазоне или оставьте поля пустыми.',
    limitNotice:
      'Пустые поля сохраняют лимиты хоста. Их можно только снизить. Когда учтённый вывод достигнет лимита, новые агенты не запустятся. Уже работающие могут превысить лимит.',
    defaultModel: 'Модель агента по умолчанию',
    keepModel: 'Сохранить настройки',
    modelUnavailable:
      'Эта модель больше недоступна. Выберите «Сохранить настройки», чтобы сбросить выбор.',
    modelNotice:
      'Для вызовов без указания модели и типа агента. Экономия не гарантируется.',
    budgetUnsupported:
      'Бюджеты сохранённых workflow недоступны в этом сеансе. Очистите лимиты ниже, чтобы запустить без них.',
  },
  ar: {
    noPhases: 'لم تُحدّد مراحل',
    sites: 'مواضع استدعاء agent في الشفرة',
    depth: 'أقصى عمق للوسائط',
    warnings: 'عتبات التنبيه (ليست حدودًا صارمة)',
    notice:
      'عدد الوكلاء الفعلي والتكلفة غير معروفين. قد تُحفظ الوسائط في السجل. لا تدخل أسرارًا.',
    invalid: 'تعريف meta.inputs غير صالح',
    raw: 'وسائط JSON (اتركها فارغة للتخطي)',
    required: 'مطلوب',
    number: 'أدخل عددًا منتهيًا',
    json: 'JSON غير صالح أو تم تجاوز الحد',
    args: 'الوسائط المراد إرسالها',
    none: 'بلا وسائط',
    confirm: 'تأكيد التشغيل',
    limits: 'لهذا التشغيل فقط · الحدود والنموذج',
    maxAgents: 'عدد الوكلاء',
    concurrency: 'التزامن',
    maxOutputTokens: 'رموز الإخراج',
    invalidLimit:
      'أدخل أعدادًا صحيحة موجبة ضمن النطاق الآمن أو اترك الحقول فارغة.',
    limitNotice:
      'اترك الحقول فارغة للإبقاء على حدود المضيف. يمكن خفضها فقط. يتوقف تشغيل وكلاء جدد عند بلوغ الإخراج المسجّل الحدّ، وقد يتجاوزه الوكلاء النشطون.',
    defaultModel: 'نموذج الوكيل الافتراضي',
    keepModel: 'الاحتفاظ بالإعدادات الحالية',
    modelUnavailable:
      'لم يعد هذا النموذج متاحًا. اختر «الاحتفاظ بالإعدادات الحالية» لإلغاء الاختيار.',
    modelNotice:
      'للاستدعاءات التي لا تحدّد نموذجًا ولا نوع وكيل. لا ضمان لخفض التكلفة.',
    budgetUnsupported:
      'ميزانيات سير العمل المحفوظة غير متاحة في هذه الجلسة. امسح الحقول أدناه للتشغيل دونها.',
  },
};
export function workflowPreviewMessages(language: WebShellLanguage) {
  return messages[language] ?? en;
}
