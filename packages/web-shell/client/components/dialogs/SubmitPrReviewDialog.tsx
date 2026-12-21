/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type {
  DaemonWorkspacePrReviewEvent,
  DaemonWorkspacePrReviewRequest,
  DaemonWorkspacePrReviewResult,
} from '@qwen-code/sdk/daemon';
import { WORKSPACE_GITHUB_PR_REVIEW_BODY_MAX } from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  MessageSquareIcon,
  RefreshCwIcon,
  XCircleIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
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
import { extractPrActionErrorMessage } from '../sidebar/session-pr-actions';

export interface SubmitPrReviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  prNumber: number;
  headSha: string;
  /** The panel knows the loaded files belong to another head. */
  headMismatch?: boolean;
  onReloadHead?: () => void;
  onSubmitReview: (
    request: DaemonWorkspacePrReviewRequest,
  ) => Promise<DaemonWorkspacePrReviewResult>;
  onCompleted: () => void;
}

const REVIEW_EVENTS: readonly {
  event: DaemonWorkspacePrReviewEvent;
  labelKey: string;
  icon: 'approve' | 'request_changes' | 'comment';
}[] = [
  {
    event: 'APPROVE',
    labelKey: 'prDecision.reviewDialog.approve',
    icon: 'approve',
  },
  {
    event: 'REQUEST_CHANGES',
    labelKey: 'prDecision.reviewDialog.requestChanges',
    icon: 'request_changes',
  },
  {
    event: 'COMMENT',
    labelKey: 'prDecision.reviewDialog.comment',
    icon: 'comment',
  },
];

