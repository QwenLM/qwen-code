/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ReactNode } from 'react';
import type { DaemonSessionSavedWorkflowDetail as Detail } from '@qwen-code/sdk/daemon';
import { useI18n, type WebShellLanguage } from '../../i18n';

const en = {
  metadata: 'Invalid workflow metadata. Check the meta declaration.',
  syntax: 'Invalid or unsupported workflow syntax. Check the script.',
  determinism:
    'Workflow scripts cannot use Date or Math.random(). Pass time or random values through args.',
  agent: 'agent() needs a non-empty string prompt.',
  parallel: 'parallel() needs an array of functions.',
  pipeline: 'pipeline() needs an array of items followed by function stages.',
  scale:
    'Advisory: loops or parallel steps may increase the number of agent calls.',
};
const messages: Partial<Record<WebShellLanguage, typeof en>> = {
  'zh-CN': {
    metadata: '工作流元数据无效，请检查 meta 声明。',
    syntax: '工作流语法错误或不受支持，请检查脚本。',
    determinism:
      '工作流脚本不能使用 Date 或 Math.random()。请通过 args 传入时间或随机值。',
    agent: 'agent() 需要非空字符串作为提示词。',
    parallel: 'parallel() 需要由函数组成的数组。',
    pipeline: 'pipeline() 的首个参数须为数组，后续阶段须为函数。',
    scale: '建议：循环或并行步骤可能增加代理调用次数。',
  },
  'zh-TW': {
    metadata: '工作流程中繼資料無效，請檢查 meta 宣告。',
    syntax: '工作流程語法錯誤或不受支援，請檢查指令碼。',
    determinism:
      '工作流程指令碼不能使用 Date 或 Math.random()。請透過 args 傳入時間或隨機值。',
    agent: 'agent() 需要非空字串作為提示詞。',
    parallel: 'parallel() 需要由函式組成的陣列。',
    pipeline: 'pipeline() 的首個參數須為陣列，後續階段須為函式。',
    scale: '建議：迴圈或平行步驟可能增加代理呼叫次數。',
  },
  ja: {
    metadata: 'メタデータが無効です。meta 宣言を確認してください。',
    syntax: '構文が無効か未対応です。スクリプトを確認してください。',
    determinism:
      'ワークフローでは Date や Math.random() は使えません。時刻や乱数は args で渡してください。',
    agent: 'agent() には空でない文字列のプロンプトが必要です。',
    parallel: 'parallel() には関数の配列が必要です。',
    pipeline: 'pipeline() の第1引数は配列、以降は関数にしてください。',
    scale:
      '参考：ループや並列処理でエージェント呼び出しが増える場合があります。',
  },
  ru: {
    metadata: 'Неверные метаданные. Проверьте объявление meta.',
    syntax: 'Недопустимый или неподдерживаемый синтаксис. Проверьте скрипт.',
    determinism:
      'В скриптах нельзя использовать Date или Math.random(). Передайте время или случайные значения через args.',
    agent: 'Для agent() нужна непустая строка запроса.',
    parallel: 'Для parallel() нужен массив функций.',
    pipeline: 'Для pipeline() нужен массив элементов, затем функции этапов.',
    scale:
      'Подсказка: циклы и параллельные шаги могут увеличить число вызовов агентов.',
  },
  ar: {
    metadata: 'بيانات سير العمل غير صالحة. تحقق من تعريف meta.',
    syntax: 'صياغة غير صالحة أو غير مدعومة. تحقق من النص البرمجي.',
    determinism:
      'لا يمكن استخدام Date أو Math.random() في سير العمل. مرّر الوقت أو القيم العشوائية عبر args.',
    agent: 'يتطلب agent() نص طلب غير فارغ.',
    parallel: 'يتطلب parallel() مصفوفة من الدوال.',
    pipeline: 'يتطلب pipeline() مصفوفة عناصر تليها دوال المراحل.',
    scale: 'تنبيه: قد تزيد الحلقات أو الخطوات المتوازية عدد استدعاءات الوكلاء.',
  },
};

export function WorkflowPreflight({
  detail,
  children,
}: {
  detail: Detail;
  children: ReactNode;
}) {
  const { language } = useI18n();
  const copy = messages[language] ?? en;
  const error = detail.preview?.error;
  const message = detail.metaError
    ? copy.metadata
    : error === 'syntax' ||
        error === 'determinism' ||
        error === 'agent' ||
        error === 'parallel' ||
        error === 'pipeline'
      ? copy[error]
      : undefined;
  if (message) {
    return (
      <p role="alert" className="text-destructive">
        {message}
      </p>
    );
  }
  return (
    <>
      {detail.preview?.fanOut && <p role="status">{copy.scale}</p>}
      {children}
    </>
  );
}
