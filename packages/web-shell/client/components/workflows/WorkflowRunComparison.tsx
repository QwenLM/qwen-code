/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useState } from 'react';
import type {
  DaemonSessionWorkflowTaskStatus as Run,
  DaemonSessionWorkflowTasksStatus,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { formatTimestamp } from '../MessageTimestamp';

function recorded(run: Run) {
  // Restored snapshots without an end time serialize a synthetic 0 ms.
  const duration =
    run.isHistorical && run.endTime == null ? undefined : run.runtimeMs;
  // Checkpoint recovery substitutes journal estimates or synthetic zeros.
  if (
    run.isHistorical &&
    run.error ===
      'interrupted: the process running this workflow exited before it finished'
  )
    return [];
  return [
    duration,
    run.tokensSpent,
    run.agentsDispatched,
    run.agentsCompleted,
  ].map((n) =>
    n != null && Number.isSafeInteger(n) && n >= 0 ? n : undefined,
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
  const zh = language.startsWith('zh');
  const unknown = zh ? '未知' : 'Unknown';
  const [ids, setIds] = useState(['', '']);
  const runs = snapshot.tasks.filter(
    (task): task is Run =>
      task.kind === 'workflow' &&
      (task.status === 'completed' ||
        task.status === 'failed' ||
        task.status === 'cancelled') &&
      (task.parentSessionId === snapshot.sessionId ||
        (!task.isHistorical && task.parentSessionId === undefined)),
  );
  const [a, b] = ids.map((id) => runs.find((run) => run.id === id));
  if ((ids[0] && !a) || (ids[1] && !b)) setIds(['', '']);
  if (runs.length < 2)
    return (
      <p className="mb-2 text-sm text-muted-foreground">
        {zh
          ? '对比需要当前会话中至少两条可用的历史记录。'
          : 'Comparison requires two available History records from this session.'}
      </p>
    );
  const title = zh ? '对比运行' : 'Compare runs';
  const labels = zh
    ? ['耗时 (ms)', '输出 Token', '已派发 Agent', '已结束 Agent']
    : [
        'Duration (ms)',
        'Output tokens',
        'Agents dispatched',
        'Agents finished',
      ];
  const left = a && recorded(a);
  const right = b && recorded(b);
  return (
    <details className="mb-3 rounded-lg border bg-background p-3 text-sm">
      <summary className="cursor-pointer font-medium">{title}</summary>
      <p className="my-2 text-muted-foreground">
        {zh
          ? '仅对比当前会话的可用记录。已结束包含失败和缓存命中。'
          : 'Only available records from this session. Finished includes failures and cached calls.'}
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {['A', 'B'].map((side, i) => (
          <label
            key={side}
            className="flex min-w-0 items-center gap-2 font-medium"
          >
            {side}
            <select
              className="h-9 min-w-0 flex-1 rounded-md border bg-background px-2 text-foreground"
              aria-label={zh ? `运行 ${side}` : `Run ${side}`}
              value={ids[i]}
              onChange={(e) =>
                setIds(ids.map((id, j) => (i === j ? e.target.value : id)))
              }
            >
              <option value="">{zh ? '选择运行' : 'Select run'}</option>
              {runs.map((run) => (
                <option
                  key={run.id}
                  value={run.id}
                  disabled={ids[1 - i] === run.id}
                >
                  {run.label} ·{' '}
                  {Number.isFinite(run.startTime)
                    ? formatTimestamp(run.startTime)
                    : unknown}{' '}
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
            aria-label={title}
            className="w-full table-fixed text-start tabular-nums [&_th]:text-start [&_th]:font-medium [&_tr]:border-b [&_td]:py-1.5 [&_td]:ps-1"
          >
            <thead>
              <tr>
                <th className="w-1/3">{zh ? '指标' : 'Metric'}</th>
                <th>A</th>
                <th>B</th>
                <th>B − A</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">{t('workflow.history.status')}</th>
                <td>{t(`tasks.${a.status}`)}</td>
                <td>{t(`tasks.${b.status}`)}</td>
                <td>—</td>
              </tr>
              {labels.map((label, i) => {
                const x = left[i];
                const y = right[i];
                const delta =
                  x === undefined || y === undefined ? undefined : y - x;
                return (
                  <tr key={label}>
                    <th scope="row">{label}</th>
                    <td>{x ?? unknown}</td>
                    <td>{y ?? unknown}</td>
                    <td>
                      {delta === undefined
                        ? unknown
                        : `${delta > 0 ? '+' : ''}${delta}`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="font-medium">
            {zh
              ? '明确失败项（记录可能不完整）'
              : 'Recorded failures (may be incomplete)'}
          </p>
          {[a, b].map((run, i) => (
            <p key={run.id}>
              <strong>
                {i ? 'B' : 'A'} · {run.id}
              </strong>{' '}
              — {failures(run).join(' · ') || unknown}
            </p>
          ))}
        </div>
      )}
    </details>
  );
}
