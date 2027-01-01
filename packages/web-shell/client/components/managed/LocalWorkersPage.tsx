/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ArrowLeftIcon, RefreshCwIcon, ServerIcon } from 'lucide-react';
import { useI18n, type WebShellLanguage } from '../../i18n';
import { isPlaceholderVersion } from '../client-version-mismatch';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  formatWorkerGatewayError,
  useComputeNodesMessages,
} from './compute-nodes/compute-nodes-messages';
import { withWorkerTimeout } from './compute-nodes/personal-worker-binding';
import {
  describeWorkerNodeVersion,
  formatPersonalWorkerNodeStateLabel,
  formatWorkerPlatform,
  resolvePersonalWorkerNodeState,
} from './compute-nodes/personal-worker-workspace-meta';
import { nodeStatusDotClass } from './compute-nodes/PersonalWorkerWorkspaceBadge';
import { WorkerResourceSummary } from './compute-nodes/PersonalWorkerResources';
import { useWorkerWorkspaceMessages } from './compute-nodes/worker-workspace-messages';
import {
  createWorkerGatewayClient,
  type ListNodesResult,
} from './compute-nodes/worker-gateway-client';
import {
  formatManagedBytes,
  useManagedLocalOps,
  type ManagedOpsRequester,
} from './managed-local-ops-diagnostics';

export const LocalWorkersContext = createContext<
  ManagedOpsRequester | undefined
>(undefined);

interface Labels {
  title: string;
  processes: string;
  records: string;
  started: string;
  history: string;
  local: string;
  empty: string;
  previous: string;
  mine: string;
  pending: string;
  unsupported: string;
  loading: string;
  loadFailed: string;
  states: Record<string, string>;
}

const labels: Record<WebShellLanguage, Labels> = {
  en: {
    title: 'Worker management',
    processes: 'Live processes shown',
    records: 'Runtime records',
    started: 'Started',
    history: 'History',
    local: 'Local Worker diagnostics',
    empty: 'No paired devices',
    previous: 'previous boot',
    mine: 'My Workers',
    pending: 'Pending starts',
    unsupported: 'Device management is not enabled on this server',
    loading: 'Loading devices…',
    loadFailed: 'Failed to load Worker devices',
    states: {
      INTENT: 'Waiting to start',
      LAUNCHING: 'Starting',
      REGISTERED: 'Not running',
      READY: 'Process exited',
      RETIRING: 'Stopping',
      RETIRED: 'Finished',
    } as Record<string, string>,
  },
  'zh-CN': {
    title: 'Worker 管理',
    processes: '运行中进程',
    records: '运行记录',
    started: '启动时间',
    history: '历史记录',
    local: '本机 Worker 诊断',
    empty: '暂无已配对的设备',
    previous: '上次启动',
    mine: '我的 Worker',
    pending: '待启动',
    unsupported: '当前服务端未开启设备管理',
    loading: '正在加载设备…',
    loadFailed: '加载 Worker 设备失败',
    states: {
      INTENT: '等待启动',
      LAUNCHING: '启动中',
      REGISTERED: '未在运行',
      READY: '进程已退出',
      RETIRING: '正在退出',
      RETIRED: '已结束',
    } as Record<string, string>,
  },
  'zh-TW': {
    title: 'Worker 管理',
    processes: '執行中程序',
    records: '執行記錄',
    started: '啟動時間',
    history: '歷史記錄',
    local: '本機 Worker 診斷',
    empty: '尚無已配對的裝置',
    previous: '上次啟動',
    mine: '我的 Worker',
    pending: '待啟動',
    unsupported: '目前伺服器未啟用裝置管理',
    loading: '正在載入裝置…',
    loadFailed: '載入 Worker 裝置失敗',
    states: {
      INTENT: '等待啟動',
      LAUNCHING: '啟動中',
      REGISTERED: '未在執行',
      READY: '程序已結束',
      RETIRING: '正在結束',
      RETIRED: '已結束',
    } as Record<string, string>,
  },
  ja: {
    title: 'ワーカー管理',
    processes: '表示中の稼働プロセス',
    records: '実行記録',
    started: '起動時刻',
    history: '履歴',
    local: 'ローカルワーカーの診断',
    empty: 'ペアリング済みの端末はありません',
    previous: '前回の起動',
    mine: 'マイワーカー',
    pending: '起動待ち',
    unsupported: 'このサーバーではデバイス管理が有効になっていません',
    loading: 'デバイスを読み込み中…',
    loadFailed: 'Worker デバイスの読み込みに失敗しました',
    states: {
      INTENT: '起動待ち',
      LAUNCHING: '起動中',
      REGISTERED: '未実行',
      READY: 'プロセス終了済み',
      RETIRING: '停止中',
      RETIRED: '終了済み',
    } as Record<string, string>,
  },
  ru: {
    title: 'Управление воркерами',
    processes: 'Активные процессы в списке',
    records: 'Записи',
    started: 'Запуск',
    history: 'История',
    local: 'Диагностика локальных воркеров',
    empty: 'Нет сопряжённых устройств',
    previous: 'Предыдущая загрузка',
    mine: 'Мои воркеры',
    pending: 'Ожидают запуска',
    unsupported: 'Управление устройствами не включено на этом сервере',
    loading: 'Загрузка устройств…',
    loadFailed: 'Не удалось загрузить устройства Worker',
    states: {
      INTENT: 'Ожидает запуска',
      LAUNCHING: 'Запускается',
      REGISTERED: 'Не запущено',
      READY: 'Процесс завершён',
      RETIRING: 'Останавливается',
      RETIRED: 'Завершено',
    } as Record<string, string>,
  },
  ar: {
    title: 'إدارة العمال',
    processes: 'العمليات النشطة المعروضة',
    records: 'السجلات',
    started: 'وقت البدء',
    history: 'السجل',
    local: 'تشخيص العمال المحليين',
    empty: 'لا توجد أجهزة مقترنة',
    previous: 'التشغيل السابق',
    mine: 'العمال لدي',
    pending: 'بانتظار التشغيل',
    unsupported: 'إدارة الأجهزة غير مفعّلة على هذا الخادم',
    loading: 'جارٍ تحميل الأجهزة…',
    loadFailed: 'فشل تحميل أجهزة Worker',
    states: {
      INTENT: 'بانتظار البدء',
      LAUNCHING: 'قيد البدء',
      REGISTERED: 'غير قيد التشغيل',
      READY: 'توقفت العملية',
      RETIRING: 'جارٍ الإيقاف',
      RETIRED: 'انتهت',
    },
  },
};

