/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type ExecutionMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const TRAJECTORY_EXECUTION_MESSAGES_EN: Record<
  string,
  ExecutionMessage
> = {
  'trajectory.executions.title': 'Recent executions',
  'trajectory.executions.outside': (v) =>
    `${v?.count ?? 0} executions outside the historical rows`,
  'trajectory.executions.omitted': (v) =>
    `${v?.count ?? 0} input records omitted by display limit`,
  'trajectory.executions.clock': 'Clock time',
  'trajectory.executions.elapsed': (v) => `About ${v?.duration ?? ''} elapsed`,
  'trajectory.executions.uncertain': 'Elapsed unavailable',
  'trajectory.executions.metadata':
    'Lifecycle metadata only; arguments and output are not provided.',
  'trajectory.executions.locate': 'Locate historical record',
  'trajectory.executions.unlinked':
    'Historical content is not linked in this window; refresh history if needed.',
  'trajectory.executions.outcome': 'Final outcome',
  'trajectory.executions.executionStatus': 'Execution status',
  'trajectory.executions.status.running': 'Running',
  'trajectory.executions.status.unknown': 'Unknown',
  'trajectory.executions.status.conflict': 'Record conflict',
  'trajectory.executions.status.success': 'Succeeded',
  'trajectory.executions.status.error': 'Failed',
  'trajectory.executions.status.cancelled': 'Cancelled',
  'trajectory.executions.status.interrupted': 'Interrupted',
  'trajectory.executions.status.not_started': 'Not executed',
};
export const TRAJECTORY_EXECUTION_MESSAGES_JA: Record<
  string,
  ExecutionMessage
> = {
  'trajectory.executions.title': '最近の実行',
  'trajectory.executions.outside': (v) => `${v?.count ?? 0} 件の実行(履歴行外)`,
  'trajectory.executions.omitted': (v) =>
    `${v?.count ?? 0} 入力レコードを表示上限により省略`,
  'trajectory.executions.clock': '実時間',
  'trajectory.executions.elapsed': (v) => `概要 ${v?.duration ?? ''} 経過`,
  'trajectory.executions.uncertain': '経過時間不明',
  'trajectory.executions.metadata':
    'ライフサイクルのメタデータのみで、引数と出力は提供されません。',
  'trajectory.executions.locate': '履歴レコードに移動',
  'trajectory.executions.unlinked':
    'このウィンドウでは過去の内容はリンクされていません。必要に応じて履歴を更新してください。',
  'trajectory.executions.outcome': '最終結果',
  'trajectory.executions.executionStatus': '実行ステータス',
  'trajectory.executions.status.running': '実行中',
  'trajectory.executions.status.unknown': '不明',
  'trajectory.executions.status.conflict': 'レコードの競合',
  'trajectory.executions.status.success': '成功',
  'trajectory.executions.status.error': '失敗',
  'trajectory.executions.status.cancelled': 'キャンセル済み',
  'trajectory.executions.status.interrupted': '中断',
  'trajectory.executions.status.not_started': '未実行',
};

export const TRAJECTORY_EXECUTION_MESSAGES_ZH: Record<
  string,
  ExecutionMessage
> = {
  'trajectory.executions.title': '近期执行',
  'trajectory.executions.outside': (v) =>
    `${v?.count ?? 0} 条执行未关联当前历史行`,
  'trajectory.executions.omitted': (v) =>
    `展示上限省略了 ${v?.count ?? 0} 条输入记录`,
  'trajectory.executions.clock': '真实时间',
  'trajectory.executions.elapsed': (v) => `约已运行 ${v?.duration ?? ''}`,
  'trajectory.executions.uncertain': '当前耗时不可确定',
  'trajectory.executions.metadata':
    '此处仅有生命周期元数据，未提供参数和输出。',
  'trajectory.executions.locate': '定位历史记录',
  'trajectory.executions.unlinked':
    '当前窗口未关联历史正文；需要时可刷新历史。',
  'trajectory.executions.outcome': '最终处理结果',
  'trajectory.executions.executionStatus': '执行结果',
  'trajectory.executions.status.running': '进行中',
  'trajectory.executions.status.unknown': '未知',
  'trajectory.executions.status.conflict': '记录冲突',
  'trajectory.executions.status.success': '成功',
  'trajectory.executions.status.error': '失败',
  'trajectory.executions.status.cancelled': '已取消',
  'trajectory.executions.status.interrupted': '已中断',
  'trajectory.executions.status.not_started': '未执行',
};

