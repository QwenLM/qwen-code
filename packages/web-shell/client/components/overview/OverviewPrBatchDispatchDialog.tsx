/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { SendIcon, SquareIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Textarea } from '../ui/textarea';
import {
  createWorkspaceConflictPreflightFetcher,
  type WorkspaceConflictPreflightCapableClient,
} from '../status-actions/pr-suggestion-runtime';
import type { ModelRoute, ModelRow } from './overview-model-switch';
import { resolveOverviewBatchConflictPrompt } from './overview-pr-batch-conflict';
import {
  collectOverviewPrBatchModelRoutes,
  getOverviewPrBatchTemplatePrompt,
  getPrBatchSkipReason,
  getRetryablePrBatchCandidates,
  OVERVIEW_PR_BATCH_TEMPLATES,
  prepareOverviewPrBatchCandidates,
  runOverviewPrBatchDispatch,
  type OverviewPrBatchCandidate,
  type OverviewPrBatchDispatchClient,
  type OverviewPrBatchItemResult,
  type OverviewPrBatchTemplateId,
} from './overview-pr-batch-dispatch';
import { getSessionIdentity, type SessionCard } from './overview-model';

export interface OverviewPrBatchDispatchDialogProps {
  readonly selectedRows: readonly ModelRow[];
  readonly client: OverviewPrBatchDispatchClient;
  readonly disabled?: boolean;
  readonly isManagedOnly?: boolean;
  readonly isRestrictedCard?: (card: SessionCard) => boolean;
  readonly onModelRowResult?: (row: ModelRow) => void;
}

const selectClass =
  'min-h-11 min-w-0 max-w-full rounded-md border bg-background px-2 text-sm text-foreground sm:min-h-9';

function formatRouteLabel(route: ModelRoute): string {
  return `${route.model} · ${route.channel}`;
}