export function workerLabels(language: WebShellLanguage): Labels {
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
        <span className="truncate">{workerLabels(language).title}</span>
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
  const L = workerLabels(language);
  const computeCopy = useComputeNodesMessages();
  const workspaceCopy = useWorkerWorkspaceMessages();
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    requester: ManagedOpsRequester;
    revision: number;
    result?: ListNodesResult;
    error?: unknown;
  }>();
  const current = snapshot?.requester === requester ? snapshot : undefined;
  const nodes = current?.result?.nodes ?? [];
  const nodesLoading = current?.revision !== revision;
  useEffect(() => {
    const controller = new AbortController();
    setSnapshot((previous) =>
      previous?.requester === requester ? previous : undefined,
    );
    const client = createWorkerGatewayClient({ request: requester });
    void withWorkerTimeout(controller.signal, (signal) =>
      client.listNodes({ signal, includeRevoked: true }),
    ).then(
      (result) => {
        if (controller.signal.aborted) return;
        setSnapshot({ requester, revision, result });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setSnapshot((previous) => ({
          requester,
          revision,
          result: previous?.result,
          error,
        }));
      },
    );
    return () => controller.abort();
  }, [requester, revision]);
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    sectionRef.current?.focus({ preventScroll: true });
  }, []);
  const { status, refresh, loading, error, hidden } = useManagedLocalOps({
    enabled: true,
    requester,
  });
  const workers = loading ? undefined : status?.workers;
  const diagnosticsFailed =
    !loading &&
    Boolean(
      error ||
        hidden ||
        workers?.error ||
        (status && !Array.isArray(workers?.items)),
    );
  const items =
    !diagnosticsFailed && Array.isArray(workers?.items) ? workers.items : [];
  const live = new Map<number, typeof items>();
  const pendingItems: typeof items = [];
  const historyItems: typeof items = [];
  for (const item of items) {
    if (!item.alive) {
      if (item.state === 'INTENT' || item.state === 'LAUNCHING') {
        pendingItems.push(item);
      } else {
        historyItems.push(item);
      }
      continue;
    }
    const group = live.get(item.pid);
    if (group) group.push(item);
    else live.set(item.pid, [item]);
  }
  const formatRecordVersion = (version: number) =>
    version === 2
      ? t('managedLocalOps.workers.recordFormatCgroupV2')
      : t('managedLocalOps.workers.recordFormatV1', { version });
  const expectedClientVersion = [
    status?.runtime?.hostCliVersion,
    status?.runtime?.cliVersion,
  ].find((candidate) => !isPlaceholderVersion(candidate));
  const renderRecords = (group: typeof items, showPid: boolean) => (
    <ul className={`divide-y divide-border ${showPid ? 'px-3' : ''}`}>
      {group.map((item, index) => (
        <li
          key={`${item.id}-${index}`}
          className="flex flex-wrap justify-between gap-2 py-2"
        >
          {showPid ? (
            <>
              <span className="text-muted-foreground">
                ID: <bdi className="font-mono">{item.id}</bdi>
              </span>
              <span>
                {item.sameBoot === false ? `${L.previous} · ` : ''}
                {item.state} · {formatRecordVersion(item.version)}
              </span>
            </>
          ) : (
            <details className="w-full">
              <summary className="cursor-pointer">
                {L.states[item.state] ?? item.state}
                {item.startedAt &&
                  ` · ${L.started} ${new Date(item.startedAt).toLocaleString(language)}`}
              </summary>
              <p className="mt-1 text-xs text-muted-foreground">
                ID: <bdi>{item.id}</bdi> ·{' '}
                {item.pid > 0 ? `PID ${item.pid} · ` : ''}
                {formatRecordVersion(item.version)}
              </p>
            </details>
          )}
        </li>
      ))}
    </ul>
  );
  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      className="h-full min-h-0 w-full min-w-0 overflow-y-auto bg-background text-foreground focus:outline-none"
      aria-label={L.title}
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
          <h1 className="flex-1 text-lg font-semibold">{L.title}</h1>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (nodesLoading) return;
              setRevision((value) => value + 1);
              refresh();
            }}
            aria-disabled={nodesLoading}
          >
            <RefreshCwIcon />
            {t(
              nodesLoading
                ? 'managedLocalOps.refreshing'
                : 'managedLocalOps.refresh',
            )}
          </Button>
        </header>
        <div className="space-y-2">
          <h2 className="font-semibold">{L.mine}</h2>
          {nodes.length > 0 && (
            <ul className="divide-y divide-border rounded-lg border border-border px-4">
              {nodes.map((node) => {
                const state = resolvePersonalWorkerNodeState(node);
                const { versionLabel, outdated, tooltip, outdatedNotice } =
                  describeWorkerNodeVersion(
                    node,
                    expectedClientVersion,
                    workspaceCopy,
                    state === 'REVOKED',
                  );
                return (
                  <li key={node.nodeId} className="space-y-1 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <bdi className="font-medium">{node.displayName}</bdi>
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className={`size-2 rounded-full ${nodeStatusDotClass(state)}`}
                        />
                        {formatPersonalWorkerNodeStateLabel(
                          state,
                          workspaceCopy,
                        )}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground [&>span]:w-auto">
                      {node.platform && (
                        <bdi>{formatWorkerPlatform(node.platform)}</bdi>
                      )}
                      {versionLabel && (
                        <span
                          data-testid={`local-worker-node-version-${node.nodeId}`}
                          title={tooltip}
                          className="max-w-full font-mono tabular-nums [overflow-wrap:anywhere]"
                        >
                          <bdi dir="ltr">{versionLabel}</bdi>
                        </span>
                      )}
                      {outdated && (
                        <Badge
                          variant="outline"
                          data-testid={`local-worker-node-outdated-${node.nodeId}`}
                          title={tooltip}
                          className="max-w-full border-[color-mix(in_srgb,var(--warning-color)_45%,var(--border))] text-[var(--warning-color)]"
                        >
                          {workspaceCopy.versionOutdatedBadge}
                        </Badge>
                      )}
                      {state !== 'REVOKED' && (
                        <WorkerResourceSummary node={node} showRoot />
                      )}
                    </div>
                    {outdatedNotice && (
                      <p
                        data-testid={`local-worker-node-outdated-hint-${node.nodeId}`}
                        className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                      >
                        {outdatedNotice}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {nodesLoading && !nodes.length ? (
            <p role="status">{L.loading}</p>
          ) : current && 'error' in current ? (
            <p role="alert" className="text-destructive">
              {L.loadFailed} ·{' '}
              {current.error instanceof DOMException &&
              current.error.name === 'TimeoutError'
                ? computeCopy.errTimeout
                : formatWorkerGatewayError(
                    current.error,
                    computeCopy,
                    L.loadFailed,
                  )}
            </p>
          ) : current?.result?.supported === false ? (
            <p role="status">{L.unsupported}</p>
          ) : !nodes.length ? (
            <p role="status">{L.empty}</p>
          ) : null}
        </div>
        {diagnosticsFailed ? (
          <p role="alert" className="text-destructive">
            {t('managedLocalOps.loadFailed')}
          </p>
        ) : (
          <details className="space-y-4 border-t border-border pt-4">
            <summary className="cursor-pointer font-semibold">
              {L.local}
              {pendingItems.length > 0
                ? ` · ${L.pending} ${pendingItems.length}`
                : ''}
            </summary>
            {!workers ? (
              <p role="status">{t('managedLocalOps.refreshing')}</p>
            ) : (
              <>
                <dl className="grid grid-cols-3 gap-3 rounded-lg border border-border bg-muted/30 p-4">
                  {[
                    [L.processes, live.size],
                    [L.records, workers.total],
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
                          <h2 className="me-4 inline text-base font-semibold">
                            PID {pid}
                          </h2>
                          <span>
                            {L.records} · {group.length}
                          </span>
                          <span className="ms-4">
                            {formatManagedBytes(head.rssBytes)}
                          </span>
                          {head.startedAt && (
                            <span className="block text-xs text-muted-foreground">
                              {L.started} ·{' '}
                              {new Date(head.startedAt).toLocaleString(
                                language,
                              )}
                            </span>
                          )}
                        </summary>
                        {renderRecords(group, true)}
                      </details>
                    </article>
                  );
                })}
                {(
                  [
                    [L.pending, pendingItems],
                    [L.history, historyItems],
                  ] as const
                ).map(
                  ([label, group]) =>
                    !!group.length && (
                      <details key={label}>
                        <summary className="cursor-pointer font-medium">
                          {label} · {group.length}
                        </summary>
                        {renderRecords(group, false)}
                      </details>
                    ),
                )}
              </>
            )}
          </details>
        )}
      </div>
    </section>
  );
}
