/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FolderIcon,
  GitPullRequestIcon,
  HelpCircleIcon,
  Loader2Icon,
  MessageSquareIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SkipForwardIcon,
  XIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonPendingPermissionInteraction,
  DaemonPendingUserQuestionInteraction,
  DaemonSessionSummary,
  PermissionResponse,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { isExternalOpenUrl } from '../../utils/externalOpen';
import { canonicalSessionPrUrl } from '../../utils/pr-command';
import { useSessionCatalogController } from '../../session-catalog/session-catalog-hooks';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '../ui/drawer';
import { submitAttentionPermissionDecision } from './triage-actions';
import {
  resolvePermissionActionOptions,
  sanitizeTriageText,
  type AttentionItem,
  type AttentionItemKind,
  type AttentionTurnError,
} from './triage-model';

export interface AttentionQueueDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: readonly AttentionItem[];
  preferredKind?: AttentionItemKind;
  onOpenSession: (sessionId: string, workspaceCwd: string) => void;
  onOpenPrTriage?: () => void;
}

interface HydratedSessionDetail {
  sessionId: string;
  fetched: true;
  permission?: DaemonPendingPermissionInteraction;
  question?: DaemonPendingUserQuestionInteraction;
  turnError?: AttentionTurnError;
}

function summarizeActionInput(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return typeof input === 'string' ? sanitizeTriageText(input) : '';
  }
  const record = input as Record<string, unknown>;
  for (const key of ['command', 'file_path', 'path', 'url', 'pattern']) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) {
      return sanitizeTriageText(val);
    }
  }
  try {
    const serialized = JSON.stringify(record);
    if (!serialized || serialized === '{}') return '';
    const cleaned = sanitizeTriageText(serialized);
    return cleaned.length > 260 ? `${cleaned.slice(0, 260)}…` : cleaned;
  } catch {
    return '';
  }
}

function hydrateDetailFromSummary(
  summary: DaemonSessionSummary,
): HydratedSessionDetail {
  const interactions = summary.pendingInteractions ?? [];
  const permission = interactions.find(
    (entry): entry is DaemonPendingPermissionInteraction =>
      entry.kind === 'permission',
  );
  const question = interactions.find(
    (entry): entry is DaemonPendingUserQuestionInteraction =>
      entry.kind === 'user_question',
  );
  return {
    sessionId: summary.sessionId,
    fetched: true,
    ...(permission ? { permission } : {}),
    ...(question ? { question } : {}),
    ...(summary.turnError ? { turnError: summary.turnError } : {}),
  };
}