export function OverviewPrBatchDispatchDialog({
  selectedRows,
  client,
  disabled = false,
  isManagedOnly = false,
  isRestrictedCard,
  onModelRowResult,
}: OverviewPrBatchDispatchDialogProps) {
  const { t, language } = useI18n();
  const preflightClientRef = useRef<
    WorkspaceConflictPreflightCapableClient | undefined
  >(undefined);
  preflightClientRef.current = client;
  const conflictPreflightFetcher = useMemo(
    () => createWorkspaceConflictPreflightFetcher(preflightClientRef),
    [],
  );
  const promptFieldId = useId();
  const modelFieldId = useId();
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<OverviewPrBatchCandidate[]>([]);
  const [templateId, setTemplateId] =
    useState<OverviewPrBatchTemplateId>('triple_fix');
  const [promptText, setPromptText] = useState(() =>
    getOverviewPrBatchTemplatePrompt('triple_fix'),
  );
  const [targetModelKey, setTargetModelKey] = useState('');
  const [results, setResults] = useState<Map<
    string,
    OverviewPrBatchItemResult
  > | null>(null);
  const [running, setRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const candidates = useMemo(
    () =>
      templateId === 'conflict'
        ? snapshot.map((item) => {
            if (!item.eligible) return item;
            const skipReason = getPrBatchSkipReason(item.card, {
              requireOwnedPr: true,
            });
            return skipReason ? { ...item, eligible: false, skipReason } : item;
          })
        : snapshot,
    [snapshot, templateId],
  );
  const modelRoutes = useMemo(
    () => collectOverviewPrBatchModelRoutes(candidates),
    [candidates],
  );
  const eligibleCandidates = useMemo(
    () => candidates.filter((item) => item.eligible),
    [candidates],
  );
  const retryableCandidates = useMemo(
    () => (results ? getRetryablePrBatchCandidates(candidates, results) : []),
    [results, candidates],
  );

  const summaryStats = useMemo(() => {
    if (!results) return null;
    let succeeded = 0;
    let failed = 0;
    let pending = 0;
    for (const item of eligibleCandidates) {
      const outcome = results.get(item.identity);
      if (outcome?.status === 'succeeded') succeeded += 1;
      if (outcome?.status === 'failed') failed += 1;
      if (outcome?.status === 'pending') pending += 1;
    }
    return {
      succeeded,
      failed,
      pending,
      total: eligibleCandidates.length,
    };
  }, [eligibleCandidates, results]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (running) return;
    if (nextOpen) {
      const cards = selectedRows.map((row) => row.card);
      const modelRows = new Map(
        selectedRows.map((row) => [getSessionIdentity(row.card), row]),
      );
      setSnapshot(
        prepareOverviewPrBatchCandidates(cards, {
          isManagedOnly,
          modelRows,
          isRestrictedCard,
        }),
      );
      setTemplateId('triple_fix');
      setPromptText(getOverviewPrBatchTemplatePrompt('triple_fix'));
      setTargetModelKey('');
      setResults(null);
    } else {
      setSnapshot([]);
      setResults(null);
    }
    setOpen(nextOpen);
  };

  const executeCandidates = async (
    batch: readonly OverviewPrBatchCandidate[],
    seedResults?: ReadonlyMap<string, OverviewPrBatchItemResult>,
    refreshModelContext = false,
  ) => {
    if (running || batch.length === 0 || !promptText.trim()) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    const next = new Map(seedResults);
    for (const item of batch) {
      next.delete(item.identity);
    }
    setResults(new Map(next));
    try {
      await runOverviewPrBatchDispatch({
        candidates: batch,
        prompt: promptText,
        promptForCandidate:
          templateId === 'conflict'
            ? (candidate, signal) =>
                resolveOverviewBatchConflictPrompt({
                  candidate,
                  uiLanguage: language,
                  client,
                  preflightFetcher: conflictPreflightFetcher,
                  signal,
                })
            : undefined,
        targetModelKey: targetModelKey || undefined,
        client,
        refreshModelContext,
        signal: controller.signal,
        onModelRowResult,
        onProgress: (result) => {
          if (!mountedRef.current) return;
          next.set(result.identity, result);
          setResults(new Map(next));
        },
      });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (mountedRef.current) {
        setRunning(false);
      }
    }
  };

  const handleDispatch = () => {
    void executeCandidates(candidates);
  };

  const handleRetryFailed = () => {
    if (!results || retryableCandidates.length === 0) return;
    void executeCandidates(retryableCandidates, results, true);
  };

  if (selectedRows.length === 0 && !open) {
    return null;
  }

  const canConfirm =
    !running &&
    !disabled &&
    eligibleCandidates.length > 0 &&
    promptText.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {selectedRows.length > 0 && !isManagedOnly && (
        <DialogTrigger asChild>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 sm:min-h-9"
            disabled={disabled || running}
            data-web-shell-overview-pr-batch-trigger
          >
            <SendIcon className="size-3.5 shrink-0" aria-hidden="true" />
            {t('sessionsOverview.prBatch.trigger')}
          </Button>
        </DialogTrigger>
      )}
      <DialogContent
        className="flex flex-col bg-background sm:max-w-2xl"
        showCloseButton={!running}
        data-web-shell-overview-pr-batch-dialog
      >
        <DialogHeader className="pe-8">
          <DialogTitle>{t('sessionsOverview.prBatch.title')}</DialogTitle>
          <DialogDescription>
            {t('sessionsOverview.prBatch.description')}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground">
              {t('sessionsOverview.prBatch.templateLabel')}
            </span>
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label={t('sessionsOverview.prBatch.templateLabel')}
            >
              {OVERVIEW_PR_BATCH_TEMPLATES.map((template) => {
                const active = templateId === template.id;
                return (
                  <Button
                    key={template.id}
                    type="button"
                    size="sm"
                    variant={active ? 'secondary' : 'outline'}
                    aria-pressed={active}
                    disabled={running || Boolean(results)}
                    className="h-auto min-h-10 px-2.5 py-1 text-xs sm:min-h-7"
                    data-web-shell-pr-batch-template={template.id}
                    onClick={() => {
                      setTemplateId(template.id);
                      setPromptText(template.prompt);
                    }}
                  >
                    {t(`sessionsOverview.prBatch.template.${template.id}`)}
                  </Button>
                );
              })}
              {templateId === 'custom' && (
                <Badge variant="secondary">
                  {t('sessionsOverview.prBatch.template.custom')}
                </Badge>
              )}
            </div>
          </div>

          <label
            htmlFor={promptFieldId}
            className="flex flex-col gap-1 text-xs font-medium text-foreground"
          >
            {t('sessionsOverview.prBatch.promptLabel')}
            <Textarea
              id={promptFieldId}
              value={promptText}
              disabled={running || Boolean(results)}
              rows={3}
              placeholder={t('sessionsOverview.prBatch.promptPlaceholder')}
              className="text-sm font-normal"
              data-web-shell-pr-batch-prompt
              onChange={(event) => {
                setTemplateId('custom');
                setPromptText(event.target.value);
              }}
            />
          </label>

          <label
            htmlFor={modelFieldId}
            className="flex flex-col gap-1 text-xs font-medium text-foreground"
          >
            {t('sessionsOverview.prBatch.modelLabel')}
            <select
              id={modelFieldId}
              className={selectClass}
              disabled={running || Boolean(results)}
              value={targetModelKey}
              data-web-shell-pr-batch-model
              onChange={(event) => setTargetModelKey(event.target.value)}
            >
              <option value="">
                {t('sessionsOverview.prBatch.keepCurrentModel')}
              </option>
              {modelRoutes.map((route) => (
                <option key={route.key} value={route.key}>
                  {formatRouteLabel(route)}
                </option>
              ))}
            </select>
            <span className="text-xs font-normal text-muted-foreground">
              {t('sessionsOverview.prBatch.modelHint')}
            </span>
          </label>

          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">
                {t('sessionsOverview.prBatch.sessionsLabel', {
                  count: candidates.length,
                })}
              </span>
              {summaryStats && (
                <span
                  className="text-muted-foreground tabular-nums"
                  role="status"
                  data-web-shell-pr-batch-summary
                >
                  {t('sessionsOverview.prBatch.summary', summaryStats)}
                </span>
              )}
            </div>
            <ul
              className="max-h-56 divide-y overflow-y-auto rounded-md border px-2 text-xs [overflow-wrap:anywhere]"
              aria-live="polite"
              data-web-shell-pr-batch-list
            >
              {candidates.map((item) => {
                const outcome = results?.get(item.identity);
                const statusLabel = outcome
                  ? outcome.status === 'skipped' && outcome.skipReason
                    ? t(`sessionsOverview.prBatch.skip.${outcome.skipReason}`)
                    : t(`sessionsOverview.prBatch.status.${outcome.status}`)
                  : item.eligible
                    ? t('sessionsOverview.prBatch.status.eligible')
                    : t(`sessionsOverview.prBatch.skip.${item.skipReason!}`);
                const failureDetail =
                  outcome?.status === 'failed' || outcome?.status === 'pending'
                    ? outcome.failureStage === 'model_switch'
                      ? t(
                          outcome.status === 'pending'
                            ? 'sessionsOverview.prBatch.pending.modelSwitch'
                            : 'sessionsOverview.prBatch.fail.modelSwitch',
                        )
                      : t(
                          outcome.status === 'pending'
                            ? 'sessionsOverview.prBatch.pending.prompt'
                            : 'sessionsOverview.prBatch.fail.prompt',
                        )
                    : undefined;
                const statusTone =
                  outcome?.status === 'failed'
                    ? 'text-destructive'
                    : outcome?.status === 'pending'
                      ? 'text-amber-600 dark:text-amber-400'
                      : outcome?.status === 'succeeded'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : !item.eligible || outcome?.status === 'aborted'
                          ? 'text-muted-foreground'
                          : 'text-foreground';

                return (
                  <li
                    key={item.identity}
                    className="flex flex-col gap-0.5 py-2"
                    data-web-shell-pr-batch-item={item.card.sessionId}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <strong className="truncate font-medium">
                          {item.card.label}
                        </strong>
                        {item.prNumbers.map((num) => (
                          <Badge key={num} variant="outline">
                            #{num}
                          </Badge>
                        ))}
                        <Badge variant="secondary">
                          {t(`sessionsOverview.status.${item.card.status}`)}
                        </Badge>
                      </div>
                      <span className={`font-medium ${statusTone}`}>
                        {statusLabel}
                      </span>
                    </div>
                    {failureDetail && (
                      <div
                        className={
                          outcome?.status === 'pending'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-destructive'
                        }
                      >
                        {failureDetail}
                        {outcome?.error ? `: ${outcome.error}` : ''}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </div>

        <DialogFooter className="shrink-0">
          {running ? (
            <Button
              type="button"
              variant="destructive"
              className="min-h-11 sm:min-h-9"
              data-web-shell-pr-batch-abort
              onClick={() => abortRef.current?.abort()}
            >
              <SquareIcon className="size-3.5 shrink-0" aria-hidden="true" />
              {t('sessionsOverview.prBatch.abort')}
            </Button>
          ) : results ? (
            retryableCandidates.length > 0 && (
              <Button
                type="button"
                className="min-h-11 sm:min-h-9"
                disabled={disabled}
                data-web-shell-pr-batch-retry
                onClick={handleRetryFailed}
              >
                {t('sessionsOverview.prBatch.retryFailed', {
                  count: retryableCandidates.length,
                })}
              </Button>
            )
          ) : (
            <Button
              type="button"
              className="min-h-11 sm:min-h-9"
              disabled={!canConfirm}
              data-web-shell-pr-batch-confirm
              onClick={handleDispatch}
            >
              {t('sessionsOverview.prBatch.confirm', {
                count: eligibleCandidates.length,
              })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
