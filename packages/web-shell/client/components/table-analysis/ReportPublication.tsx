/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';
import { chartMessages } from './messages';
import { publicationMessages } from './publication-messages';
import type {
  Block,
  PublishedReport,
  ReportPublicationReview,
  ReportTarget,
} from './session-report';

type Review = ReportPublicationReview;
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

function publicationLink({ destination, outcome }: PublishedReport) {
  return outcome.status === 'published' &&
    destination.target === 'oss' &&
    outcome.url === `${destination.id}/${outcome.publicationId}/index.html`
    ? outcome.url
    : undefined;
}

function canAutoFocus(active: Element | null) {
  if (active === document.body) return true;
  return !(
    active instanceof HTMLElement &&
    active.matches('input, textarea, select, [contenteditable="true"]')
  );
}

export function ReportPublicationResult({
  target: { isCurrent },
  publication,
}: {
  target: ReportTarget;
  publication: PublishedReport;
}) {
  const { language, t } = useI18n();
  const m = publicationMessages[language];
  const [copied, flashCopied] = useCopiedFlash();
  const [copyFailed, setCopyFailed] = useState(false);
  const region = useRef<HTMLDivElement>(null);
  const { destination, outcome } = publication;
  const link = publicationLink(publication);
  useLayoutEffect(() => {
    if (canAutoFocus(document.activeElement)) region.current?.focus();
  }, []);
  return (
    <div
      ref={region}
      tabIndex={-1}
      className="grid min-w-0 grid-cols-1 gap-2 text-sm focus:outline-none [overflow-wrap:anywhere]"
    >
      <p>
        <bdi>
          {destination.id}
          {destination.target === 'local' &&
            outcome.status === 'published' &&
            `/${outcome.publicationId}/index.html`}
        </bdi>
      </p>
      <strong
        className={
          destination.visibility === 'public-read'
            ? 'text-destructive'
            : undefined
        }
      >
        {m[destination.visibility]}
      </strong>
      {outcome.status === 'published' && (
        <>
          <p role="status">{m[outcome.registration]}</p>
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
            destination.target === 'oss' && <p role="alert">{m.unsafe}</p>
          )}
        </>
      )}
    </div>
  );
}