export function AttentionQueueDrawer({
  open,
  onOpenChange,
  items,
  preferredKind,
  onOpenSession,
  onOpenPrTriage,
}: AttentionQueueDrawerProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const openExternal = useExternalLinkOpener();
  const catalogController = useSessionCatalogController(workspace.client);

  const [skippedIds, setSkippedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [resolvedIds, setResolvedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hydratedByItemId, setHydratedByItemId] = useState<
    Record<string, HydratedSessionDetail>
  >({});
  const [hydratingItemId, setHydratingItemId] = useState<string | null>(null);
  const [hydrateErrorItemId, setHydrateErrorItemId] = useState<string | null>(
    null,
  );
  const [hydrateNonce, setHydrateNonce] = useState(0);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [voteNotice, setVoteNotice] = useState<{
    itemId: string;
    tone: 'error' | 'info';
    text: string;
  } | null>(null);

  const wasOpenRef = useRef(false);
  const hydrationGenRef = useRef(0);

  // Drop resolved/skipped markers once the upstream catalog removes those items.
  useEffect(() => {
    const liveIds = new Set(items.map((item) => item.id));
    setSkippedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (liveIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
    setResolvedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (liveIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
    setHydratedByItemId((prev) => {
      let changed = false;
      const next: Record<string, HydratedSessionDetail> = {};
      for (const [id, detail] of Object.entries(prev)) {
        if (liveIds.has(id)) next[id] = detail;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [items]);

  const unskippedItems = useMemo(
    () =>
      items.filter(
        (item) => !resolvedIds.has(item.id) && !skippedIds.has(item.id),
      ),
    [items, resolvedIds, skippedIds],
  );

  const skippedCount = useMemo(
    () =>
      items.filter(
        (item) => !resolvedIds.has(item.id) && skippedIds.has(item.id),
      ).length,
    [items, resolvedIds, skippedIds],
  );

  // Focus preferred category when drawer opens.
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) return;
    if (justOpened) {
      setVoteNotice(null);
      if (preferredKind) {
        const match = unskippedItems.find(
          (item) => item.kind === preferredKind,
        );
        if (match) {
          setActiveId(match.id);
          return;
        }
      }
      setActiveId(unskippedItems[0]?.id ?? null);
    }
  }, [open, preferredKind, unskippedItems]);

  const activeIndex = useMemo(() => {
    if (unskippedItems.length === 0) return -1;
    if (!activeId) return 0;
    const found = unskippedItems.findIndex((item) => item.id === activeId);
    return found >= 0 ? found : 0;
  }, [activeId, unskippedItems]);

  const activeItem = activeIndex >= 0 ? unskippedItems[activeIndex] : undefined;

  useEffect(() => {
    if (activeItem && activeItem.id !== activeId) {
      setActiveId(activeItem.id);
    }
  }, [activeId, activeItem]);

  const hydrated = activeItem ? hydratedByItemId[activeItem.id] : undefined;
  const resolvedPermission = activeItem?.permission ?? hydrated?.permission;
  const resolvedQuestion = activeItem?.question ?? hydrated?.question;
  const resolvedTurnError = activeItem?.turnError ?? hydrated?.turnError;

  const needsHydration = Boolean(
    open &&
      activeItem &&
      !hydrated?.fetched &&
      ((activeItem.kind === 'permission' && !activeItem.permission) ||
        (activeItem.kind === 'question' && !activeItem.question) ||
        (activeItem.kind === 'turn_error' && !activeItem.turnError)) &&
      typeof workspace.client.sessionStatus === 'function',
  );

  // Live-state ticks rebuild every queue item, so the read is keyed on the
  // item's stable id: an unrelated volatile patch must not cancel an in-flight
  // hydration and leave the card stuck loading.
  const activeItemRef = useRef(activeItem);
  activeItemRef.current = activeItem;
  const activeItemId = activeItem?.id ?? null;

  useEffect(() => {
    const targetItem = activeItemRef.current;
    if (!needsHydration || !targetItem) return;
    const gen = ++hydrationGenRef.current;
    setHydratingItemId(targetItem.id);
    setHydrateErrorItemId((prev) => (prev === targetItem.id ? null : prev));

    void workspace.client
      .sessionStatus(targetItem.sessionId)
      .then((summary) => {
        if (hydrationGenRef.current !== gen) return;
        const detail = hydrateDetailFromSummary(summary);
        setHydratedByItemId((prev) => ({ ...prev, [targetItem.id]: detail }));
        setHydratingItemId((prev) => (prev === targetItem.id ? null : prev));
      })
      .catch(() => {
        if (hydrationGenRef.current !== gen) return;
        setHydratingItemId((prev) => (prev === targetItem.id ? null : prev));
        setHydrateErrorItemId(targetItem.id);
      });
  }, [activeItemId, hydrateNonce, needsHydration, workspace.client]);

  const advanceAfter = useCallback(
    (itemId: string) => {
      const idx = unskippedItems.findIndex((item) => item.id === itemId);
      const remaining = unskippedItems.filter((item) => item.id !== itemId);
      if (remaining.length === 0) {
        setActiveId(null);
        return;
      }
      const nextIndex = idx >= 0 && idx < remaining.length ? idx : 0;
      setActiveId(remaining[nextIndex]?.id ?? null);
    },
    [unskippedItems],
  );

  const handlePrev = useCallback(() => {
    if (unskippedItems.length <= 1 || activeIndex < 0) return;
    const prevIdx =
      (activeIndex - 1 + unskippedItems.length) % unskippedItems.length;
    setVoteNotice(null);
    setActiveId(unskippedItems[prevIdx]?.id ?? null);
  }, [activeIndex, unskippedItems]);

  const handleNext = useCallback(() => {
    if (unskippedItems.length <= 1 || activeIndex < 0) return;
    const nextIdx = (activeIndex + 1) % unskippedItems.length;
    setVoteNotice(null);
    setActiveId(unskippedItems[nextIdx]?.id ?? null);
  }, [activeIndex, unskippedItems]);

  const handleSkip = useCallback(() => {
    if (!activeItem) return;
    const currentId = activeItem.id;
    setVoteNotice(null);
    setSkippedIds((prev) => {
      const next = new Set(prev);
      next.add(currentId);
      return next;
    });
    advanceAfter(currentId);
  }, [activeItem, advanceAfter]);

  const handleRestoreSkipped = useCallback(() => {
    setSkippedIds(new Set());
    setVoteNotice(null);
  }, []);

  const handlePermissionVote = useCallback(
    async (
      item: AttentionItem,
      requestId: string,
      response: PermissionResponse,
    ) => {
      setSubmittingId(item.id);
      setVoteNotice(null);
      try {
        const result = await submitAttentionPermissionDecision({
          client: workspace.client,
          capabilities: workspace.capabilities,
          sessionId: item.sessionId,
          requestId,
          response,
        });
        if (item.workspaceCwd) {
          catalogController.refreshWorkspace(item.workspaceCwd);
        }
        setResolvedIds((prev) => {
          const next = new Set(prev);
          next.add(item.id);
          return next;
        });
        setHydratedByItemId((prev) => {
          if (!(item.id in prev)) return prev;
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
        if (!result.accepted) {
          setVoteNotice({
            itemId: item.id,
            tone: 'info',
            text: t('triage.attention.alreadyResolved'),
          });
        }
        advanceAfter(item.id);
      } catch {
        setVoteNotice({
          itemId: item.id,
          tone: 'error',
          text: t('triage.attention.voteFailed'),
        });
      } finally {
        setSubmittingId((prev) => (prev === item.id ? null : prev));
      }
    },
    [
      advanceAfter,
      catalogController,
      t,
      workspace.capabilities,
      workspace.client,
    ],
  );

  const handleJumpToSession = useCallback(
    (item: AttentionItem) => {
      onOpenChange(false);
      onOpenSession(item.sessionId, item.workspaceCwd);
    },
    [onOpenChange, onOpenSession],
  );

  const renderKindBadge = (kind: AttentionItemKind) => {
    const label = t(`triage.attention.kind.${kind}`);
    if (kind === 'permission') {
      return (
        <Badge
          variant="outline"
          className="border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-200"
        >
          <ShieldAlertIcon aria-hidden="true" />
          <span>{label}</span>
        </Badge>
      );
    }
    if (kind === 'question') {
      return (
        <Badge
          variant="outline"
          className="border-sky-500/40 bg-sky-500/12 text-sky-800 dark:text-sky-200"
        >
          <HelpCircleIcon aria-hidden="true" />
          <span>{label}</span>
        </Badge>
      );
    }
    if (kind === 'turn_error') {
      return (
        <Badge variant="destructive">
          <AlertTriangleIcon aria-hidden="true" />
          <span>{label}</span>
        </Badge>
      );
    }
    return (
      <Badge
        variant="outline"
        className="border-violet-500/40 bg-violet-500/12 text-violet-800 dark:text-violet-200"
      >
        <GitPullRequestIcon aria-hidden="true" />
        <span>{label}</span>
      </Badge>
    );
  };

  const renderCardBody = (item: AttentionItem) => {
    const isHydrating = hydratingItemId === item.id;
    const hydrationFailed = hydrateErrorItemId === item.id;
    const isSubmitting = submittingId === item.id;

    if (item.kind === 'permission') {
      if (isHydrating) {
        return (
          <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 p-4 text-sm text-muted-foreground">
            <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            <span>{t('triage.attention.loadingDetail')}</span>
          </div>
        );
      }
      if (!resolvedPermission) {
        return (
          <div className="space-y-3 rounded-lg border border-border bg-muted/40 p-4">
            <p className="text-sm font-medium text-foreground">
              {hydrated?.fetched
                ? t('triage.attention.alreadyResolved')
                : t('triage.attention.permissionFallbackTitle')}
            </p>
            {hydrationFailed && (
              <p className="text-xs text-destructive">
                {t('triage.attention.loadDetailFailed')}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {hydrationFailed && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setHydratedByItemId((prev) => {
                      const next = { ...prev };
                      delete next[item.id];
                      return next;
                    });
                    setHydrateNonce((n) => n + 1);
                  }}
                  className="min-h-[44px] h-auto px-3 py-2"
                >
                  <RotateCcwIcon className="size-4" aria-hidden="true" />
                  <span>{t('triage.attention.retryLoad')}</span>
                </Button>
              )}
              <Button
                type="button"
                onClick={() => handleJumpToSession(item)}
                className="min-h-[44px] h-auto flex-1 px-4 py-2"
              >
                <MessageSquareIcon className="size-4" aria-hidden="true" />
                <span>{t('triage.attention.openSessionAction')}</span>
              </Button>
            </div>
          </div>
        );
      }

      const actionTitle =
        sanitizeTriageText(resolvedPermission.action?.title) ||
        sanitizeTriageText(resolvedPermission.action?.type) ||
        t('triage.attention.permissionFallbackTitle');
      const inputPreview = summarizeActionInput(
        resolvedPermission.action?.input,
      );
      const parsedOptions = resolvePermissionActionOptions(
        resolvedPermission.options ?? [],
      );
      const hasExplicitOptions = parsedOptions.all.length > 0;

      return (
        <div
          className="space-y-3 rounded-xl border border-border bg-card p-4"
          data-testid="attention-permission-card"
        >
          <div className="space-y-1">
            <p className="text-sm font-semibold text-foreground break-words">
              {actionTitle}
            </p>
            {inputPreview && (
              <pre className="max-h-36 overflow-auto rounded-lg bg-muted p-2.5 font-mono text-xs text-foreground whitespace-pre-wrap break-all">
                {inputPreview}
              </pre>
            )}
          </div>

          {voteNotice && voteNotice.itemId === item.id && (
            <p
              role="status"
              className={
                voteNotice.tone === 'error'
                  ? 'text-xs text-destructive'
                  : 'text-xs text-muted-foreground'
              }
            >
              {voteNotice.text}
            </p>
          )}

          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {hasExplicitOptions ? (
              parsedOptions.all.map((opt) => {
                const isDeny = opt === parsedOptions.deny;
                const isPrimaryApprove = opt === parsedOptions.approve;
                const label =
                  sanitizeTriageText(opt.label) ||
                  (isDeny
                    ? t('triage.attention.deny')
                    : t('triage.attention.approve'));
                return (
                  <Button
                    key={opt.optionId}
                    type="button"
                    data-testid={`attention-permission-option-${opt.optionId}`}
                    variant={
                      isPrimaryApprove
                        ? 'default'
                        : isDeny
                          ? 'destructive'
                          : 'outline'
                    }
                    disabled={isSubmitting}
                    onClick={() =>
                      void handlePermissionVote(
                        item,
                        resolvedPermission.requestId,
                        {
                          outcome: {
                            outcome: 'selected',
                            optionId: opt.optionId,
                          },
                        },
                      )
                    }
                    className="min-h-[44px] h-auto flex-1 px-4 py-2 text-sm"
                  >
                    {isSubmitting && isPrimaryApprove
                      ? t('triage.attention.submitting')
                      : label}
                  </Button>
                );
              })
            ) : (
              <Button
                type="button"
                variant="destructive"
                data-testid="attention-permission-cancel-btn"
                disabled={isSubmitting}
                onClick={() =>
                  void handlePermissionVote(
                    item,
                    resolvedPermission.requestId,
                    {
                      outcome: { outcome: 'cancelled' },
                    },
                  )
                }
                className="min-h-[44px] h-auto flex-1 px-4 py-2 text-sm"
              >
                {t('triage.attention.deny')}
              </Button>
            )}
          </div>

          <Button
            type="button"
            variant="ghost"
            data-testid="attention-open-session-btn"
            onClick={() => handleJumpToSession(item)}
            className="min-h-[44px] h-auto w-full px-3 py-2 text-xs text-muted-foreground"
          >
            <MessageSquareIcon className="size-3.5" aria-hidden="true" />
            <span>{t('triage.attention.openSessionAction')}</span>
          </Button>
        </div>
      );
    }

    if (item.kind === 'question') {
      const questions = resolvedQuestion?.questions ?? [];
      return (
        <div
          className="space-y-3 rounded-xl border border-border bg-card p-4"
          data-testid="attention-question-card"
        >
          {isHydrating ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
              <span>{t('triage.attention.loadingDetail')}</span>
            </div>
          ) : questions.length > 0 ? (
            <div className="space-y-2">
              {questions.slice(0, 3).map((q, idx) => (
                <div
                  key={`${q.header ?? 'q'}-${idx}`}
                  className="rounded-lg bg-muted/50 p-2.5"
                >
                  {q.header && (
                    <p className="text-xs font-medium text-muted-foreground">
                      {sanitizeTriageText(q.header)}
                    </p>
                  )}
                  <p className="text-sm text-foreground break-words">
                    {sanitizeTriageText(q.question)}
                  </p>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-foreground">
              {t('triage.attention.questionFallback')}
            </p>
          )}
          <Button
            type="button"
            data-testid="attention-open-session-btn"
            onClick={() => handleJumpToSession(item)}
            className="min-h-[44px] h-auto w-full px-4 py-2"
          >
            <MessageSquareIcon className="size-4" aria-hidden="true" />
            <span>{t('triage.attention.answerInSession')}</span>
          </Button>
        </div>
      );
    }

    if (item.kind === 'turn_error') {
      const errText = sanitizeTriageText(resolvedTurnError?.message);
      return (
        <div
          className="space-y-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4"
          data-testid="attention-error-card"
        >
          {isHydrating ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
              <span>{t('triage.attention.loadingDetail')}</span>
            </div>
          ) : (
            <p className="text-sm text-foreground break-words">
              {errText || t('triage.attention.errorFallback')}
            </p>
          )}
          <Button
            type="button"
            data-testid="attention-open-session-btn"
            onClick={() => handleJumpToSession(item)}
            className="min-h-[44px] h-auto w-full px-4 py-2"
          >
            <MessageSquareIcon className="size-4" aria-hidden="true" />
            <span>{t('triage.attention.inspectErrorInSession')}</span>
          </Button>
        </div>
      );
    }

    // pr_decision
    const pr = item.pr;
    const prAttention = item.prAttention;
    const prHref = pr ? canonicalSessionPrUrl(pr.url) : '';
    const externalSafe = Boolean(prHref && isExternalOpenUrl(prHref));

    return (
      <div
        className="space-y-3 rounded-xl border border-border bg-card p-4"
        data-testid="attention-pr-card"
      >
        {pr && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground">
              {t('triage.attention.prSummary', { number: pr.number })}
            </span>
            {prAttention?.reviewDecision === 'changes_requested' && (
              <Badge variant="destructive">
                {t('sidebar.sessionPrChangesRequested')}
              </Badge>
            )}
            {prAttention && prAttention.unresolvedReviewThreadsCount > 0 && (
              <Badge
                variant="outline"
                className="border-amber-500/40 text-amber-800 dark:text-amber-200"
              >
                {prAttention.unresolvedReviewThreadsTruncated
                  ? t('sidebar.sessionPrUnresolvedThreadsOverflow', {
                      count: prAttention.unresolvedReviewThreadsCount,
                    })
                  : t('sidebar.sessionPrUnresolvedThreads', {
                      count: prAttention.unresolvedReviewThreadsCount,
                    })}
              </Badge>
            )}
            {item.prHasConflict && (
              <Badge variant="destructive">
                {t('sidebar.sessionPrConflict')}
              </Badge>
            )}
            {prAttention?.hasFailingCi && (
              <Badge variant="destructive">
                {t('sidebar.sessionPrCiFailedCount', {
                  count: Math.max(1, prAttention.failingChecksCount),
                })}
              </Badge>
            )}
          </div>
        )}
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            type="button"
            data-testid="attention-open-session-btn"
            onClick={() => handleJumpToSession(item)}
            className="min-h-[44px] h-auto flex-1 px-4 py-2"
          >
            <MessageSquareIcon className="size-4" aria-hidden="true" />
            <span>{t('triage.attention.openSessionAction')}</span>
          </Button>
          {externalSafe && (
            <Button
              asChild
              variant="outline"
              className="min-h-[44px] h-auto flex-1 px-4 py-2"
            >
              <a
                href={prHref}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => {
                  openExternal(event, prHref);
                }}
              >
                <ExternalLinkIcon className="size-4" aria-hidden="true" />
                <span>{t('triage.panel.openExternal')}</span>
              </a>
            </Button>
          )}
        </div>
        {onOpenPrTriage && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              onOpenChange(false);
              onOpenPrTriage();
            }}
            className="min-h-[44px] h-auto w-full px-3 py-2 text-xs text-muted-foreground"
          >
            <GitPullRequestIcon className="size-3.5" aria-hidden="true" />
            <span>{t('triage.attention.openPrTriage')}</span>
          </Button>
        )}
      </div>
    );
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent
        data-testid="attention-queue-drawer"
        className="mx-auto max-h-[88vh] w-full max-w-xl"
      >
        <DrawerHeader className="flex flex-row items-center justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0">
            <DrawerTitle className="flex items-center gap-2 text-base">
              <span>{t('triage.attention.drawerTitle')}</span>
              {unskippedItems.length > 0 && (
                <Badge
                  variant="secondary"
                  data-testid="attention-queue-progress"
                >
                  {t('triage.attention.progress', {
                    current: activeIndex + 1,
                    total: unskippedItems.length,
                  })}
                </Badge>
              )}
            </DrawerTitle>
            <DrawerDescription className="sr-only">
              {t('triage.attention.barRegion')}
            </DrawerDescription>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('triage.attention.close')}
            onClick={() => onOpenChange(false)}
            className="min-h-[44px] min-w-[44px] shrink-0"
          >
            <XIcon className="size-4" aria-hidden="true" />
          </Button>
        </DrawerHeader>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {activeItem ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                {renderKindBadge(activeItem.kind)}
                {activeItem.workspaceLabel && (
                  <span className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                    <FolderIcon
                      className="size-3 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="truncate">
                      {activeItem.workspaceLabel}
                    </span>
                  </span>
                )}
              </div>
              <h3 className="text-sm font-medium text-foreground break-words">
                {activeItem.sessionTitle ||
                  t('triage.attention.untitledSession')}
              </h3>
              {renderCardBody(activeItem)}
            </div>
          ) : (
            <div
              className="flex flex-col items-center gap-3 py-8 text-center"
              data-testid="attention-queue-empty-state"
            >
              <CheckCircle2Icon
                className="size-10 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="text-base font-semibold text-foreground">
                  {t('triage.attention.allClearTitle')}
                </p>
                <p className="text-sm text-muted-foreground">
                  {skippedCount > 0
                    ? t('triage.attention.allSkippedBody', {
                        count: skippedCount,
                      })
                    : t('triage.attention.allClearBody')}
                </p>
              </div>
              {skippedCount > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  data-testid="attention-restore-skipped-btn"
                  onClick={handleRestoreSkipped}
                  className="min-h-[44px] h-auto px-4 py-2"
                >
                  <RotateCcwIcon className="size-4" aria-hidden="true" />
                  <span>
                    {t('triage.attention.restoreSkipped', {
                      count: skippedCount,
                    })}
                  </span>
                </Button>
              )}
            </div>
          )}
        </div>

        <DrawerFooter className="flex-row items-center justify-between gap-2 border-t border-border pt-3">
          <Button
            type="button"
            variant="outline"
            data-testid="attention-prev-btn"
            disabled={unskippedItems.length <= 1}
            onClick={handlePrev}
            className="min-h-[44px] h-auto flex-1 px-3 py-2"
          >
            <ChevronLeftIcon
              className="size-4 rtl:-scale-x-100"
              aria-hidden="true"
            />
            <span>{t('triage.attention.prev')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            data-testid="attention-skip-btn"
            disabled={!activeItem}
            onClick={handleSkip}
            className="min-h-[44px] h-auto flex-1 px-3 py-2"
          >
            <SkipForwardIcon className="size-4" aria-hidden="true" />
            <span>{t('triage.attention.skip')}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            data-testid="attention-next-btn"
            disabled={unskippedItems.length <= 1}
            onClick={handleNext}
            className="min-h-[44px] h-auto flex-1 px-3 py-2"
          >
            <span>{t('triage.attention.next')}</span>
            <ChevronRightIcon
              className="size-4 rtl:-scale-x-100"
              aria-hidden="true"
            />
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
