/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';

type PrClient = Pick<
  DaemonClient,
  'getInboxPrTasks' | 'getInboxPrUsage' | 'getInboxPrReport'
>;

export function WorkspacePrTasks({
  client,
  workspaceId,
  revision,
}: {
  client: PrClient;
  workspaceId: string;
  revision: number;
}) {
  const [result, setResult] = useState<{
    client: PrClient;
    workspaceId: string;
    tasks: GitHubPrTasksPanelProps['tasks'];
  }>();
  useEffect(() => {
    if (!client.getInboxPrTasks) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const tasks = await client.getInboxPrTasks(
          workspaceId,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setResult({ client, workspaceId, tasks });
        timer = setTimeout(update, 30000);
      } catch {
        if (!controller.signal.aborted) setResult(undefined);
      }
    }
    void update();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [client, workspaceId, revision]);
  if (
    result?.client !== client ||
    result.workspaceId !== workspaceId ||
    !result.tasks.length
  )
    return null;
  return (
    <GitHubPrTasksPanel
      tasks={result.tasks}
      loadReport={(id) => client.getInboxPrReport(workspaceId, id)}
      loadUsage={(id) => client.getInboxPrUsage(workspaceId, id)}
    />
  );
}

type Usage = Awaited<ReturnType<DaemonClient['getInboxPrUsage']>>;
type LoadUsage = (id: string) => Promise<Usage>;

