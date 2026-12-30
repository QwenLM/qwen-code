/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ArrowLeftIcon, RefreshCwIcon, ServerIcon } from 'lucide-react';
import { useI18n, type WebShellLanguage } from '../../i18n';
import { Button } from '../ui/button';
import {
  formatManagedBytes,
  useManagedLocalOps,
  type ManagedOpsRequester,
} from './managed-local-ops-diagnostics';

export const LocalWorkersContext = createContext<
  ManagedOpsRequester | undefined
>(undefined);

const labels = {
  en: [
    'Worker management',
    'Live PIDs shown',
    'Runtime records',
    'Started',
    'Other records',
  ],
  'zh-CN': [
    'Worker 管理',
    '已显示的存活 PID',
    '运行记录',
    '启动时间',
    '其他记录',
  ],
  'zh-TW': [
    'Worker 管理',
    '顯示中的存活 PID',
    '執行記錄',
    '啟動時間',
    '其他記錄',
  ],
  ja: [
    'ワーカー管理',
    '表示中の稼働 PID',
    '実行記録',
    '起動時刻',
    'その他の記録',
  ],
  ru: [
    'Управление воркерами',
    'Активные PID в списке',
    'Записи',
    'Запуск',
    'Другие записи',
  ],
  ar: [
    'إدارة العمال',
    'معرّفات العمليات النشطة المعروضة',
    'السجلات',
    'وقت البدء',
    'سجلات أخرى',
  ],
} as const;

export function workerLabels(language: WebShellLanguage) {
  return labels[language] ?? labels.en;
}

export function useLocalWorkersNavigation(
  closeSidebar: () => void,
  onDismiss?: () => void,
  sessionKey?: string,
) {
  const available = useContext(LocalWorkersContext);
  const { language } = useI18n();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const lastSession = useRef(sessionKey);
  useEffect(() => {
    if (lastSession.current === sessionKey) return;
    lastSession.current = sessionKey;
    setOpen(false);
  }, [sessionKey]);
  const dismiss = () => {
    close();
    requestAnimationFrame(() => onDismiss?.());
  };
  function leave<T extends unknown[]>(
    action: (...args: T) => void,
  ): (...args: T) => void;
  function leave<T extends unknown[]>(
    action?: (...args: T) => void,
  ): ((...args: T) => void) | undefined;
  function leave<T extends unknown[]>(action?: (...args: T) => void) {
    if (!open || !action) return action;
    return (...args: T) => {
      close();
      action(...args);
    };
  }
  return {
    close,
    leave,
    open,
    page: open && available ? <LocalWorkersPage close={dismiss} /> : null,
    entry: available && (
      <Button
        type="button"
        variant="ghost"
        className="justify-start"
        data-managed-primary-nav-item="local-workers"
        aria-current={open ? 'page' : undefined}
        onClick={() => {
          closeSidebar();
          setOpen(true);
        }}
      >
        <ServerIcon aria-hidden="true" />
        <span className="truncate">{workerLabels(language)[0]}</span>
      </Button>
    ),
  };
}

export function LocalWorkersPage({ close }: { close: () => void }) {
  const requester = useContext(LocalWorkersContext);
  return requester ? <Workers requester={requester} close={close} /> : null;
}

