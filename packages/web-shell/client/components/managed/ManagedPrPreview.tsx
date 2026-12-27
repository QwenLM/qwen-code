import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import { DialogShell } from '../dialogs/DialogShell';
import { Button } from '../ui/button';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { components } from './generated/managed-agent-api';

type Preview = components['schemas']['WebShellPrPreview'];
type Row = components['schemas']['WebShellPrPreviewRow'];
type Props = {
  api: NonNullable<NonNullable<ManagedAgentProvider['githubPrs']>['preview']>;
  workspaceId: string;
  cwdRelative: string;
  clientId: string;
  modalRestoreFocusRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onOpenFull: () => void;
};
const labels = {
  passing: 'githubPrs.checksPassing',
  failing: 'githubPrs.checksFailing',
  pending: 'githubPrs.checksPending',
  none: 'managed.prPreviewNone',
} as const;

function validRows(data: Preview) {
  if (
    data.kind !== 'preview' ||
    data.version !== 1 ||
    typeof data.previewId !== 'string' ||
    !data.previewId ||
    !Number.isSafeInteger(data.observedAt) ||
    typeof data.hasMore !== 'boolean' ||
    !Array.isArray(data.rows) ||
    data.rows.length > 30 ||
    (data.hasMore && data.rows.length !== 30)
  )
    return false;
  const seen = new Set<number>();
  let repo: string | undefined;
  for (const row of data.rows) {
    if (
      !Number.isSafeInteger(row.number) ||
      row.number <= 0 ||
      seen.has(row.number) ||
      typeof row.url !== 'string' ||
      typeof row.headSha !== 'string' ||
      !/^[a-f0-9]{40}$/.test(row.headSha) ||
      typeof row.title !== 'string' ||
      (row.author !== null && typeof row.author !== 'string') ||
      typeof row.isDraft !== 'boolean' ||
      !Number.isSafeInteger(row.updatedAt)
    )
      return false;
    const match =
      /^https:\/\/github\.com\/([\w-]+\/(?!\.{1,2}\/)[\w.-]+)\/pull\/([1-9]\d*)$/.exec(
        row.url,
      );
    if (
      !match ||
      match[2] !== String(row.number) ||
      (repo && repo !== match[1])
    )
      return false;
    repo = match[1];
    seen.add(row.number);
    if (
      row.ci.state === 'unconfirmed'
        ? 'value' in row.ci
        : row.ci.state !== 'confirmed' || row.ci.value !== 'none'
    )
      return false;
  }
  return true;
}

export function ManagedPrPreview(props: Props) {
  const [revision, setRevision] = useState(0);
  const refresh = useRef<HTMLButtonElement>(null);
  const { t } = useI18n();
  return (
    <DialogShell
      title={t('managed.prPreview')}
      size="lg"
      onClose={props.onClose}
      modalRestoreFocusRef={props.modalRestoreFocusRef}
    >
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <Button
          ref={refresh}
          variant="outline"
          size="sm"
          onClick={() => setRevision((n) => n + 1)}
        >
          {t('common.refresh')}
        </Button>
        <Button variant="ghost" size="sm" onClick={props.onOpenFull}>
          {t('managed.prPreviewFull')}
        </Button>
      </div>
      <PreviewBody
        refresh={refresh}
        key={JSON.stringify([
          props.workspaceId,
          props.cwdRelative,
          props.clientId,
          revision,
        ])}
        {...props}
      />
    </DialogShell>
  );
}