export const TRAJECTORY_EXECUTION_MESSAGES_RU: Record<
  string,
  ExecutionMessage
> = {
  'trajectory.executions.title': 'Недавние выполнения',
  'trajectory.executions.outside': (v) =>
    `${v?.count ?? 0} выполнений вне исторических строк`,
  'trajectory.executions.omitted': (v) =>
    `${v?.count ?? 0} входных записей опущено из‑за лимита отображения`,
  'trajectory.executions.clock': 'Часовое время',
  'trajectory.executions.elapsed': (v) => `Прошло около ${v?.duration ?? ''}`,
  'trajectory.executions.uncertain': 'Длительность недоступна',
  'trajectory.executions.metadata':
    'Только метаданные жизненного цикла; аргументы и вывод не предоставлены.',
  'trajectory.executions.locate': 'Найти историческую запись',
  'trajectory.executions.unlinked':
    'Историческое содержимое в этом окне не связано; при необходимости обновите историю.',
  'trajectory.executions.outcome': 'Итоговый результат',
  'trajectory.executions.executionStatus': 'Статус выполнения',
  'trajectory.executions.status.running': 'Выполняется',
  'trajectory.executions.status.unknown': 'Неизвестно',
  'trajectory.executions.status.conflict': 'Конфликт записи',
  'trajectory.executions.status.success': 'Успешно',
  'trajectory.executions.status.error': 'Ошибка',
  'trajectory.executions.status.cancelled': 'Отменено',
  'trajectory.executions.status.interrupted': 'Прервано',
  'trajectory.executions.status.not_started': 'Не выполнено',
};

export const TRAJECTORY_EXECUTION_MESSAGES_AR: Record<
  string,
  ExecutionMessage
> = {
  'trajectory.executions.title': 'التنفيذات الأخيرة',
  'trajectory.executions.outside': (v) =>
    `${v?.count ?? 0} تنفيذات خارج الصفوف التاريخية`,
  'trajectory.executions.omitted': (v) =>
    `تم استبعاد ${v?.count ?? 0} سجلات إدخال بسبب حد العرض`,
  'trajectory.executions.clock': 'وقت الساعة',
  'trajectory.executions.elapsed': (v) => `انقضى نحو ${v?.duration ?? ''}`,
  'trajectory.executions.uncertain': 'الوقت المنقضي غير متوفر',
  'trajectory.executions.metadata':
    'بيانات وصفية لدورة الحياة فقط؛ لم يتم توفير الوسائط والمخرجات.',
  'trajectory.executions.locate': 'تحديد موقع السجل التاريخي',
  'trajectory.executions.unlinked':
    'المحتوى التاريخي غير مرتبط في هذه النافذة؛ حدّث السجل عند الحاجة.',
  'trajectory.executions.outcome': 'النتيجة النهائية',
  'trajectory.executions.executionStatus': 'حالة التنفيذ',
  'trajectory.executions.status.running': 'قيد التشغيل',
  'trajectory.executions.status.unknown': 'غير معروف',
  'trajectory.executions.status.conflict': 'تعارض السجل',
  'trajectory.executions.status.success': 'نجح',
  'trajectory.executions.status.error': 'فشل',
  'trajectory.executions.status.cancelled': 'ملغى',
  'trajectory.executions.status.interrupted': 'تمت المقاطعة',
  'trajectory.executions.status.not_started': 'لم يُنفَّذ',
};
