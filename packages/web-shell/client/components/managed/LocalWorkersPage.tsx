/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ArrowLeftIcon, RefreshCwIcon, ServerIcon } from 'lucide-react';
import { useI18n, type WebShellLanguage } from '../../i18n';
import { Button } from '../ui/button';
import { useComputeNodesMessages } from './compute-nodes/compute-nodes-messages';
import { WorkerResourceSummary } from './compute-nodes/PersonalWorkerResources';
import {
  createWorkerGatewayClient,
  type WorkerGatewayNode,
} from './compute-nodes/worker-gateway-client';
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
    'Live processes shown',
    'Runtime records',
    'Started',
    'History',
    'Local Worker diagnostics',
    'No paired devices',
    'previous boot',
    'My Workers',
    'Pending starts',
  ],
  'zh-CN': [
    'Worker 管理',
    '运行中进程',
    '运行记录',
    '启动时间',
    '历史记录',
    '本机 Worker 诊断',
    '暂无已配对的设备',
    '上次启动',
    '我的 Worker',
    '待启动',
  ],
  'zh-TW': [
    'Worker 管理',
    '執行中程序',
    '執行記錄',
    '啟動時間',
    '歷史記錄',
    '本機 Worker 診斷',
    '尚無已配對的裝置',
    '上次啟動',
    '我的 Worker',
    '待啟動',
  ],
  ja: [
    'ワーカー管理',
    '表示中の稼働プロセス',
    '実行記録',
    '起動時刻',
    '履歴',
    'ローカルワーカーの診断',
    'ペアリング済みの端末はありません',
    '前回の起動',
    'マイワーカー',
    '起動待ち',
  ],
  ru: [
    'Управление воркерами',
    'Активные процессы в списке',
    'Записи',
    'Запуск',
    'История',
    'Диагностика локальных воркеров',
    'Нет сопряжённых устройств',
    'Предыдущая загрузка',
    'Мои воркеры',
    'Ожидают запуска',
  ],
  ar: [
    'إدارة العمال',
    'العمليات النشطة المعروضة',
    'السجلات',
    'وقت البدء',
    'السجل',
    'تشخيص العمال المحليين',
    'لا توجد أجهزة مقترنة',
    'التشغيل السابق',
    'العمال لدي',
    'بانتظار التشغيل',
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
  const [
    title,
    processes,
    records,
    started,
    history,
    local,
    empty,
    previous,
    mine,
    pending,
  ] = workerLabels(language);
  const copy = useComputeNodesMessages();
  const [nodes, setNodes] = useState<
    readonly WorkerGatewayNode[] | 'loading' | 'error'
  >('loading');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setNodes('loading');
    void createWorkerGatewayClient({ request: requester })
      .listNodes({ signal })
      .then(
        (result) => {
          if (!signal.aborted)
            setNodes(result.supported ? result.nodes : 'error');
        },
        () => {
          if (!signal.aborted) setNodes('error');
        },
      );
    return () => controller.abort();
  }, [requester, revision]);
  const inactiveStates: Record<string, string> =
    language === 'zh-CN'
      ? {
          INTENT: '等待启动',
          LAUNCHING: '启动中',
          READY: '进程已不在运行',
          RETIRING: '正在退出',
          RETIRED: '已结束',
        }
      : {};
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
  const live = new Map<number, typeof items>();
  const inactive: Record<string, typeof items> = {
    [pending]: [],
    [history]: [],
  };
  for (const item of items) {
    if (!item.alive) {
      const starting = item.state === 'INTENT' || item.state === 'LAUNCHING';
      inactive[starting ? pending : history].push(item);
      continue;
    }
    const group = live.get(item.pid);
    if (group) group.push(item);
    else live.set(item.pid, [item]);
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
            onClick={
              loading
                ? undefined
                : () => {
                    setRevision((value) => value + 1);
                    refresh();
                  }
            }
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
        <div className="space-y-2">
          <h2 className="font-semibold">{mine}</h2>
          {nodes === 'loading' ? (
            <p role="status">{copy.loading}</p>
          ) : nodes === 'error' ? (
            <p role="alert">{copy.loadFailed}</p>
          ) : !nodes.length ? (
            <p role="status">{empty}</p>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border px-4">
              {nodes.map((node) => {
                const online = node.online || node.onlineState === 'ONLINE';
                const revoked = node.status === 'REVOKED';
                const platform =
                  node.platform === 'darwin'
                    ? 'macOS'
                    : node.platform === 'win32'
                      ? 'Windows'
                      : node.platform === 'linux'
                        ? 'Linux'
                        : node.platform;
                return (
                  <li key={node.nodeId} className="space-y-1 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <bdi className="font-medium">{node.displayName}</bdi>
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className={`size-2 rounded-full ${online && !revoked ? 'bg-emerald-500' : 'bg-muted-foreground'}`}
                        />
                        {revoked
                          ? copy.statusRevoked
                          : node.draining
                            ? copy.statusDraining
                            : online
                              ? copy.statusOnline
                              : copy.statusOffline}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-baseline gap-x-3 text-xs text-muted-foreground [&>span]:w-auto">
                      {platform && <bdi>{platform}</bdi>}
                      {!revoked && (
                        <WorkerResourceSummary node={node} showRoot />
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <details className="space-y-4 border-t border-border pt-4">
          <summary className="cursor-pointer font-semibold">{local}</summary>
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
                  [processes, live.size],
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
              {[...live].map(([pid, group]) => {
                const head =
                  group.find((i) => i.sameBoot !== false) ?? group[0];
                return (
                  <article
                    key={pid}
                    className="rounded-lg border border-border"
                  >
                    <details>
                      <summary className="cursor-pointer p-3">
                        <span className="font-semibold me-4">PID {pid}</span>
                        <span>
                          {records} · {group.length}
                        </span>
                        <span className="ms-4">
                          {formatManagedBytes(head.rssBytes)}
                        </span>
                        {head.startedAt && (
                          <span className="block text-xs text-muted-foreground">
                            {started} ·{' '}
                            {new Date(head.startedAt).toLocaleString(language)}
                          </span>
                        )}
                      </summary>
                      <ul className="divide-y divide-border px-3">
                        {group.map((item, index) => (
                          <li
                            key={`${item.id}-${index}`}
                            className="flex flex-wrap justify-between gap-2 py-2"
                          >
                            <span className="text-muted-foreground">
                              ID: <bdi className="font-mono">{item.id}</bdi>
                            </span>
                            <span>
                              {item.sameBoot === false ? `${previous} · ` : ''}
                              {item.state} · v{item.version}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  </article>
                );
              })}
              {Object.entries(inactive).map(
                ([label, group]) =>
                  !!group.length && (
                    <details key={label}>
                      <summary className="cursor-pointer font-medium">
                        {label} · {group.length}
                      </summary>
                      <ul className="divide-y divide-border">
                        {group.map((item, index) => (
                          <li
                            key={`${item.id}-${index}`}
                            className="flex flex-wrap justify-between gap-2 py-2"
                          >
                            <details className="w-full">
                              <summary className="cursor-pointer">
                                {Object.hasOwn(inactiveStates, item.state)
                                  ? inactiveStates[item.state]
                                  : item.state}
                                {item.startedAt &&
                                  ` · ${started} ${new Date(item.startedAt).toLocaleString(language)}`}
                              </summary>
                              <p className="mt-1 text-xs text-muted-foreground">
                                ID: <bdi>{item.id}</bdi> ·{' '}
                                {item.pid > 0 ? `PID ${item.pid} · ` : ''}v
                                {item.version}
                              </p>
                            </details>
                          </li>
                        ))}
                      </ul>
                    </details>
                  ),
              )}
            </>
          )}
        </details>
      </div>
    </section>
  );
}
