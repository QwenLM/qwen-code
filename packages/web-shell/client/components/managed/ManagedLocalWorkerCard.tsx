/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';

interface WorkerStatus {
  paired: boolean;
  running: boolean;
  enabled: boolean;
  serverUrl?: string;
  gatewayState?:
    | 'connecting'
    | 'online'
    | 'reconnecting'
    | 'offline'
    | 'unknown';
  lastGatewayAckAt?: number;
  allowedRoots?: string[];
  allowShell?: boolean;
}

type PairDraft = Pick<WorkerStatus, 'serverUrl' | 'allowedRoots'>;
const path = '/managed/local/worker';
const ackLifetimeMs = 45_000;

function gatewayLabel(
  { running, gatewayState, lastGatewayAckAt }: WorkerStatus,
  zh: boolean,
) {
  if (gatewayState === 'offline') return zh ? '网关离线' : 'Gateway offline';
  if (running && gatewayState === 'connecting')
    return zh ? '正在连接网关' : 'Connecting to gateway';
  if (running && gatewayState === 'reconnecting')
    return zh ? '正在重连网关' : 'Reconnecting to gateway';
  if (
    running &&
    gatewayState === 'online' &&
    typeof lastGatewayAckAt === 'number'
  ) {
    const age = Date.now() - lastGatewayAckAt;
    if (age >= 0 && age < ackLifetimeMs)
      return zh ? '网关在线' : 'Gateway online';
  }
  return zh ? '网关连接未确认' : 'Gateway connection unverified';
}