function Workers({
  requester,
  close,
}: {
  requester: ManagedOpsRequester;
  close: () => void;
}) {
  const { t, language } = useI18n();
  const [title, processes, records, started, other] = workerLabels(language);
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    sectionRef.current?.focus({ preventScroll: true });
  }, []);
  const { status, refresh, loading, error, hidden } = useManagedLocalOps({
    enabled: true,
    requester,
  });
  const workers = status?.workers;
  const items = Array.isArray(workers?.items) ? workers.items : [];
  const live = new Map<string, { pid: number; items: typeof items }>();
  const livePids = new Set<number>();
  const inactive: typeof items = [];
  for (const item of items) {
    if (!item.alive) {
      inactive.push(item);
      continue;
    }
    livePids.add(item.pid);
    const key = `${item.pid}:${item.sameBoot !== false}`;
    const group = live.get(key);
    if (group) group.items.push(item);
    else live.set(key, { pid: item.pid, items: [item] });
  }
  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      className="h-full min-h-0 w-full min-w-0 overflow-y-auto bg-background text-foreground focus:outline-none"
      aria-label={title}
    >
      <div className="mx-auto max-w-4xl space-y-5 p-4 text-sm tabular-nums sm:p-8 [overflow-wrap:anywhere]">
        <header className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            onClick={close}
            aria-label={t('common.close')}
          >
            <ArrowLeftIcon className="rtl:rotate-180" />
          </Button>
          <h1 className="flex-1 text-lg font-semibold">{title}</h1>
          <Button
            variant="outline"
            size="sm"
            onClick={loading ? undefined : refresh}
            aria-disabled={loading}
          >
            <RefreshCwIcon />
            {t(
              loading
                ? 'managedLocalOps.refreshing'
                : 'managedLocalOps.refresh',
            )}
          </Button>
        </header>
        {error ||
        hidden ||
        workers?.error ||
        (status && !Array.isArray(workers?.items)) ? (
          <p role="alert">{t('managedLocalOps.loadFailed')}</p>
        ) : !workers ? (
          <p role="status">{t('managedLocalOps.refreshing')}</p>
        ) : (
          <>
            <dl className="grid grid-cols-3 gap-3 rounded-lg border border-border bg-muted/30 p-4">
              {[
                [processes, livePids.size],
                [records, workers.total],
                [
                  t('managedLocalOps.workers.rss'),
                  workers.totalRssBytes === undefined
                    ? '—'
                    : workers.rssSampled === undefined
                      ? formatManagedBytes(workers.totalRssBytes)
                      : t('managedLocalOps.workers.rssValue', {
                          rss: formatManagedBytes(workers.totalRssBytes),
                          sampled: workers.rssSampled,
                        }),
                ],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="mt-1 text-lg font-semibold">{value}</dd>
                </div>
              ))}
            </dl>
            <div className="space-y-1 text-muted-foreground">
              <p>
                {t('managedLocalOps.workers.summaryCounts', {
                  alive: workers.alive,
                  total: workers.total,
                  ready: workers.ready,
                  stale: workers.stale,
                  retired: workers.retired,
                })}
              </p>
              {workers.truncated && (
                <p>{t('managedLocalOps.workers.truncated')}</p>
              )}
              {workers.itemsTruncated && (
                <p>{t('managedLocalOps.workers.itemsTruncated')}</p>
              )}
            </div>
            {!items.length && (
              <p role="status">{t('managedLocalOps.workers.none')}</p>
            )}
            {[...live].map(([key, group]) => (
              <article key={key} className="rounded-lg border border-border">
                <header className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border p-3">
                  <h2 className="font-semibold">PID {group.pid}</h2>
                  <span>
                    {records} · {group.items.length}
                  </span>
                  <span className="ms-auto">
                    {formatManagedBytes(group.items[0].rssBytes)}
                  </span>
                  {group.items[0].startedAt && (
                    <div className="w-full text-xs text-muted-foreground">
                      {started} ·{' '}
                      {new Date(group.items[0].startedAt).toLocaleString(
                        language,
                      )}
                    </div>
                  )}
                </header>
                <ul className="divide-y divide-border px-3">
                  {group.items.map((item, index) => (
                    <li
                      key={`${item.id}-${index}`}
                      className="flex flex-wrap justify-between gap-2 py-2"
                    >
                      <bdi className="font-mono">{item.id}</bdi>
                      <span>
                        {item.state} · v{item.version}
                      </span>
                    </li>
                  ))}
                </ul>
              </article>
            ))}
            {!!inactive.length && (
              <details>
                <summary className="cursor-pointer font-medium">
                  {other} · {inactive.length}
                </summary>
                <ul className="divide-y divide-border">
                  {inactive.map((item, index) => (
                    <li
                      key={`${item.id}-${index}`}
                      className="flex flex-wrap justify-between gap-2 py-2"
                    >
                      <bdi>{item.id}</bdi>
                      <span>
                        {item.pid > 0 ? `PID ${item.pid} · ` : ''}
                        {item.state} · v{item.version}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </div>
    </section>
  );
}
