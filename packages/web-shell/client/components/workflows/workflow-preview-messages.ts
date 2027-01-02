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
  },
};
export function workflowPreviewMessages(language: WebShellLanguage) {
  return messages[language] ?? en;
}
