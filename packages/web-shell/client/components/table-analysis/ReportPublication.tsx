/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';
import { chartMessages } from './messages';
import { publicationMessages } from './publication-messages';
import type { Block, ReportTarget } from './session-report';

type Review = Awaited<ReturnType<ReportTarget['api']['prepare']>>;
type Outcome = Awaited<ReturnType<ReportTarget['api']['publish']>>;
type Busy = 'prepare' | 'publish' | undefined;

function validDestination({ destination, publicationId }: Review) {
  return (
    /^[a-zA-Z0-9_-]+$/.test(publicationId) &&
    ((destination.target === 'local' &&
      destination.visibility === 'local' &&
      destination.id === 'report-artifacts') ||
      (destination.target === 'oss' &&
        destination.trustedHost === true &&
        ['private', 'public-read'].includes(destination.visibility) &&
        /^https:\/\/[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com\/reports$/.test(
          destination.id,
        )))
  );
}

export function ReportPublication({
  target: { api, sessionId, isCurrent },
  revision,
  blocks,
  signal,
  paused,
  disabled,
  busy,
  setBusy,
  showPreview,
  onFailure,
}: {
  target: ReportTarget;
  revision: number;
  blocks: Block[];
  signal: AbortSignal;
  paused: boolean;
  disabled: boolean;
  busy: Busy;
  setBusy: (value: Busy) => void;
  showPreview: (html: string) => void;
  onFailure: (err: unknown) => void;
}) {
  const { language, t } = useI18n();
  const m = publicationMessages[language];
  const c = chartMessages[language];
  const [review, setReview] = useState<Review>();
  const [result, setResult] = useState<Outcome>();
  const [notice, setNotice] = useState<
    | 'expired'
    | 'forbidden'
    | 'credential'
    | 'unknown'
    | 'unsafe'
    | 'prepareFailed'
  >();
  const [copied, flashCopied] = useCopiedFlash();
  const [copyFailed, setCopyFailed] = useState(false);
  const pending = useRef(false);
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!busy && (review || notice) && document.activeElement === document.body)
      panel.current?.focus();
  }, [busy, review, notice]);
  useLayoutEffect(() => {
    if (paused && busy !== 'publish' && !result) {
      setReview(undefined);
      if (busy === 'prepare') pending.current = false;
    }
  }, [paused, busy, result]);
  useEffect(() => {
    if (!review || busy || result || notice === 'unknown') return;
    const remaining = review.expiresAt - Date.now();
    if (remaining <= 0 || remaining > 2 ** 31 - 1) return;
    const timer = setTimeout(() => {
      setReview(undefined);
      setNotice('expired');
    }, remaining);
    return () => clearTimeout(timer);
  }, [review, busy, result, notice]);

  async function run() {
    if (
      paused ||
      disabled ||
      busy ||
      pending.current ||
      signal.aborted ||
      !isCurrent()
    )
      return;
    pending.current = true;
    setBusy(review ? 'publish' : 'prepare');
    setNotice(undefined);
    try {
      if (!review) {
        const next = await api.prepare(sessionId, revision, { signal });
        if (signal.aborted || !isCurrent() || !pending.current) return;
        if (next.revision !== revision) return onFailure({ status: 409 });
        if (!validDestination(next) || !next.html?.trim())
          return setNotice('unsafe');
        showPreview(next.html);
        setReview(next);
      } else {
        const { publicationId } = review;
        const outcome = await api.publish(
          sessionId,
          { publicationId, revision, confirmed: true },
          { signal },
        );
        if (signal.aborted || !isCurrent()) return;
        if (
          outcome.publicationId === publicationId &&
          outcome.status === 'published'
        )
          setResult(outcome);
        else setNotice('unknown');
      }
    } catch (err) {
      if (signal.aborted || !isCurrent() || !pending.current) return;
      const status =
        err instanceof Object && 'status' in err ? err.status : undefined;
      if (status === 403) {
        setReview(undefined);
        setNotice('forbidden');
      } else if (status === 422) {
        setReview(undefined);
        setNotice('credential');
      } else if (review) {
        if (status === 409) {
          setReview(undefined);
          setNotice('expired');
        } else setNotice('unknown');
      } else {
        setReview(undefined);
        if (status === 409 || status === 400 || status === 413) onFailure(err);
        else setNotice('prepareFailed');
      }
    } finally {
      pending.current = false;
      if (!signal.aborted && isCurrent()) setBusy(undefined);
    }
  }

  const destination = review?.destination;
  const isPublic = destination?.visibility === 'public-read';
  const link =
    result?.status === 'published' &&
    destination?.target === 'oss' &&
    result.url === `${destination.id}/${result.publicationId}/index.html`
      ? result.url
      : undefined;
  return (
    <section
      ref={panel}
      tabIndex={-1}
      aria-label={m.prepare}
      className="grid min-w-0 grid-cols-1 gap-2 text-sm [overflow-wrap:anywhere]"
    >
      {notice && <p role="alert">{m[notice]}</p>}
      {review && destination && (
        <>
          <p>
            <bdi>
              {destination.id}
              {result &&
                destination.target === 'local' &&
                `/${result.publicationId}/index.html`}
            </bdi>
          </p>
          <strong className={isPublic ? 'text-destructive' : undefined}>
            {m[destination.visibility]}
          </strong>
          {!result && !busy && notice !== 'unknown' && (
            <>
              <p>{m.review}</p>
              {review.checks.sensitiveHeader && <strong>{m.header}</strong>}
              {review.checks.blocks.map((check) => {
                const block = blocks.find((b) => b.id === check.blockId);
                const warnings = [
                  check.sampled && c.sample,
                  check.truncated && c.resultTruncated,
                  check.sensitiveText && m.sensitive,
                  check.sensitiveColumns.length > 0 &&
                    `${m.columns}: ${check.sensitiveColumns.map((i) => (block?.type === 'table' ? block.columns[i]?.label || i + 1 : i + 1)).join(', ')}`,
                ].filter(Boolean);
                return warnings.length ? (
                  <p key={check.blockId}>
                    {block?.title}: {warnings.join(' · ')}
                  </p>
                ) : null;
              })}
              <p>
                {m.expires}{' '}
                {new Date(review.expiresAt).toLocaleTimeString(language)}
              </p>
            </>
          )}
        </>
      )}
      {busy ? (
        <p role="status">
          {busy === 'publish' ? m.publishing : t('managed.loading')}
        </p>
      ) : result?.status === 'published' ? (
        <>
          <p role="status">{m[result.registration]}</p>
          {link ? (
            <>
              <bdi className="select-all">{link}</bdi>
              <Button
                variant="outline"
                className="justify-self-start"
                onClick={() => {
                  if (!isCurrent()) return;
                  setCopyFailed(false);
                  void writeClipboardText(link).then(flashCopied, () =>
                    setCopyFailed(true),
                  );
                }}
              >
                {m.copy}
              </Button>
              <span role="status">
                {copyFailed
                  ? t('trajectory.inspector.copyFailed')
                  : copied
                    ? t('code.copied')
                    : ''}
              </span>
            </>
          ) : (
            destination?.target === 'oss' && <p role="alert">{m.unsafe}</p>
          )}
        </>
      ) : (
        notice !== 'unknown' &&
        notice !== 'forbidden' && (
          <div className="flex flex-wrap gap-2">
            <Button
              key={review ? 'confirm' : 'prepare'}
              className="h-auto min-h-9 max-w-full whitespace-normal"
              disabled={paused || disabled}
              variant={isPublic ? 'destructive' : 'outline'}
              onClick={() => void run()}
            >
              {review ? (isPublic ? m.publicConfirm : m.confirm) : m.prepare}
            </Button>
            {review && (
              <Button
                variant="ghost"
                disabled={paused || disabled}
                onClick={() => setReview(undefined)}
              >
                {t('common.cancel')}
              </Button>
            )}
          </div>
        )
      )}
    </section>
  );
}