function TaskUsage({ id, load }: { id: string; load: LoadUsage }) {
  const { t } = useI18n();
  const [result, setResult] = useState<{ data?: Usage | null }>();
  const data = result?.data;
  const unknown = t('eventInbox.prTasks.unknown');
  const show = (n?: number | null) =>
    n == null ? unknown : n.toLocaleString();
  return (
    <details
      className="text-xs"
      onToggle={(event) => {
        if (!event.currentTarget.open) {
          setResult(undefined);
          return;
        }
        const pending = {};
        setResult(pending);
        void load(id)
          .catch(() => null)
          .then((data) =>
            setResult((current) => (current === pending ? { data } : current)),
          );
      }}
    >
      <summary className="cursor-pointer py-1">
        {t('eventInbox.prTasks.usage')}
      </summary>
      {!result ? null : data === undefined ? (
        <span role="status">…</span>
      ) : data === null ? (
        <span role="alert">{t('eventInbox.prTasks.unavailable')}</span>
      ) : (
        <div className="space-y-2 rounded-md bg-muted p-2 tabular-nums">
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <span>
              {t('eventInbox.prTasks.requests')}: {show(data.summary.requests)}{' '}
              / {show(data.maxRequests)}
            </span>
            <span>
              Tokens: {show(data.summary.totalTokens)} / {show(data.maxTokens)}
            </span>
            <span>
              {t('eventInbox.prTasks.elapsed')}:{' '}
              {data.elapsedMs === undefined
                ? unknown
                : `${(data.elapsedMs / 1000).toFixed(1)} s`}
            </span>
            {data.summary.unknownRequests > 0 && (
              <strong>
                {t('eventInbox.prTasks.unknown')}:{' '}
                {data.summary.unknownRequests}
              </strong>
            )}
          </div>
          <div className="max-h-60 overflow-auto">
            <table className="w-full text-end">
              <thead>
                <tr>
                  {[
                    '#',
                    t('eventInbox.prTasks.input'),
                    t('eventInbox.prTasks.output'),
                    t('eventInbox.prTasks.cached'),
                    t('eventInbox.prTasks.total'),
                  ].map((label) => (
                    <th className="px-1 text-end" key={label}>
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[data.summary, ...data.requests].map((r, i) => (
                  <tr key={i} className="border-t first:font-medium">
                    <th scope="row">{i || 'Σ'}</th>
                    <td>{show(r.inputTokens)}</td>
                    <td>{show(r.outputTokens)}</td>
                    <td>
                      {show(r.cachedTokens)}
                      {r.cachedTokens !== null && r.inputTokens
                        ? ` (${Math.round((100 * r.cachedTokens) / r.inputTokens)}%)`
                        : ''}
                    </td>
                    <td>{show(r.totalTokens)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </details>
  );
}

export interface GitHubPrTasksPanelProps {
  tasks: Readonly<Awaited<ReturnType<DaemonClient['getInboxPrTasks']>>>;
  loadReport: (taskId: string) => Promise<string>;
  loadUsage: LoadUsage;
}

const states = [
  'queued',
  'running',
  'cancel_requested',
  'succeeded',
  'failed',
  'blocked',
  'superseded',
  'canceled',
];

type Task = GitHubPrTasksPanelProps['tasks'][number];

function reportKey(task: Task) {
  return JSON.stringify([
    task.taskId,
    task.workspaceId,
    task.headSha,
    task.sessionId,
  ]);
}

export function GitHubPrTasksPanel({
  tasks,
  loadReport,
  loadUsage,
}: GitHubPrTasksPanelProps) {
  const { t } = useI18n();
  const [report, setReport] = useState<{ key: string; text?: string | null }>();

  if (
    report &&
    !tasks.some(
      (task) => task.state === 'succeeded' && reportKey(task) === report.key,
    )
  ) {
    setReport(undefined);
  }

  async function openReport(task: Task) {
    const request = { key: reportKey(task) };
    setReport(request);
    let text: string | null;
    try {
      text = await loadReport(task.taskId);
    } catch {
      text = null;
    }
    setReport((current) =>
      current === request ? { ...request, text } : current,
    );
  }

  return (
    <section className="min-w-0 space-y-2 text-sm">
      <h3 className="font-medium">{t('eventInbox.prTasks.title')}</h3>
      {tasks.length === 0 && (
        <p className="text-muted-foreground">{t('eventInbox.prTasks.empty')}</p>
      )}
      <ul className="divide-y divide-border">
        {tasks.map((task) => {
          const expanded =
            task.state === 'succeeded' && report?.key === reportKey(task);
          return (
            <li
              key={task.taskId}
              className="space-y-1 py-2 [overflow-wrap:anywhere]"
            >
              <div className="flex flex-wrap items-center gap-2">
                <bdi dir="ltr" className="font-medium">
                  {task.repository} #{task.prNumber}
                </bdi>
                <span>{task.action}</span>
                <code title={task.headSha}>{task.headSha.slice(0, 12)}</code>
                <Badge
                  variant={
                    task.state === 'failed' || task.state === 'blocked'
                      ? 'destructive'
                      : 'secondary'
                  }
                >
                  {states.includes(task.state)
                    ? t(`eventInbox.prTasks.${task.state}`)
                    : task.state}
                </Badge>
                {task.state === 'failed' && task.failureCode && (
                  <span className="text-destructive">
                    {t(`eventInbox.prTasks.${task.failureCode}`)}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>
                  {t('eventInbox.prTasks.model')}:{' '}
                  <bdi>{task.modelServiceId}</bdi>
                </span>
                <span>
                  {t('eventInbox.prTasks.workspace')}:{' '}
                  <bdi>{task.workspaceId}</bdi>
                </span>
                {task.state === 'succeeded' && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-expanded={expanded}
                    onClick={() =>
                      expanded ? setReport(undefined) : void openReport(task)
                    }
                  >
                    {t(
                      expanded
                        ? 'eventInbox.prTasks.hide'
                        : 'eventInbox.prTasks.view',
                    )}
                  </Button>
                )}
              </div>
              {task.sessionId && (
                <TaskUsage
                  key={reportKey(task) + task.state}
                  id={task.taskId}
                  load={loadUsage}
                />
              )}
              {expanded &&
                report &&
                (report.text === undefined ? (
                  <p role="status">{t('eventInbox.prTasks.loading')}</p>
                ) : report.text === null ? (
                  <p role="alert">{t('eventInbox.prTasks.error')}</p>
                ) : (
                  <pre
                    dir="auto"
                    className="max-h-72 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap"
                  >
                    {report.text}
                  </pre>
                ))}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