export function ReportPublication({
  target: { api, sessionId, isCurrent, publishEnabled },
  documentId,
  revision,
  blocks,
  signal,
  paused,
  disabled,
  busy,
  hasCurrentPublication,
  unknownPublication,
  setBusy,
  showPreview,
  onFailure,
  onPublished,
}: {
  target: ReportTarget;
  documentId: string;
  revision: number;
  blocks: Block[];
  signal: AbortSignal;
  paused: boolean;
  disabled: boolean;
  busy: Busy;
  hasCurrentPublication: boolean;
  unknownPublication?: PublishedReport;
  setBusy: (value: Busy) => void;
  showPreview: (html: string) => void;
  onFailure: (err: unknown) => void;
  onPublished: (publication: PublishedReport) => void;
}) {
  const { language, t } = useI18n();
  const m = publicationMessages[language];
  const c = chartMessages[language];
  const [review, setReview] = useState<Review>();
  const [retainedDestination, setRetainedDestination] = useState<
    Review['destination'] | undefined
  >(unknownPublication?.destination);
  const [notice, setNotice] = useState<
    | 'expired'
    | 'forbidden'
    | 'credential'
    | 'unknown'
    | 'unsafe'
    | 'prepareFailed'
    | 'rejected'
    | undefined
  >(() => (unknownPublication ? 'unknown' : undefined));
  const pending = useRef(false);
  const content = useRef<HTMLDivElement>(null);
  const descriptionId = useId();
  useLayoutEffect(() => {
    if (
      !busy &&
      (review || notice || retainedDestination) &&
      canAutoFocus(document.activeElement)
    )
      content.current?.focus();
  }, [busy, review, notice, retainedDestination]);
  useLayoutEffect(() => {
    if (!paused || busy === 'publish') return;
    if (busy === 'prepare') pending.current = false;
    if (review) {
      setReview(undefined);
      setNotice('expired');
    }
  }, [paused, busy, review]);
  useEffect(() => {
    if (!review || busy || notice === 'unknown') return;
    const remaining = review.expiresAt - Date.now();
    if (remaining <= 0 || remaining > 2 ** 31 - 1) return;
    const timer = setTimeout(() => {
      setReview(undefined);
      setRetainedDestination(undefined);
      setNotice('expired');
    }, remaining);
    return () => clearTimeout(timer);
  }, [review, busy, notice]);

  function recordUnknown(
    publicationId: string,
    destination: Review['destination'],
    publicationRevision: number,
  ) {
    const unknown: PublishedReport = {
      id: documentId,
      revision: publicationRevision,
      destination,
      outcome: { publicationId, status: 'unknown' },
    };
    onPublished(unknown);
    setRetainedDestination(destination);
    setReview(undefined);
    setNotice('unknown');
  }

  async function run(forcePrepare = false) {
    if (
      paused ||
      disabled ||
      busy ||
      pending.current ||
      signal.aborted ||
      !isCurrent()
    )
      return;
    const publishReview = forcePrepare ? undefined : review;
    pending.current = true;
    setBusy(publishReview ? 'publish' : 'prepare');
    setNotice(undefined);
    if (forcePrepare) {
      setRetainedDestination(
        (previous) =>
          previous ?? review?.destination ?? unknownPublication?.destination,
      );
      setReview(undefined);
    }
    try {
      if (!publishReview) {
        const next = await api.prepare(sessionId, revision, { signal });
        if (signal.aborted || !isCurrent() || !pending.current) return;
        if (next.revision !== revision) return onFailure({ status: 409 });
        if (!validDestination(next) || !next.html?.trim())
          return setNotice('unsafe');
        showPreview(next.html);
        setReview(next);
        setRetainedDestination(undefined);
      } else {
        const { publicationId } = publishReview;
        const outcome = await api.publish(
          sessionId,
          { publicationId, revision, confirmed: true },
          { signal },
        );
        if (signal.aborted || !isCurrent()) return;
        if (
          outcome.publicationId === publicationId &&
          outcome.status === 'published'
        ) {
          onPublished({
            id: documentId,
            revision: publishReview.revision,
            destination: publishReview.destination,
            outcome,
          });
          setReview(undefined);
          setRetainedDestination(undefined);
        } else {
          recordUnknown(
            publicationId,
            publishReview.destination,
            publishReview.revision,
          );
        }
      }
    } catch (err) {
      if (signal.aborted || !isCurrent() || !pending.current) return;
      const status =
        err instanceof Object && 'status' in err ? err.status : undefined;
      const code =
        err instanceof Object &&
        'body' in err &&
        err.body &&
        typeof err.body === 'object' &&
        'code' in err.body
          ? err.body.code
          : undefined;
      if (status === 403) {
        setReview(undefined);
        setNotice('forbidden');
      } else if (status === 422) {
        setReview(undefined);
        setNotice(
          code === 'report_destination_unavailable' ? 'rejected' : 'credential',
        );
      } else if (publishReview) {
        if (status !== undefined) {
          setReview(undefined);
          setRetainedDestination(undefined);
          setNotice(
            status === 400 || status === 404 || status === 409
              ? 'expired'
              : 'rejected',
          );
        } else {
          recordUnknown(
            publishReview.publicationId,
            publishReview.destination,
            publishReview.revision,
          );
        }
      } else {
        setReview(undefined);
        if (status === 409) onFailure(err);
        else if (
          status === 400 ||
          status === 413 ||
          status === 422 ||
          status === 500
        )
          setNotice('rejected');
        else setNotice('prepareFailed');
      }
    } finally {
      pending.current = false;
      if (!signal.aborted && isCurrent()) setBusy(undefined);
    }
  }

  const destination = review?.destination ?? retainedDestination;
  const isPublic = destination?.visibility === 'public-read';
  if (publishEnabled === false) return null;
  return (
    <section
      aria-label={m.prepare}
      className="grid min-w-0 grid-cols-1 gap-2 text-sm [overflow-wrap:anywhere]"
    >
      <div
        ref={content}
        tabIndex={-1}
        aria-describedby={descriptionId}
        className="grid min-w-0 grid-cols-1 gap-2 focus:outline-none"
      >
        {notice && <p role="alert">{m[notice]}</p>}
        <div id={descriptionId} className="grid min-w-0 grid-cols-1 gap-2">
          {destination && (
            <>
              <p>
                <bdi>{destination.id}</bdi>
              </p>
              <strong className={isPublic ? 'text-destructive' : undefined}>
                {m[destination.visibility]}
              </strong>
              {notice === 'unknown' && unknownPublication && (
                <p>
                  <bdi>{unknownPublication.outcome.publicationId}</bdi>
                </p>
              )}
              {review && !busy && notice !== 'unknown' && (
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
        </div>
      </div>
      {busy ? (
        <p role="status">
          {busy === 'publish' ? m.publishing : t('managed.loading')}
        </p>
      ) : (
        !hasCurrentPublication && (
          <div className="flex flex-wrap gap-2">
            <Button
              key={
                notice === 'unknown'
                  ? 'review-again'
                  : review
                    ? 'confirm'
                    : 'prepare'
              }
              className="h-auto min-h-9 max-w-full whitespace-normal"
              disabled={paused || disabled}
              variant={
                notice === 'unknown' || notice === 'forbidden'
                  ? 'outline'
                  : isPublic
                    ? 'destructive'
                    : 'outline'
              }
              onClick={() =>
                void run(notice === 'unknown' || notice === 'forbidden')
              }
            >
              {notice === 'unknown'
                ? m.prepare
                : review
                  ? isPublic
                    ? m.publicConfirm
                    : m.confirm
                  : m.prepare}
            </Button>
            {review && notice !== 'unknown' && (
              <Button
                variant="ghost"
                disabled={paused || disabled}
                onClick={() => {
                  setReview(undefined);
                  setRetainedDestination(undefined);
                }}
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
