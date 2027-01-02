/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { INTERRUPTED_WORKFLOW_ERROR } from '@qwen-code/qwen-code-core/agents/workflow-constants.js';
import { sameSessionId } from '@qwen-code/qwen-code-core/utils/session-id.js';
import { useState } from 'react';
import type {
  DaemonSessionWorkflowTaskStatus as Run,
  DaemonSessionWorkflowTasksStatus,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { formatTimestamp } from '../MessageTimestamp';

const messages = {
  en: {
    unknown: 'Unknown',
    needTwo:
      'Comparison requires two available History records from this session.',
    title: 'Compare runs',
    labels: [
      'Duration (ms)',
      'Output tokens',
      'Agents dispatched',
      'Agents finished',
    ],
    note: 'Only available records from this session. Finished includes failures and cached calls.',
    run: 'Run',
    selectRun: 'Select run',
    metric: 'Metric',
    failures: 'Recorded failures (may be incomplete)',
  },
  'zh-CN': {
    unknown: '未知',
    needTwo: '对比需要当前会话中至少两条可用的历史记录。',
    title: '对比运行',
    labels: ['耗时 (ms)', '输出 Token', '已派发 Agent', '已结束 Agent'],
    note: '仅对比当前会话的可用记录。已结束包含失败和缓存命中。',
    run: '运行',
    selectRun: '选择运行',
    metric: '指标',
    failures: '明确失败项（记录可能不完整）',
  },
  'zh-TW': {
    unknown: '未知',
    needTwo: '對比需要目前工作階段中至少兩筆可用的歷史記錄。',
    title: '對比執行',
    labels: ['耗時 (ms)', '輸出 Token', '已派發 Agent', '已結束 Agent'],
    note: '僅對比目前工作階段可用的記錄。已結束包含失敗與快取命中。',
    run: '執行',
    selectRun: '選擇執行',
    metric: '指標',
    failures: '明確失敗項目（記錄可能不完整）',
  },
  ja: {
    unknown: '不明',
    needTwo:
      '比較にはこのセッションの利用可能な履歴レコードが 2 件以上必要です。',
    title: '実行を比較',
    labels: [
      '所要時間 (ms)',
      '出力トークン',
      '派遣エージェント',
      '完了エージェント',
    ],
    note: 'このセッションで利用可能なレコードのみ比較します。完了には失敗とキャッシュ呼び出しを含みます。',
    run: '実行',
    selectRun: '実行を選択',
    metric: '指標',
    failures: '明確な失敗（記録は不完全な場合があります）',
  },
  ru: {
    unknown: 'Неизвестно',
    needTwo: 'Для сравнения нужны две доступные записи истории из этой сессии.',
    title: 'Сравнить запуски',
    labels: [
      'Длительность (мс)',
      'Выходные токены',
      'Агентов запущено',
      'Агентов завершено',
    ],
    note: 'Сравниваются только доступные записи этой сессии. Завершено включает ошибки и кэшированные вызовы.',
    run: 'Запуск',
    selectRun: 'Выберите запуск',
    metric: 'Метрика',
    failures: 'Зафиксированные сбои (могут быть неполными)',
  },
  ar: {
    unknown: 'غير معروف',
    needTwo: 'تتطلب المقارنة سجلّين متاحين على الأقل من سجل الجلسة.',
    title: 'مقارنة التشغيلات',
    labels: [
      'المدة (مللي ثانية)',
      'رموز الإخراج',
      'الوكلاء المرسلون',
      'الوكلاء المنتهون',
    ],
    note: 'تتم المقارنة بين السجلات المتاحة لهذه الجلسة فقط. يتضمن المنتهي الفشل والاستدعاءات المخزنة مؤقتًا.',
    run: 'تشغيل',
    selectRun: 'اختر تشغيلًا',
    metric: 'المقياس',
    failures: 'الإخفاقات المسجلة (قد تكون غير مكتملة)',
  },
};

function recorded(run: Run) {
  // Restored snapshots without an end time serialize a synthetic 0 ms.
  const duration =
    run.isHistorical && run.endTime == null ? undefined : run.runtimeMs;
  // Checkpoint recovery writes tokensSpent as 0 unconditionally, and its agent
  // counts fall back to 0 when the journal is gone; duration still comes from
  // the checkpoint's own end time.
  const interrupted =
    run.isHistorical && run.error === INTERRUPTED_WORKFLOW_ERROR;
  return (
    interrupted
      ? [
          duration && duration > 0 ? duration : undefined,
          undefined,
          run.agentsDispatched > 0 ? run.agentsDispatched : undefined,
          run.agentsCompleted > 0 ? run.agentsCompleted : undefined,
        ]
      : [duration, run.tokensSpent, run.agentsDispatched, run.agentsCompleted]
  ).map((n) =>
    n != null && Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined,
  );
}

function failures(run: Run) {
  return [
    ...(run.dispatches ?? [])
      .filter((d) => d.status === 'failed')
      .map((d) => d.label || d.id),
    ...(run.workflowCalls ?? [])
      .filter((c) => c.status === 'failed')
      .map((c) => c.workflowName || c.stepId || c.id),
  ];
}

export function WorkflowRunComparison({
  snapshot,
}: {
  snapshot: DaemonSessionWorkflowTasksStatus;
}) {
  const { language, t } = useI18n();
  const text = messages[language];
  const [ids, setIds] = useState(['', '']);
  const runs = snapshot.tasks.filter(
    (task): task is Run =>
      task.kind === 'workflow' &&
      (task.status === 'completed' ||
        task.status === 'failed' ||
        task.status === 'cancelled') &&
      (sameSessionId(task.parentSessionId, snapshot.sessionId) ||
        (!task.isHistorical && task.parentSessionId === undefined)),
  );
  const [a, b] = ids.map((id) => runs.find((run) => run.id === id));
  if ((ids[0] && !a) || (ids[1] && !b)) setIds(['', '']);
  if (runs.length === 0) return null;
  if (runs.length < 2)
    return <p className="mb-2 text-sm text-muted-foreground">{text.needTwo}</p>;
  const left = a && recorded(a);
  const right = b && recorded(b);
  return (
    <details className="mb-3 rounded-lg border bg-background p-3 text-sm">
      <summary className="cursor-pointer font-medium">{text.title}</summary>
      <p className="my-2 text-muted-foreground">{text.note}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {['A', 'B'].map((side, i) => (
          <label
            key={side}
            className="flex min-w-0 items-center gap-2 font-medium"
          >
            {side}
            <select
              className="h-9 min-w-0 flex-1 rounded-md border bg-background px-2 text-foreground"
              aria-label={`${text.run} ${side}`}
              value={ids[i]}
              onChange={(e) =>
                setIds(ids.map((id, j) => (i === j ? e.target.value : id)))
              }
            >
              <option value="">{text.selectRun}</option>
              {runs.map((run) => (
                <option
                  key={run.id}
                  value={run.id}
                  disabled={ids[1 - i] === run.id}
                >
                  {run.label} ·{' '}
                  {Number.isFinite(run.startTime)
                    ? formatTimestamp(run.startTime)
                    : text.unknown}{' '}
                  · {run.id}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      {a && b && left && right && (
        <div
          aria-live="polite"
          className="mt-3 space-y-2 [overflow-wrap:anywhere]"
        >
          <table
            aria-label={text.title}
            className="w-full table-fixed text-start tabular-nums [&_th]:text-start [&_th]:font-medium [&_tr]:border-b [&_td]:py-1.5 [&_td]:ps-1"
          >
            <thead>
              <tr>
                <th className="w-1/3">{text.metric}</th>
                <th>A</th>
                <th>B</th>
                <th dir="ltr">B − A</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">{t('workflow.history.status')}</th>
                <td>{t(`tasks.${a.status}`)}</td>
                <td>{t(`tasks.${b.status}`)}</td>
                <td dir="ltr">—</td>
              </tr>
              {text.labels.map((label, i) => {
                const x = left[i];
                const y = right[i];
                const delta =
                  x === undefined || y === undefined ? undefined : y - x;
                return (
                  <tr key={label}>
                    <th scope="row">{label}</th>
                    <td dir="ltr">{x ?? text.unknown}</td>
                    <td dir="ltr">{y ?? text.unknown}</td>
                    <td dir="ltr">
                      {delta === undefined
                        ? text.unknown
                        : `${delta > 0 ? '+' : ''}${delta}`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="font-medium">{text.failures}</p>
          {[a, b].map((run, i) => (
            <p key={run.id}>
              <strong>
                {i ? 'B' : 'A'} · {run.id}
              </strong>{' '}
              — {failures(run).join(' · ') || text.unknown}
            </p>
          ))}
        </div>
      )}
    </details>
  );
}
