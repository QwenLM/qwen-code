import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  DaemonSessionPrBlockingReview,
  DaemonSessionPrBlockingReviewsResult,
  DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import { AlertCircleIcon, RefreshCwIcon, ShieldCheckIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Label } from '../ui/label';
import { Spinner } from '../ui/spinner';
import { Textarea } from '../ui/textarea';
import {
  extractPrActionErrorMessage,
  type SessionPrActionHandlers,
} from './session-pr-actions';

export interface DismissPrReviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pr: DaemonSessionPrInfo;
  prActions: Pick<
    Required<SessionPrActionHandlers>,
    'listBlockingReviews' | 'dismissReview'
  >;
  onDismissed: (outcome: {
    dismissedCount: number;
    pr?: DaemonSessionPrInfo;
  }) => void;
}

const PRESET_REASON_KEYS = [
  'sidebar.sessionPrDismissReviewPresetAddressed',
  'sidebar.sessionPrDismissReviewPresetOutdated',
  'sidebar.sessionPrDismissReviewPresetNonBlocking',
] as const;

export function DismissPrReviewDialog({
  open,
  onOpenChange,
  pr,
  prActions,
  onDismissed,
}: DismissPrReviewDialogProps) {
  const { t } = useI18n();
  const reasonId = useId();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [data, setData] = useState<
    DaemonSessionPrBlockingReviewsResult | undefined
  >();
  const [reviews, setReviews] = useState<DaemonSessionPrBlockingReview[]>([]);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitSummaryError, setSubmitSummaryError] = useState<
    string | undefined
  >();
  const [reviewErrors, setReviewErrors] = useState<
    Readonly<Record<string, string>>
  >({});
  const sessionEpochRef = useRef(0);
  const loadGenRef = useRef(0);
  const submittingRef = useRef(false);
  const prRef = useRef(pr);
  const prActionsRef = useRef(prActions);
  prRef.current = pr;
  prActionsRef.current = prActions;

  const loadReviews = useCallback(async () => {
    const epoch = sessionEpochRef.current;
    const gen = ++loadGenRef.current;
    setLoading(true);
    setLoadError(undefined);
    setSubmitSummaryError(undefined);
    setReviewErrors({});
    try {
      const result = await prActionsRef.current.listBlockingReviews(
        prRef.current,
      );
      if (sessionEpochRef.current !== epoch || loadGenRef.current !== gen) {
        return;
      }
      setData(result);
      setReviews(result.reviews);
      setSelectedIds(
        result.reviews.length === 1
          ? new Set([result.reviews[0]!.id])
          : new Set(),
      );
    } catch (error) {
      if (sessionEpochRef.current !== epoch || loadGenRef.current !== gen) {
        return;
      }
      setLoadError(extractPrActionErrorMessage(error));
    } finally {
      if (sessionEpochRef.current === epoch && loadGenRef.current === gen) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const nextEpoch = ++sessionEpochRef.current;
    submittingRef.current = false;
    if (!open) {
      setSubmitting(false);
      setSubmitSummaryError(undefined);
      setReviewErrors({});
      return () => {
        if (sessionEpochRef.current === nextEpoch) {
          sessionEpochRef.current += 1;
          submittingRef.current = false;
        }
      };
    }
    setReason('');
    setData(undefined);
    setReviews([]);
    setSelectedIds(new Set());
    void loadReviews();
    return () => {
      if (sessionEpochRef.current === nextEpoch) {
        sessionEpochRef.current += 1;
        submittingRef.current = false;
      }
    };
  }, [open, pr.url, loadReviews]);

  const toggleReview = (reviewId: string, checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(reviewId);
      else next.delete(reviewId);
      return next;
    });
  };

  const trimmedReason = reason.trim();
  const canSubmit =
    !loading &&
    !submitting &&
    data?.state === 'open' &&
    selectedIds.size > 0 &&
    trimmedReason.length > 0;

  const handleSubmit = async () => {
    if (!canSubmit || submittingRef.current) return;
    const targets = reviews.filter((review) => selectedIds.has(review.id));
    if (targets.length === 0) return;

    const epoch = sessionEpochRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitSummaryError(undefined);
    setReviewErrors({});

    const dismissedIds = new Set<string>();
    const nextErrors: Record<string, string> = {};
    let latestPr: DaemonSessionPrInfo | undefined;

    for (const target of targets) {
      try {
        const res = await prActionsRef.current.dismissReview(
          prRef.current,
          target.id,
          trimmedReason,
        );
        if (sessionEpochRef.current !== epoch) return;
        dismissedIds.add(target.id);
        if (res.pr) latestPr = res.pr;
      } catch (error) {
        if (sessionEpochRef.current !== epoch) return;
        nextErrors[target.id] = extractPrActionErrorMessage(error);
      }
    }

    if (sessionEpochRef.current !== epoch) return;
    submittingRef.current = false;
    setSubmitting(false);

    if (dismissedIds.size > 0) {
      onDismissed({
        dismissedCount: dismissedIds.size,
        ...(latestPr ? { pr: latestPr } : {}),
      });
    }

    const failedCount = Object.keys(nextErrors).length;
    if (failedCount === 0) {
      onOpenChange(false);
      return;
    }

    const remaining = reviews.filter((review) => !dismissedIds.has(review.id));
    setReviews(remaining);
    setSelectedIds(new Set(Object.keys(nextErrors)));
    setReviewErrors(nextErrors);
    setSubmitSummaryError(
      dismissedIds.size > 0
        ? t('sidebar.sessionPrDismissReviewPartialFailed', {
            dismissed: dismissedIds.size,
            failed: failedCount,
          })
        : t('sidebar.sessionPrDismissReviewFailed'),
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !submitting && onOpenChange(next)}
    >
      <DialogContent
        className="z-[calc(var(--web-shell-popover-z-index,1000)+1)] sm:max-w-md"
        overlayProps={{
          className: 'z-[calc(var(--web-shell-popover-z-index,1000)+1)]',
        }}
        data-web-shell-dismiss-review-dialog={pr.number}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheckIcon className="size-4 shrink-0" aria-hidden="true" />
            <span>
              {t('sidebar.sessionPrDismissReviewTitle', { number: pr.number })}
            </span>
          </DialogTitle>
          <DialogDescription>
            {t('sidebar.sessionPrDismissReviewDesc')}
          </DialogDescription>
        </DialogHeader>

        {loading && (
          <div
            className="flex items-center gap-2 py-4 text-xs text-muted-foreground"
            data-web-shell-dismiss-review-loading=""
          >
            <Spinner className="size-4" />
            <span>{t('sidebar.sessionPrDismissReviewLoading')}</span>
          </div>
        )}

        {!loading && loadError && (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
            data-web-shell-dismiss-review-load-error=""
          >
            <div className="flex items-start gap-1.5 [overflow-wrap:anywhere]">
              <AlertCircleIcon
                className="mt-0.5 size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span>
                {t('sidebar.sessionPrDismissReviewLoadFailed')} {loadError}
              </span>
            </div>
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11"
                onClick={() => void loadReviews()}
              >
                <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                {t('sidebar.sessionPrDismissReviewRetry')}
              </Button>
            </div>
          </div>
        )}

        {!loading && !loadError && data && data.state !== 'open' && (
          <div
            className="rounded-lg border border-border/60 bg-muted/40 p-3 text-xs text-muted-foreground"
            data-web-shell-dismiss-review-terminal=""
          >
            {t('sidebar.sessionPrDismissReviewTerminal')}
          </div>
        )}

        {!loading && !loadError && data?.state === 'open' && (
          <div className="flex flex-col gap-3">
            {data.truncated && (
              <div
                className="text-xs text-muted-foreground"
                data-web-shell-dismiss-review-truncated=""
              >
                {t('sidebar.sessionPrDismissReviewTruncated')}
              </div>
            )}

            {reviews.length === 0 ? (
              <div
                className="rounded-lg border border-border/60 bg-muted/40 p-3 text-xs text-muted-foreground"
                data-web-shell-dismiss-review-empty=""
              >
                {t('sidebar.sessionPrDismissReviewEmpty')}
              </div>
            ) : (
              <>
                <div
                  className="flex max-h-52 flex-col gap-1.5 overflow-y-auto pr-0.5"
                  role="group"
                  aria-label={t('sidebar.sessionPrDismissReviewTitle', {
                    number: pr.number,
                  })}
                >
                  {reviews.map((review) => {
                    const checked = selectedIds.has(review.id);
                    const shortSha = review.commitSha?.slice(0, 7);
                    const isStale = Boolean(
                      review.commitSha &&
                        data.headSha &&
                        review.commitSha !== data.headSha,
                    );
                    const itemError = reviewErrors[review.id];
                    return (
                      <label
                        key={review.id}
                        className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/70 bg-background/80 p-2.5 text-xs hover:bg-accent/40"
                        data-web-shell-blocking-review={review.id}
                      >
                        <Checkbox
                          checked={checked}
                          disabled={submitting}
                          className="mt-0.5"
                          onCheckedChange={(value) =>
                            toggleReview(review.id, value === true)
                          }
                        />
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="font-medium text-foreground">
                              @{review.author}
                            </span>
                            <span className="text-muted-foreground">
                              {formatRelativeTime(review.submittedAt, t)}
                            </span>
                            {shortSha && (
                              <span
                                className={
                                  isStale
                                    ? 'rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300'
                                    : 'rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground'
                                }
                              >
                                {t(
                                  isStale
                                    ? 'sidebar.sessionPrDismissReviewStaleCommit'
                                    : 'sidebar.sessionPrDismissReviewCurrentCommit',
                                  { sha: shortSha },
                                )}
                              </span>
                            )}
                          </div>
                          {review.bodyExcerpt && (
                            <div className="line-clamp-2 text-muted-foreground [overflow-wrap:anywhere]">
                              {review.bodyExcerpt}
                            </div>
                          )}
                          {itemError && (
                            <div
                              role="alert"
                              className="text-destructive [overflow-wrap:anywhere]"
                              data-web-shell-blocking-review-error={review.id}
                            >
                              {itemError}
                            </div>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={reasonId} className="text-xs">
                    {t('sidebar.sessionPrDismissReviewReasonLabel')}
                  </Label>
                  <div className="flex flex-wrap gap-1.5">
                    {PRESET_REASON_KEYS.map((key) => {
                      const presetText = t(key);
                      return (
                        <Button
                          key={key}
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={submitting}
                          className="h-auto px-2 py-1 text-xs max-md:min-h-9"
                          data-web-shell-dismiss-reason-preset={key}
                          onClick={() => setReason(presetText)}
                        >
                          {presetText}
                        </Button>
                      );
                    })}
                  </div>
                  <Textarea
                    id={reasonId}
                    value={reason}
                    disabled={submitting}
                    maxLength={1000}
                    rows={2}
                    placeholder={t(
                      'sidebar.sessionPrDismissReviewReasonPlaceholder',
                    )}
                    data-web-shell-dismiss-reason-input=""
                    onChange={(event) => setReason(event.target.value)}
                  />
                </div>

                {data.viewerLogin && (
                  <div
                    className="text-xs text-muted-foreground"
                    data-web-shell-dismiss-review-actor=""
                  >
                    {t('sidebar.sessionPrDismissReviewActor', {
                      login: data.viewerLogin,
                    })}
                  </div>
                )}

                {submitSummaryError && (
                  <div
                    role="alert"
                    className="text-xs text-destructive [overflow-wrap:anywhere]"
                    data-web-shell-dismiss-review-submit-error=""
                  >
                    {submitSummaryError}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            className="max-md:min-h-11"
            onClick={() => onOpenChange(false)}
          >
            {t('sidebar.sessionPrActionCancel')}
          </Button>
          {data?.state === 'open' && reviews.length > 0 && (
            <Button
              type="button"
              disabled={!canSubmit}
              aria-busy={submitting}
              className="max-md:min-h-11"
              data-web-shell-dismiss-review-submit=""
              onClick={() => void handleSubmit()}
            >
              {submitting ? (
                <>
                  <Spinner className="size-3.5" />
                  <span>{t('sidebar.sessionPrDismissReviewSubmitting')}</span>
                </>
              ) : (
                t('sidebar.sessionPrDismissReviewSubmit', {
                  count: selectedIds.size,
                })
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