export function SubmitPrReviewDialog({
  open,
  onOpenChange,
  prNumber,
  headSha,
  headMismatch = false,
  onReloadHead,
  onSubmitReview,
  onCompleted,
}: SubmitPrReviewDialogProps) {
  const { t } = useI18n();
  const bodyId = useId();
  const [event, setEvent] = useState<DaemonWorkspacePrReviewEvent>('APPROVE');
  const [body, setBody] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [acknowledgedHeadSha, setAcknowledgedHeadSha] = useState<
    string | undefined
  >();
  const submittingRef = useRef(false);
  const pinnedHeadShaRef = useRef(headSha);
  const wasOpenRef = useRef(open);
  const pinnedPrRef = useRef(prNumber);
  if (open && (!wasOpenRef.current || pinnedPrRef.current !== prNumber)) {
    pinnedHeadShaRef.current = headSha;
  }
  wasOpenRef.current = open;
  pinnedPrRef.current = prNumber;

  useEffect(() => {
    if (!open) return;
    setEvent('APPROVE');
    setBody('');
    setError(undefined);
    setSubmitting(false);
    setAcknowledgedHeadSha(undefined);
    submittingRef.current = false;
  }, [open, prNumber]);

  const activeHeadSha = open ? pinnedHeadShaRef.current : headSha;
  const trimmedBody = body.trim();
  const bodyRequired = event !== 'APPROVE';
  // A head change must never discard the draft or a pending submission: pause
  // submission and let the user reload and confirm the new head explicitly.
  const headChanged = open && activeHeadSha !== headSha;
  const needsHeadConfirmation =
    headChanged && acknowledgedHeadSha !== headSha && !headMismatch;
  const canSubmit =
    !submitting &&
    !headMismatch &&
    !needsHeadConfirmation &&
    (!bodyRequired || trimmedBody.length > 0);
  const shortSha = activeHeadSha.slice(0, 7);

  const handleEventKeyDown = (
    keyEvent: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (
      keyEvent.key !== 'ArrowRight' &&
      keyEvent.key !== 'ArrowDown' &&
      keyEvent.key !== 'ArrowLeft' &&
      keyEvent.key !== 'ArrowUp' &&
      keyEvent.key !== 'Home' &&
      keyEvent.key !== 'End'
    ) {
      return;
    }
    keyEvent.preventDefault();
    let nextIndex = index;
    if (keyEvent.key === 'ArrowRight' || keyEvent.key === 'ArrowDown') {
      nextIndex = (index + 1) % REVIEW_EVENTS.length;
    } else if (keyEvent.key === 'ArrowLeft' || keyEvent.key === 'ArrowUp') {
      nextIndex = (index - 1 + REVIEW_EVENTS.length) % REVIEW_EVENTS.length;
    } else if (keyEvent.key === 'Home') {
      nextIndex = 0;
    } else {
      nextIndex = REVIEW_EVENTS.length - 1;
    }
    const nextItem = REVIEW_EVENTS[nextIndex];
    if (!nextItem) return;
    setEvent(nextItem.event);
    setError(undefined);
    const buttons =
      keyEvent.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
        '[role="radio"]',
      );
    buttons?.[nextIndex]?.focus();
  };

  const handleSubmit = async () => {
    if (submittingRef.current || headMismatch || needsHeadConfirmation) return;
    if (bodyRequired && trimmedBody.length === 0) {
      setError(t('prDecision.reviewDialog.bodyRequired'));
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setError(undefined);
    try {
      await onSubmitReview({
        event,
        expectedHeadSha: activeHeadSha,
        ...(trimmedBody.length > 0 ? { body: trimmedBody } : {}),
      });
      onOpenChange(false);
      onCompleted();
    } catch (err) {
      setError(extractPrActionErrorMessage(err));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !submitting && onOpenChange(next)}
    >
      <DialogContent
        data-web-shell-submit-pr-review-dialog={prNumber}
        className="sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>
            {t('prDecision.reviewDialog.title', { number: prNumber })}
          </DialogTitle>
          <DialogDescription>
            {t('prDecision.reviewDialog.description', { sha: shortSha })}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label>{t('prDecision.reviewDialog.eventLabel')}</Label>
            <div
              role="radiogroup"
              aria-label={t('prDecision.reviewDialog.eventLabel')}
              className="flex flex-wrap gap-2"
            >
              {REVIEW_EVENTS.map((item, index) => {
                const selected = event === item.event;
                return (
                  <Button
                    key={item.event}
                    type="button"
                    size="sm"
                    variant={selected ? 'default' : 'outline'}
                    role="radio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                    disabled={submitting}
                    className="min-h-[44px]"
                    data-testid={`pr-review-event-${item.event.toLowerCase()}`}
                    onKeyDown={(keyEvent) =>
                      handleEventKeyDown(keyEvent, index)
                    }
                    onClick={() => {
                      setEvent(item.event);
                      setError(undefined);
                    }}
                  >
                    {item.icon === 'approve' ? (
                      <CheckCircle2Icon size={14} aria-hidden="true" />
                    ) : item.icon === 'request_changes' ? (
                      <XCircleIcon size={14} aria-hidden="true" />
                    ) : (
                      <MessageSquareIcon size={14} aria-hidden="true" />
                    )}
                    <span>{t(item.labelKey)}</span>
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={bodyId}>
              {t('prDecision.reviewDialog.bodyLabel')}
            </Label>
            <Textarea
              id={bodyId}
              rows={4}
              maxLength={WORKSPACE_GITHUB_PR_REVIEW_BODY_MAX}
              disabled={submitting}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder={t(
                bodyRequired
                  ? 'prDecision.reviewDialog.bodyPlaceholderRequired'
                  : 'prDecision.reviewDialog.bodyPlaceholderApprove',
              )}
              data-testid="pr-review-body-input"
            />
          </div>

          {open && headMismatch && (
            <div
              role="status"
              className="flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
              data-testid="pr-review-head-mismatch"
            >
              <span>{t('prDecision.headMismatch.warning')}</span>
              {onReloadHead && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={submitting}
                  className="min-h-[44px] self-start"
                  data-testid="pr-review-head-reload"
                  onClick={onReloadHead}
                >
                  <RefreshCwIcon size={13} aria-hidden="true" />
                  <span>{t('prDecision.headMismatch.reload')}</span>
                </Button>
              )}
            </div>
          )}

          {needsHeadConfirmation && (
            <div
              role="status"
              className="flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
              data-testid="pr-review-head-changed"
            >
              <span>
                {t('prDecision.headChanged.warning', {
                  draftSha: shortSha,
                  newSha: headSha.slice(0, 7),
                })}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={submitting}
                className="min-h-[44px] self-start"
                data-testid="pr-review-head-confirm"
                onClick={() => {
                  pinnedHeadShaRef.current = headSha;
                  setAcknowledgedHeadSha(headSha);
                }}
              >
                {t('prDecision.headChanged.confirm', {
                  newSha: headSha.slice(0, 7),
                })}
              </Button>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              data-testid="pr-review-error"
            >
              <AlertCircleIcon
                size={14}
                className="mt-0.5 shrink-0"
                aria-hidden="true"
              />
              <span>{error}</span>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            className="min-h-[44px]"
            onClick={() => onOpenChange(false)}
          >
            {t('prDecision.actions.cancel')}
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            className="min-h-[44px]"
            data-testid="pr-review-submit"
            onClick={() => {
              void handleSubmit();
            }}
          >
            {submitting && <Spinner className="size-3.5" />}
            <span>
              {submitting
                ? t('prDecision.reviewDialog.submitting')
                : t('prDecision.reviewDialog.submit')}
            </span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