function PreviewBody({
  api,
  workspaceId,
  cwdRelative,
  clientId,
  refresh,
}: Props & { refresh: React.RefObject<HTMLButtonElement | null> }) {
  const body = useRef<HTMLDivElement>(null);
  const { t } = useI18n();
  const [data, setData] = useState<Preview>();
  const [error, setError] = useState<
    'managed.prPreviewExpired' | 'managed.prPreviewError'
  >();
  const [draft, setDraft] = useState(false);
  const [hidden, setHidden] = useState(document.hidden);
  const [loading, setLoading] = useState<number>();
  const [retry, setRetry] = useState<number[]>([]);
  const [times, setTimes] = useState<Record<number, number>>({});
  const load = useRef<(row: Row) => void>(() => {});
  const restoreFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (hidden || !restoreFocus.current) return;
    const key = restoreFocus.current;
    restoreFocus.current = null;
    const fallback = refresh.current;
    if (
      fallback &&
      (getShadowAwareActiveElement(fallback) === fallback ||
        isFocusUnclaimed(fallback.getRootNode()))
    ) {
      const target = body.current?.querySelector<HTMLElement>(
        `[data-preview-focus="${key}"]`,
      );
      (target ?? fallback).focus();
    }
  }, [hidden, refresh]);
  useEffect(() => {
    const abort = new AbortController();
    const request = { version: 1 as const, workspaceId, cwdRelative, clientId };
    const start = performance.now(),
      wall = Date.now();
    let deadline = 60000,
      busy = false;
    let timer: ReturnType<typeof setTimeout>;
    let nextDeadline: number;
    let detailToken = 0,
      nextRow: number | undefined,
      detailController: AbortController | undefined;
    const elapsed = () =>
      Math.max(performance.now() - start, Date.now() - wall);
    const clear = (expired = false) => {
      detailToken += 1;
      detailController?.abort();
      detailController = undefined;
      if (body.current?.matches(':focus-within')) refresh.current?.focus();
      abort.abort();
      clearTimeout(timer);
      setData(undefined);
      setError(expired ? 'managed.prPreviewExpired' : 'managed.prPreviewError');
      setLoading(undefined);
      setTimes({});
      setRetry([]);
      load.current = () => {};
    };
    const schedule = (end: number, rowNumber?: number) => {
      nextRow = rowNumber;
      nextDeadline = Math.min(deadline, end);
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          if (nextDeadline >= deadline || nextRow === undefined) {
            clear(nextDeadline === deadline);
          } else {
            detailTimeout(nextRow);
          }
        },
        Math.ceil(nextDeadline - elapsed()),
      );
    };
    const rowRetry = (number: number) => {
      setRetry((old) => (old.includes(number) ? old : [...old, number]));
      schedule(deadline);
    };
    const detailTimeout = (number: number) => {
      detailToken += 1;
      detailController?.abort();
      detailController = undefined;
      busy = false;
      setLoading(undefined);
      rowRetry(number);
    };
    const checkTime = () => {
      if (abort.signal.aborted) return false;
      const now = elapsed();
      const expired = now >= deadline || Date.now() < wall;
      if (expired) {
        clear(true);
        return false;
      }
      if (now >= nextDeadline) {
        if (nextDeadline < deadline && nextRow !== undefined)
          detailTimeout(nextRow);
        else clear(false);
        return false;
      }
      return true;
    };
    const visibility = () => {
      if (document.hidden) {
        const active = getShadowAwareActiveElement(body.current);
        if (active && body.current?.contains(active)) {
          restoreFocus.current = active.getAttribute('data-preview-focus');
          refresh.current?.focus({ preventScroll: true });
        }
      }
      checkTime();
      setHidden(document.hidden);
    };
    const remaining = (ms: number, sent: number) => {
      if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 60000)
        throw new Error('Invalid preview lifetime');
      deadline = Math.min(deadline, sent + ms);
      if (!checkTime()) return false;
      schedule(deadline);
      return true;
    };
    const fail = () => {
      if (!abort.signal.aborted) clear();
    };
    setData(undefined);
    setError(undefined);
    setLoading(undefined);
    setRetry([]);
    setTimes({});
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('focus', visibility);
    schedule(30_000);
    void api
      .list(request, abort.signal)
      .then((page) => {
        if (!checkTime()) return;
        if (!validRows(page)) throw new Error('Invalid PR preview');
        if (!remaining(page.remainingMs, 0)) return;
        setData({
          ...page,
          rows: [...page.rows].sort(
            (a, b) =>
              Math.floor(b.updatedAt / 1000) - Math.floor(a.updatedAt / 1000),
          ),
        });
        load.current = async ({ number, headSha }) => {
          if (busy || !checkTime() || document.hidden) return;
          busy = true;
          const token = ++detailToken;
          const controller = new AbortController();
          detailController = controller;
          const onAbort = () => controller.abort();
          abort.signal.addEventListener('abort', onAbort, { once: true });
          setLoading(number);
          const sent = elapsed();
          schedule(sent + 30_000, number);
          try {
            const result = await api.checks(
              { ...request, previewId: page.previewId, number, headSha },
              controller.signal,
            );
            if (token !== detailToken || abort.signal.aborted) return;
            if (!checkTime()) return;
            if (
              result.version !== 1 ||
              result.previewId !== page.previewId ||
              result.number !== number ||
              result.headSha !== headSha
            )
              return clear();
            if (
              !Number.isSafeInteger(result.remainingMs) ||
              result.remainingMs <= 0 ||
              result.remainingMs > 60000
            )
              return clear();
            if (!remaining(result.remainingMs, sent)) return;
            if (
              result.kind === 'previewUnavailable' &&
              result.reason === 'incomplete'
            ) {
              schedule(deadline);
              setRetry((old) =>
                old.includes(number) ? old : [...old, number],
              );
              return;
            }
            if (
              result.kind !== 'previewChecks' ||
              !Number.isSafeInteger(result.observedAt) ||
              result.ci.state !== 'confirmed' ||
              typeof result.ci.value !== 'string' ||
              !Object.hasOwn(labels, result.ci.value)
            )
              return clear();
            setData(
              (old) =>
                old && {
                  ...old,
                  rows: old.rows.map((row) =>
                    row.number === number ? { ...row, ci: result.ci } : row,
                  ),
                },
            );
            setTimes((old) => ({ ...old, [number]: result.observedAt }));
          } catch {
            if (token === detailToken && !abort.signal.aborted && checkTime())
              rowRetry(number);
          } finally {
            abort.signal.removeEventListener('abort', onAbort);
            if (token === detailToken) {
              busy = false;
              detailController = undefined;
              if (!abort.signal.aborted) setLoading(undefined);
            }
          }
        };
      })
      .catch(fail);
    return () => {
      abort.abort();
      clearTimeout(timer);
      load.current = () => {};
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('focus', visibility);
    };
  }, [api, workspaceId, cwdRelative, clientId, refresh]);
  if (hidden) return null;
  if (error)
    return (
      <p className="p-4" role="alert">
        {t(error)}
      </p>
    );
  if (!data)
    return (
      <p className="p-4" role="status">
        {t('managed.loading')}
      </p>
    );
  const rows = draft ? data.rows.filter((r) => r.isDraft) : data.rows;
  return (
    <div ref={body} className="min-h-0 overflow-y-auto px-4 pb-4 text-sm">
      <div className="flex flex-wrap items-center gap-2 py-2">
        <Button
          size="sm"
          variant="outline"
          data-preview-focus="filter"
          aria-pressed={draft}
          onClick={() => setDraft(!draft)}
        >
          {t(draft ? 'managed.prPreviewDraft' : 'managed.prPreviewAll')} ·{' '}
          {rows.length}
        </Button>
        <span role="status">
          {t('managed.prPreviewCoverage')}{' '}
          {rows.filter((r) => r.ci.state === 'confirmed').length}/{rows.length}
        </span>
        <time className="text-muted-foreground">
          {new Date(data.observedAt).toLocaleTimeString()}
        </time>
      </div>
      <p className="pb-2 text-xs text-muted-foreground">
        {t(data.hasMore ? 'managed.prPreviewLimit' : 'managed.prPreviewNotice')}
      </p>
      {!rows.length && <p role="status">{t('managed.prPreviewEmpty')}</p>}
      <ul>
        {rows.map((row) => {
          const confirmed = row.ci.state === 'confirmed';
          const status =
            row.ci.state === 'confirmed'
              ? t(labels[row.ci.value])
              : loading === row.number
                ? t('managed.loading')
                : retry.includes(row.number)
                  ? t('managed.prPreviewRetry')
                  : t('managed.prPreviewLoad');
          return (
            <li
              key={row.number}
              className="flex flex-wrap items-center justify-between gap-2 border-t py-3"
            >
              <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
                <a
                  data-preview-focus={`link-${row.number}`}
                  href={row.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium hover:underline"
                >
                  #{row.number} {row.title}
                </a>
                <p className="text-xs text-muted-foreground">
                  {[
                    row.author,
                    row.isDraft ? t('managed.prPreviewDraft') : null,
                    times[row.number]
                      ? new Date(times[row.number]).toLocaleTimeString()
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                {!confirmed &&
                  retry.includes(row.number) &&
                  loading !== row.number && (
                    <p role="status" className="text-xs text-muted-foreground">
                      {t('managed.prPreviewUnavailable')}
                    </p>
                  )}
              </div>
              <Button
                size="sm"
                variant="outline"
                data-preview-focus={`ci-${row.number}`}
                aria-disabled={confirmed || loading !== undefined}
                aria-label={`${status} #${row.number}`}
                onClick={() => {
                  if (!confirmed) load.current(row);
                }}
              >
                {status}
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