export function ManagedLocalWorkerCard({
  request,
}: {
  request: (path: string, init?: RequestInit) => Promise<Response>;
}) {
  const { language, t } = useI18n();
  const zh = language.startsWith('zh');
  const [status, setStatus] = useState<WorkerStatus>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();
  const [draft, setDraft] = useState<PairDraft>();
  const sharingNotice = zh
    ? '本地与远端共享目录时，不保证并发写入隔离。建议使用独立的 worktree。'
    : 'Concurrent local and remote writes to shared directories are not isolated. Use separate worktrees.';

  const run = useCallback(
    async (
      action?: 'pair' | 'start' | 'stop' | 'disconnect',
      body = {},
      {
        signal,
        rePair,
        poll,
      }: { signal?: AbortSignal; rePair?: PairDraft; poll?: boolean } = {},
    ) => {
      if (!poll) {
        setBusy(true);
        setError(undefined);
      }
      try {
        const response = await request(action ? `${path}/${action}` : path, {
          mode: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal,
          ...(action
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              }
            : { method: 'GET' }),
        });
        if (!action && response.status === 404) {
          if (!signal?.aborted) setStatus(undefined);
          return;
        }
        if (!response.ok) {
          if (action === 'pair' && response.status === 400) {
            const failure = await response.json().catch(() => null);
            if (failure?.error === 'invalid_worker_pairing') {
              setError(
                zh
                  ? '配对参数无效。请使用 HTTPS 网关根地址（仅回环地址可用 HTTP），检查目录是否存在且不涉及主目录整体或私有数据。'
                  : 'Invalid pairing input. Use an HTTPS origin (HTTP only on loopback). Check that directories exist and exclude the entire home and private data.',
              );
              return;
            }
          }
          throw new Error();
        }
        const next: WorkerStatus = await response.json();
        if (
          typeof next.paired !== 'boolean' ||
          typeof next.running !== 'boolean' ||
          typeof next.enabled !== 'boolean'
        )
          throw new Error();
        if (!signal?.aborted) {
          if (
            next.lastGatewayAckAt !== undefined &&
            next.lastGatewayAckAt > Date.now()
          )
            delete next.lastGatewayAckAt;
          setStatus(next);
          if (action === 'disconnect' || next.paired)
            setDraft(next.paired ? undefined : rePair);
        }
      } catch {
        if (signal?.aborted) return;
        setStatus(
          (current) => current && { ...current, gatewayState: 'unknown' },
        );
        if (!poll)
          setError(
            action === 'pair'
              ? zh
                ? '配对操作失败。请刷新确认状态，检查网关和目录权限，仍未配对时使用新令牌重试。'
                : 'Pairing failed. Refresh to check status, verify gateway access and directory permissions, then retry with a fresh token if still unpaired.'
              : zh
                ? '操作失败，请检查本机服务并刷新状态。'
                : 'Request failed. Check the local service and refresh status.',
          );
      } finally {
        if (!poll && !signal?.aborted) setBusy(false);
      }
    },
    [request, zh],
  );

  useEffect(() => {
    const controller = new AbortController();
    void run(undefined, {}, { signal: controller.signal });
    return () => controller.abort();
  }, [run]);

  useEffect(() => {
    if (busy || !status?.running) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void run(undefined, {}, { signal: controller.signal, poll: true });
    }, 5_000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [busy, run, status]);

  useEffect(() => {
    const ack = status?.lastGatewayAckAt;
    if (
      !status?.running ||
      status.gatewayState !== 'online' ||
      typeof ack !== 'number'
    )
      return;
    const remaining = ack + ackLifetimeMs - Date.now();
    if (remaining > ackLifetimeMs) return;
    const timer = window.setTimeout(
      () => {
        setStatus((current) =>
          current === status
            ? { ...current, gatewayState: 'unknown' }
            : current,
        );
      },
      Math.max(0, remaining),
    );
    return () => window.clearTimeout(timer);
  }, [status]);

  function pair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const allowedRoots = String(data.get('roots'))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const token = String(data.get('token')).trim();
    if (!token) {
      setError(
        zh ? '请输入一次性注册令牌。' : 'Enter a one-time enrollment token.',
      );
      return;
    }
    if (
      allowedRoots.length > 32 ||
      !allowedRoots.length ||
      allowedRoots.some((root) => !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(root))
    ) {
      setError(
        zh
          ? '请填写 1–32 个授权目录，每行一个绝对路径。'
          : 'Enter 1–32 directories, one absolute path per line.',
      );
      return;
    }
    form.querySelector<HTMLInputElement>('[name="token"]')!.value = '';
    void run('pair', {
      serverUrl: String(data.get('serverUrl')).trim(),
      token,
      allowedRoots,
      allowShell: data.has('shell'),
    });
  }

  if (!status && !busy && !error) return null;
  const title = zh ? '本机个人 Worker' : 'Personal Worker on this machine';
  return (
    <section
      aria-label={title}
      aria-busy={busy}
      className="grid min-w-0 gap-2 rounded-lg border border-border p-3 text-sm [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{title}</strong>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => void run()}
        >
          {busy ? t('managedLocalOps.loading') : t('managedLocalOps.refresh')}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {status?.paired ? (
        <>
          <p>{status.serverUrl}</p>
          <p role="status">
            {status.running
              ? zh
                ? '进程运行中'
                : 'Process running'
              : zh
                ? '进程已停止'
                : 'Process stopped'}{' '}
            ·{' '}
            {status.enabled
              ? zh
                ? '自动启动已开启'
                : 'Auto-start on'
              : zh
                ? '自动启动已关闭'
                : 'Auto-start off'}{' '}
            · {gatewayLabel(status, zh)}
            {status.enabled && !status.running && (
              <span className="block">
                {zh
                  ? '进程已退出，请点击“启动”手动恢复。'
                  : 'Process exited. Select Start to resume manually.'}
              </span>
            )}
          </p>
          <p>{zh ? '可读写目录' : 'Read/write directories'}: </p>
          <ul className="grid min-w-0 gap-1">
            {status.allowedRoots?.map((root) => (
              <li key={root}>
                <code>{root}</code>
              </li>
            ))}
          </ul>
          <p>
            Shell:{' '}
            {status.allowShell
              ? zh
                ? '允许'
                : 'allowed'
              : zh
                ? '禁止'
                : 'denied'}
          </p>
          <p>{sharingNotice}</p>
          <p className="text-muted-foreground">
            {zh
              ? '启动会开启自动启动，停止会关闭自动启动。断开仅删除本机凭据，不注销远端节点。重新配对需要新令牌。'
              : 'Start enables auto-start; Stop disables it. Disconnect removes local credentials, not the remote registration. Pairing again requires a fresh token.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={busy || status.running}
              onClick={() => void run('start')}
            >
              {zh ? '启动' : 'Start'}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy || (!status.running && !status.enabled)}
              onClick={() => void run('stop')}
            >
              {zh ? '停止' : 'Stop'}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    zh
                      ? '停止进程并删除本机凭据？远端节点将保留。'
                      : 'Stop the process and remove local credentials? The remote registration will remain.',
                  )
                )
                  void run('disconnect');
              }}
            >
              {zh ? '断开本机' : 'Disconnect locally'}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    zh
                      ? '先停止进程并删除本机凭据，再填写新令牌。原配对无法恢复，远端节点将保留。继续？'
                      : 'Stop and delete local credentials before entering a fresh token? This cannot be undone. The remote registration will remain.',
                  )
                ) {
                  const { serverUrl, allowedRoots } = status;
                  void run(
                    'disconnect',
                    {},
                    { rePair: { serverUrl, allowedRoots } },
                  );
                }
              }}
            >
              {zh ? '重新配对' : 'Pair again'}
            </Button>
          </div>
        </>
      ) : (
        status && (
          <details open={draft ? true : undefined}>
            <summary className="cursor-pointer">
              {zh
                ? '配对本机（不会自动启动）'
                : 'Pair this machine (does not start the Worker)'}
            </summary>
            <form onSubmit={pair} autoComplete="off">
              <fieldset disabled={busy} className="mt-2 grid min-w-0 gap-2">
                <p>
                  {zh
                    ? '仅配对可信网关。远端任务可读写授权目录。允许 Shell 可用本机账户执行命令，访问范围可能超出授权目录。'
                    : 'Only pair with a trusted gateway. Remote tasks can read and write the granted directories. Shell commands run as your local user and may access files outside those directories.'}
                </p>
                <p>{sharingNotice}</p>
                <label>
                  {zh ? '网关地址' : 'Gateway URL'}
                  <Input
                    required
                    type="url"
                    name="serverUrl"
                    defaultValue={draft?.serverUrl}
                  />
                </label>
                <label>
                  {zh ? '一次性注册令牌' : 'One-time enrollment token'}
                  <Input
                    required
                    type="password"
                    autoComplete="new-password"
                    name="token"
                  />
                </label>
                <label>
                  {zh
                    ? '授权目录（每行一个绝对路径）'
                    : 'Allowed directories (one absolute path per line)'}
                  <Textarea
                    required
                    name="roots"
                    defaultValue={draft?.allowedRoots?.join('\n')}
                  />
                  <span className="text-muted-foreground">
                    {zh
                      ? '最多 32 个已存在的项目目录。不要授权整个主目录、.qwen 或本机服务数据目录。'
                      : 'Up to 32 existing project directories. Exclude the entire home, .qwen and local service data.'}
                  </span>
                </label>
                <label>
                  <input type="checkbox" name="shell" />{' '}
                  {zh ? '允许执行 Shell 命令' : 'Allow Shell commands'}
                </label>
                <Button type="submit" className="justify-self-start">
                  {zh ? '配对' : 'Pair'}
                </Button>
              </fieldset>
            </form>
          </details>
        )
      )}
    </section>
  );
}
