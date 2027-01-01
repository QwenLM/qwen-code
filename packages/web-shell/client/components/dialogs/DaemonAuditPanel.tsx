/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  type AuditAlert,
  DaemonAuditAlerts,
  isLocalAuditTarget,
} from '../DaemonAuditAlerts';
import { createDaemonRestRequest } from '../../daemon/rest-request.js';
import { isAuditUnavailableStatus } from '../../config/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Input } from '../ui/input';
import styles from './DaemonStatusDialog.module.css';

interface AuditSnapshot {
  records: Array<{
    timestamp: string;
    sourceIp?: string;
    method: string;
    route: string;
    status?: number;
    auth?: string;
    transport: string;
    outcome: string;
    durationMs: number;
    remote: boolean;
  }>;
  droppedRecords: number;
  alerts?: AuditAlert[];
  active?: Array<{
    sourceIp: string;
    transport: 'sse' | 'websocket';
    startedAt: string;
    remote: boolean;
  }>;
}

function AuditOverview({ records, active }: AuditSnapshot) {
  const { t, language } = useI18n();
  const sources = new Map<
    string,
    {
      first: string;
      last: string;
      requests: number;
      failures: number;
      sse: number;
      ws: number;
    }
  >();
  function source(ip: string) {
    let row = sources.get(ip);
    if (!row) {
      row = { first: '', last: '', requests: 0, failures: 0, sse: 0, ws: 0 };
      sources.set(ip, row);
    }
    return row;
  }
  const remoteIps = new Set<string>();
  let sse = 0;
  for (const connection of active ?? []) {
    const row = source(connection.sourceIp);
    if (connection.remote) remoteIps.add(connection.sourceIp);
    if (connection.transport === 'sse') {
      row.sse++;
      sse++;
    } else row.ws++;
  }
  for (const record of records) {
    if (!record.sourceIp) continue;
    const row = source(record.sourceIp);
    row.last ||= record.timestamp;
    row.first = record.timestamp;
    if (record.transport === 'websocket' && record.outcome === 'closed')
      continue;
    row.requests++;
    if (record.auth === 'rejected') row.failures++;
  }
  const time = (timestamp: string) =>
    timestamp ? new Date(timestamp).toLocaleString(language) : '—';
  return (
    <details className="my-2 text-xs">
      <summary className="cursor-pointer">
        {t('daemon.audit.sources')} ({sources.size}) ·{' '}
        {t('daemon.audit.allRecords')}
        {active &&
          ` · ${t('daemon.audit.online')}: ${remoteIps.size} · SSE: ${sse} · WS: ${active.length - sse}`}
      </summary>
      <div className="max-h-48 overflow-auto">
        <table className="w-full whitespace-nowrap text-start [&_th]:text-start [&_td]:pe-3 [&_th]:pe-3">
          <thead>
            <tr>
              <th>IP</th>
              {active && (
                <>
                  <th>SSE</th>
                  <th>WS</th>
                </>
              )}
              <th>{t('daemon.audit.first')}</th>
              <th>{t('daemon.audit.last')}</th>
              <th>{t('daemon.audit.requests')}</th>
              <th>{t('daemon.audit.failedAuth')}</th>
            </tr>
          </thead>
          <tbody>
            {Array.from(sources, ([ip, row]) => (
              <tr key={ip}>
                <td>
                  <bdi dir="ltr">{ip}</bdi>
                </td>
                {active && (
                  <>
                    <td>{row.sse}</td>
                    <td>{row.ws}</td>
                  </>
                )}
                <td>{time(row.first)}</td>
                <td>{time(row.last)}</td>
                <td>{row.requests}</td>
                <td>{row.failures}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

const PAGE_SIZE = 10;

type AuditRequest = (path: string, init?: RequestInit) => Promise<Response>;

export function DaemonAuditPanel(
  props: { baseUrl?: string; request?: AuditRequest } = {},
) {
  if (props.request) {
    return (
      <DaemonAuditPanelSection
        baseUrl={props.baseUrl ?? window.location.origin}
        request={props.request}
      />
    );
  }
  return <DaemonAuditPanelWithWorkspace />;
}

function DaemonAuditPanelWithWorkspace() {
  const workspace = useWorkspace();
  return (
    <DaemonAuditPanelSection
      baseUrl={workspace.baseUrl}
      token={workspace.token}
      client={workspace.client}
    />
  );
}

function DaemonAuditPanelSection({
  baseUrl,
  token,
  client,
  request,
}: {
  baseUrl: string;
  token?: string;
  client?: ReturnType<typeof useWorkspace>['client'];
  request?: AuditRequest;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  if (!isLocalAuditTarget(baseUrl)) return null;
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <section className={styles.collapsibleSection}>
      <button
        type="button"
        className={styles.collapsibleHeader}
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        onClick={() => setExpanded(!expanded)}
      >
        <span className={styles.collapsibleTitle}>
          <Chevron size={14} aria-hidden="true" />
          {t('daemon.audit.title')}
        </span>
      </button>
      {expanded && (
        <AuditRecords
          id={panelId}
          baseUrl={baseUrl}
          token={token}
          client={client}
          request={request}
        />
      )}
    </section>
  );
}

type AuditStatus = 'loading' | 'ready' | 'failed' | 'forbidden' | 'disabled';

function AuditRecords({
  id,
  baseUrl,
  token,
  client,
  request: injectedRequest,
}: {
  id: string;
  baseUrl: string;
  token?: string;
  client?: ReturnType<typeof useWorkspace>['client'];
  request?: AuditRequest;
}) {
  const { t, language } = useI18n();
  const [data, setData] = useState<AuditSnapshot>();
  const [status, setStatus] = useState<AuditStatus>('loading');
  const [refreshing, setRefreshing] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const [ip, setIp] = useState('');
  const [remote, setRemote] = useState(false);
  const [rejected, setRejected] = useState(false);
  const [page, setPage] = useState(0);
  const lastTarget = useRef<
    | {
        baseUrl: string;
        token?: string;
        client?: unknown;
      }
    | undefined
  >(undefined);

  useEffect(() => {
    const targetChanged =
      !lastTarget.current ||
      lastTarget.current.baseUrl !== baseUrl ||
      lastTarget.current.token !== token ||
      lastTarget.current.client !== client;
    lastTarget.current = { baseUrl, token, client };
    if (targetChanged) {
      setData(undefined);
      setFetchedAt(undefined);
      setStatus('loading');
      setPage(0);
    }
    setRefreshing(true);
    const controller = new AbortController();
    const { signal } = controller;
    const request =
      injectedRequest ?? createDaemonRestRequest(baseUrl, token, client);
    void (async () => {
      try {
        const response = await request('/daemon/audit', {
          signal,
          cache: 'no-store',
        });
        if (signal.aborted) return;
        if (!response.ok) {
          setStatus(
            !isAuditUnavailableStatus(response.status)
              ? 'failed'
              : response.status === 403
                ? 'forbidden'
                : 'disabled',
          );
          return;
        }
        const payload: AuditSnapshot = await response.json();
        if (signal.aborted) return;
        if (!Array.isArray(payload.records)) {
          setStatus('failed');
          return;
        }
        setData(payload);
        setStatus('ready');
        setFetchedAt(new Date().toISOString());
      } catch {
        if (!signal.aborted) setStatus('failed');
      } finally {
        if (!signal.aborted) setRefreshing(false);
      }
    })();
    return () => controller.abort();
  }, [baseUrl, token, client, injectedRequest, refresh]);

  const query = ip.trim().toLowerCase();
  const rows =
    data?.records.filter(
      (row) =>
        (!query || row.sourceIp?.toLowerCase().includes(query)) &&
        (!remote || row.remote) &&
        (!rejected || row.auth === 'rejected'),
    ) ?? [];
  const pages = Math.ceil(rows.length / PAGE_SIZE);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const statusMessage =
    status === 'forbidden'
      ? 'daemon.audit.forbidden'
      : status === 'disabled'
        ? 'daemon.audit.disabled'
        : status === 'failed'
          ? 'daemon.audit.failed'
          : status === 'loading'
            ? 'common.loading'
            : undefined;
  return (
    <div id={id} className={styles.collapsibleBody}>
      <DaemonAuditAlerts alerts={data?.alerts} />
      <p className="text-xs text-muted-foreground">
        {t('daemon.audit.hint')}{' '}
        {data &&
          data.droppedRecords > 0 &&
          `${t('daemon.audit.dropped')}: ${data.droppedRecords}`}{' '}
        {fetchedAt && (
          <span>
            · {t('daemon.audit.snapshotAt')}{' '}
            {new Date(fetchedAt).toLocaleString(language)}
          </span>
        )}
      </p>
      {data && <AuditOverview {...data} />}
      <div className="my-2 flex flex-wrap items-center gap-3 text-xs">
        <Input
          type="search"
          className="h-7 w-40"
          aria-label={t('daemon.audit.ip')}
          placeholder={t('daemon.audit.ip')}
          value={ip}
          onChange={(e) => {
            setIp(e.target.value);
            setPage(0);
          }}
        />
        <label className="flex items-center gap-1">
          <Checkbox
            checked={remote}
            onCheckedChange={(v) => {
              setRemote(v === true);
              setPage(0);
            }}
          />
          {t('daemon.audit.remote')}
        </label>
        <label className="flex items-center gap-1">
          <Checkbox
            checked={rejected}
            onCheckedChange={(v) => {
              setRejected(v === true);
              setPage(0);
            }}
          />
          {t('daemon.audit.rejected')}
        </label>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={refreshing || (!data && status === 'loading')}
          onClick={() => setRefresh(refresh + 1)}
        >
          {t('common.refresh')}
        </Button>
      </div>
      {statusMessage && (
        <div role="status" className="text-xs">
          {t(statusMessage)}
        </div>
      )}
      {data &&
        (rows.length ? (
          <ol className="divide-y divide-border text-xs">
            {rows
              .slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
              .map((row, i) => (
                <li
                  key={i}
                  className="flex flex-wrap items-baseline gap-x-3 py-1.5"
                >
                  <time dateTime={row.timestamp}>
                    {new Date(row.timestamp).toLocaleString(language)}
                  </time>
                  <bdi dir="ltr" className="font-mono break-all">
                    {row.sourceIp ?? '—'}
                  </bdi>
                  <bdi dir="ltr" className="flex-1 font-mono break-all">
                    {row.method} {row.route}
                  </bdi>
                  <bdi
                    dir="ltr"
                    className={
                      row.auth === 'rejected'
                        ? 'text-destructive'
                        : 'text-muted-foreground'
                    }
                  >
                    {row.transport} · {row.status ?? '—'} · {row.outcome} ·{' '}
                    {row.auth ?? '—'} · {row.durationMs} ms
                  </bdi>
                </li>
              ))}
          </ol>
        ) : (
          <div role="status" className="text-xs">
            {t('common.noResults')}
          </div>
        ))}
      {data && pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!currentPage}
            onClick={() => setPage(currentPage - 1)}
          >
            {t('daemon.audit.previousPage')}
          </Button>
          <bdi dir="ltr">
            {currentPage + 1} / {pages}
          </bdi>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={currentPage + 1 >= pages}
            onClick={() => setPage(currentPage + 1)}
          >
            {t('daemon.audit.nextPage')}
          </Button>
        </div>
      )}
    </div>
  );
}
