import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import { DialogShell } from '../dialogs/DialogShell';
import { Button } from '../ui/button';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { components } from './generated/managed-agent-api';

type Preview = components['schemas']['WebShellPrPreview'];
type Row = components['schemas']['WebShellPrPreviewRow'];
type PreviewRow = Omit<Row, 'ci'> & {
  ci: Row['ci'] | components['schemas']['WebShellPrPreviewCi'];
};
type PreviewState = Omit<Preview, 'rows'> & { rows: PreviewRow[] };
type SummaryCacheMode = NonNullable<
  components['schemas']['WebShellPrPreviewRequest']['summaryCacheMode']
>;
type Props = {
  api: NonNullable<NonNullable<ManagedAgentProvider['githubPrs']>['preview']>;
  workspaceId: string;
  cwdRelative: string;
  clientId: string;
  summaryCacheEnabled?: boolean;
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

const MAX_DATE_MS = 8_640_000_000_000_000;

function validRows(data: Preview, negotiated: boolean) {
  if (
    !data ||
    typeof data !== 'object' ||
    data.kind !== 'preview' ||
    data.version !== 1 ||
    typeof data.previewId !== 'string' ||
    !data.previewId.trim() ||
    !Number.isSafeInteger(data.observedAt) ||
    data.observedAt < 0 ||
    data.observedAt > MAX_DATE_MS ||
    typeof data.hasMore !== 'boolean' ||
    !Array.isArray(data.rows) ||
    data.rows.length > 30 ||
    (data.hasMore && data.rows.length !== 30)
  )
    return false;
  if (negotiated) {
    if (typeof data.fromCache !== 'boolean') return false;
    if (data.fromCache) {
      if (
        typeof data.cachedAt !== 'number' ||
        !Number.isSafeInteger(data.cachedAt) ||
        data.cachedAt <= 0 ||
        data.cachedAt > MAX_DATE_MS
      )
        return false;
    } else if ('cachedAt' in data && data.cachedAt !== undefined) {
      return false;
    }
  } else if (
    ('fromCache' in data && data.fromCache !== undefined) ||
    ('cachedAt' in data && data.cachedAt !== undefined)
  ) {
    return false;
  }
  const seen = new Set<number>();
  let repo: string | undefined;
  for (const row of data.rows) {
    if (
      !row ||
      typeof row !== 'object' ||
      !Number.isSafeInteger(row.number) ||
      row.number <= 0 ||
      seen.has(row.number) ||
      typeof row.url !== 'string' ||
      typeof row.headSha !== 'string' ||
      !/^[a-f0-9]{40}$/.test(row.headSha) ||
      typeof row.title !== 'string' ||
      (row.author !== null && typeof row.author !== 'string') ||
      typeof row.isDraft !== 'boolean' ||
      !Number.isSafeInteger(row.updatedAt) ||
      !row.ci ||
      typeof row.ci !== 'object'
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
  const scopeKey = JSON.stringify([
    props.workspaceId,
    props.cwdRelative,
    props.clientId,
  ]);
  const [loadState, setLoadState] = useState<{
    scopeKey: string;
    revision: number;
    manualRefresh: boolean;
  }>({ scopeKey, revision: 0, manualRefresh: false });
  if (loadState.scopeKey !== scopeKey) {
    setLoadState({
      scopeKey,
      revision: loadState.revision,
      manualRefresh: false,
    });
  }
  const refresh = useRef<HTMLButtonElement>(null);
  const { t } = useI18n();
  const isManualRefresh =
    loadState.scopeKey === scopeKey && loadState.manualRefresh;
  const summaryCacheMode: SummaryCacheMode | undefined =
    props.summaryCacheEnabled
      ? isManualRefresh
        ? 'refresh'
        : 'prefer'
      : undefined;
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
          onClick={() =>
            setLoadState((old) => ({
              scopeKey,
              revision: old.revision + 1,
              manualRefresh: true,
            }))
          }
        >
          {t('common.refresh')}
        </Button>
        <Button variant="ghost" size="sm" onClick={props.onOpenFull}>
          {t('managed.prPreviewFull')}
        </Button>
      </div>
      <PreviewBody
        refresh={refresh}
        summaryCacheMode={summaryCacheMode}
        key={JSON.stringify([
          props.workspaceId,
          props.cwdRelative,
          props.clientId,
          loadState.revision,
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
  summaryCacheEnabled,
  summaryCacheMode,
  refresh,
}: Props & {
  refresh: React.RefObject<HTMLButtonElement | null>;
  summaryCacheMode?: SummaryCacheMode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const { t } = useI18n();
  const [data, setData] = useState<PreviewState>();
  const [ageSample, setAgeSample] = useState<{
    baseMs: number;
    atPerf: number;
    nowPerf: number;
  }>();
  const [error, setError] = useState<
    | 'managed.prPreviewExpired'
    | 'managed.prPreviewError'
    | 'managed.prPreviewUnavailable'
  >();
  const [draft, setDraft] = useState(false);
  const [hidden, setHidden] = useState(document.hidden);
  const [loading, setLoading] = useState<number>();
  const [retry, setRetry] = useState<number[]>([]);
  const [times, setTimes] = useState<Record<number, number>>({});
  const load = useRef<(row: PreviewRow) => void>(() => {});
  const restoreFocus = useRef<string | null>(null);
  const cacheModeRef = useRef(summaryCacheMode);
  useEffect(() => {
    cacheModeRef.current = summaryCacheMode;
  }, [summaryCacheMode]);
  const clearOnCapabilityLoss = useRef<(() => void) | null>(null);
  const hadCacheCapability = useRef(summaryCacheEnabled === true);
  useEffect(() => {
    if (hadCacheCapability.current && !summaryCacheEnabled) {
      hadCacheCapability.current = false;
      clearOnCapabilityLoss.current?.();
    } else if (summaryCacheEnabled) {
      hadCacheCapability.current = true;
    }
  }, [summaryCacheEnabled]);
  useEffect(() => {
    if (hidden || data?.fromCache !== true) return;
    const timer = setInterval(() => {
      const nowPerf = performance.now();
      setAgeSample((old) => (old ? { ...old, nowPerf } : old));
    }, 1_000);
    return () => clearInterval(timer);
  }, [hidden, data?.fromCache]);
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
    const baseRequest = {
      version: 1 as const,
      workspaceId,
      cwdRelative,
      clientId,
    };
    const cacheMode = cacheModeRef.current;
    const listRequest = cacheMode
      ? { ...baseRequest, summaryCacheMode: cacheMode }
      : baseRequest;
    const negotiated = cacheMode !== undefined;
    const start = performance.now(),
      wall = Date.now();
    let deadline = 60000,
      busy = false;
    let timer: ReturnType<typeof setTimeout>;
    let nextDeadline: number;
    let nextMessage: 'managed.prPreviewError' | 'managed.prPreviewUnavailable' =
      'managed.prPreviewUnavailable';
    const elapsed = () =>
      Math.max(performance.now() - start, Date.now() - wall);
    const clear = (
      expired = false,
      message:
        | 'managed.prPreviewError'
        | 'managed.prPreviewUnavailable' = 'managed.prPreviewError',
    ) => {
      if (body.current?.matches(':focus-within')) refresh.current?.focus();
      abort.abort();
      clearTimeout(timer);
      setData(undefined);
      setAgeSample(undefined);
      setError(expired ? 'managed.prPreviewExpired' : message);
      setLoading(undefined);
      setTimes({});
      setRetry([]);
      load.current = () => {};
    };
    clearOnCapabilityLoss.current = () =>
      clear(false, 'managed.prPreviewUnavailable');
    const checkTime = () => {
      if (abort.signal.aborted) return false;
      const now = elapsed();
      const expired = now >= deadline || Date.now() < wall;
      if (expired || now >= nextDeadline) {
        clear(expired, expired ? undefined : nextMessage);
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
      if (!document.hidden && !abort.signal.aborted) {
        const nowPerf = performance.now();
        setAgeSample((old) => (old ? { ...old, nowPerf } : old));
      }
      setHidden(document.hidden);
    };
    const schedule = (
      end: number,
      message:
        | 'managed.prPreviewError'
        | 'managed.prPreviewUnavailable' = 'managed.prPreviewError',
    ) => {
      nextMessage = message;
      nextDeadline = Math.min(deadline, end);
      clearTimeout(timer);
      timer = setTimeout(
        () => clear(nextDeadline === deadline, nextMessage),
        Math.ceil(nextDeadline - elapsed()),
      );
    };
    const remaining = (ms: number, sent: number) => {
      if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 60000)
        throw new Error('Invalid preview lifetime');
      deadline = Math.min(deadline, sent + ms);
      if (!checkTime()) return false;
      schedule(deadline);
      return true;
    };
    const fail = (err: unknown) => {
      if (!abort.signal.aborted)
        clear(
          false,
          (err as { status?: unknown })?.status === 409
            ? 'managed.prPreviewError'
            : 'managed.prPreviewUnavailable',
        );
    };
    setData(undefined);
    setAgeSample(undefined);
    setError(undefined);
    setLoading(undefined);
    setRetry([]);
    setTimes({});
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('focus', visibility);
    schedule(30_000, 'managed.prPreviewUnavailable');
    void api
      .list(listRequest, abort.signal)
      .then((page) => {
        if (!checkTime()) return;
        if (!validRows(page, negotiated)) throw new Error('Invalid PR preview');
        if (!remaining(page.remainingMs, 0)) return;
        const atPerf = performance.now();
        setAgeSample(
          page.fromCache === true
            ? {
                baseMs: Math.max(0, 60_000 - page.remainingMs),
                atPerf,
                nowPerf: atPerf,
              }
            : undefined,
        );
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
          setLoading(number);
          const sent = elapsed();
          schedule(sent + 30_000, 'managed.prPreviewUnavailable');
          try {
            const result = await api.checks(
              { ...baseRequest, previewId: page.previewId, number, headSha },
              abort.signal,
            );
            if (!checkTime()) return;
            if (
              result.version !== 1 ||
              result.previewId !== page.previewId ||
              result.number !== number ||
              result.headSha !== headSha
            )
              return clear(false, 'managed.prPreviewUnavailable');
            if (!remaining(result.remainingMs, sent)) return;
            if (
              result.kind === 'previewUnavailable' &&
              result.reason === 'incomplete'
            ) {
              setRetry((old) =>
                old.includes(number) ? old : [...old, number],
              );
              return;
            }
            if (
              result.kind !== 'previewChecks' ||
              !Number.isSafeInteger(result.observedAt) ||
              result.observedAt < 0 ||
              result.observedAt > MAX_DATE_MS ||
              !result.ci ||
              typeof result.ci !== 'object' ||
              result.ci.state !== 'confirmed' ||
              typeof result.ci.value !== 'string' ||
              !Object.hasOwn(labels, result.ci.value)
            )
              return clear(false, 'managed.prPreviewUnavailable');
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
            if (!abort.signal.aborted)
              clear(false, 'managed.prPreviewUnavailable');
          } finally {
            busy = false;
            if (!abort.signal.aborted) setLoading(undefined);
          }
        };
      })
      .catch(fail);
    return () => {
      clearOnCapabilityLoss.current = null;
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
  const cachedAgeSeconds =
    data.fromCache === true
      ? Math.max(
          0,
          Math.floor(
            ((ageSample?.baseMs ?? 60_000 - data.remainingMs) +
              (ageSample
                ? Math.max(0, ageSample.nowPerf - ageSample.atPerf)
                : 0)) /
              1000,
          ),
        )
      : undefined;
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
        {data.fromCache === true ? (
          <>
            <span
              role="note"
              data-preview-cache="hit"
              className="inline-flex items-center rounded border border-border bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
            >
              {t('managed.prPreviewCachedBadge')}
            </span>
            <span
              data-preview-observed="cached"
              className="text-xs text-muted-foreground tabular-nums"
            >
              {t('managed.prPreviewCachedObserved', {
                seconds: cachedAgeSeconds ?? 0,
              })}{' '}
              · {t('managed.prPreviewObservedAt')}{' '}
              <time dateTime={new Date(data.observedAt).toISOString()}>
                {new Date(data.observedAt).toLocaleTimeString()}
              </time>
            </span>
            {data.cachedAt !== undefined && (
              <span
                data-preview-cached-at="true"
                className="text-xs text-muted-foreground tabular-nums"
              >
                {t('managed.prPreviewCachedAt')}{' '}
                <time dateTime={new Date(data.cachedAt).toISOString()}>
                  {new Date(data.cachedAt).toLocaleTimeString()}
                </time>
              </span>
            )}
          </>
        ) : (
          <time
            className="text-muted-foreground"
            dateTime={new Date(data.observedAt).toISOString()}
          >
            {new Date(data.observedAt).toLocaleTimeString()}
          </time>
        )}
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
                    times[row.number] !== undefined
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
