/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { XIcon } from 'lucide-react';
import type {
  DaemonClient,
  DaemonInboxAgentState,
  DaemonInboxAnalysis,
  DaemonInboxEvent,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { isRtlLanguage, useI18n } from '../../i18n';
import { useOverlayLayer } from '../overlays/overlay-stack';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { InboxNumber } from './InboxNumber';
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from '../ui/drawer';
import { Input } from '../ui/input';
import { Spinner } from '../ui/spinner';
import {
  SourcePreview,
  canInspectInboxSource,
  isExecutableAction,
  resolveDefaultModelId,
  riskBadgeVariant,
} from './InboxAgent';
import {
  buildInboxAskContextKey,
  buildInboxAskPrompt,
  hasInboxAskSelection,
  hasInboxAskViewContext,
  type InboxAnalysisRequestGate,
  type InboxAskManualHandoff,
  type InboxAskScope,
  type InboxAskTarget,
} from './inbox-ask-context';
import { analyzeInboxWithBusyRetry } from './inbox-ask-request';
import styles from './InboxAskDrawer.module.css';

export interface InboxAskDrawerProps {
  open: boolean;
  onClose: () => void;
  client: DaemonClient;
  initial: DaemonInboxAgentState & {
    append?: (messages: DaemonInboxAgentState['messages']) => void;
    replace?: (messages: DaemonInboxAgentState['messages']) => void;
  };
  workspaces?: readonly DaemonWorkspaceCapability[];
  scopeDefault?: InboxAskScope;
  target?: InboxAskTarget;
  narrow: boolean;
  analysisSequence?: number;
  advanceAnalysisSequence?: () => number;
  analysisRequestGate?: InboxAnalysisRequestGate;
  onOpenManual?: (handoff: InboxAskManualHandoff) => void;
  allowNumberLink?: boolean;
}

const DEFAULT_VISIBLE_GROUP_EVENTS = 10;
const DEFAULT_VISIBLE_ACTIONS = 8;
const LOAD_MORE_STEP = 10;
const DISPOSITIONS = ['human', 'watch', 'info'] as const;
const QUICK_PROMPT_KEYS = [
  'promptPriority',
  'promptBlockers',
  'promptPrs',
  'promptCleanup',
] as const;

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function formatTimestamp(at: number, language: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  let formatter = dateTimeFormatters.get(language);
  if (!formatter && typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
    formatter = new Intl.DateTimeFormat(language, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    dateTimeFormatters.set(language, formatter);
  }
  return formatter ? formatter.format(date) : date.toLocaleString(language);
}

function resolveInitialScope(
  scopeDefault: InboxAskScope | undefined,
  target: InboxAskTarget | undefined,
): InboxAskScope {
  const hasSelection = hasInboxAskSelection(target);
  const fallback: InboxAskScope = hasInboxAskViewContext(target)
    ? 'view'
    : 'all';
  if (scopeDefault === 'selected') {
    return hasSelection ? 'selected' : fallback;
  }
  if (scopeDefault) return scopeDefault;
  return hasSelection ? 'selected' : 'all';
}

function isImeComposingEscape(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function describeContext(
  scope: InboxAskScope,
  target: InboxAskTarget | undefined,
): string | null {
  const unique = (candidates: Array<string | undefined>): string | null => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const candidate of candidates) {
      const value = candidate?.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out.length > 0 ? out.join(' · ') : null;
  };
  if (scope === 'view') {
    return unique([
      target?.view,
      target?.filter,
      target?.binding,
      target?.workspaceId,
      target?.searchQuery,
    ]);
  }
  if (scope === 'selected' && target?.selected) {
    const primary =
      target.selected.title?.trim() ||
      target.selected.summary?.trim() ||
      target.selected.sessionId?.trim() ||
      target.selected.eventIds?.find((id) => id.trim())?.trim();
    return unique([primary, target.selected.id, target.selected.workspaceId]);
  }
  return null;
}

export function InboxAskDrawer({
  open,
  onClose,
  client,
  initial,
  workspaces,
  scopeDefault,
  target,
  narrow,
  analysisSequence,
  advanceAnalysisSequence,
  analysisRequestGate,
  onOpenManual,
  allowNumberLink = false,
}: InboxAskDrawerProps) {
  const { language, t } = useI18n();
  const isRtl = isRtlLanguage(language);
  const ask = (key: string) => t(`eventInbox.ask.${key}`);

  const hasSelection = hasInboxAskSelection(target);
  const fallbackScope: InboxAskScope = hasInboxAskViewContext(target)
    ? 'view'
    : 'all';

  const [scope, setScope] = useState<InboxAskScope>(() =>
    resolveInitialScope(scopeDefault, target),
  );
  const [model, setModel] = useState<string>(() =>
    resolveDefaultModelId(initial),
  );
  const userSelectedModelRef = useRef(false);
  const [question, setQuestion] = useState('');
  const [askedQuestion, setAskedQuestion] = useState<string | null>(null);
  const [result, setResult] = useState<DaemonInboxAnalysis>();
  const [resultModel, setResultModel] = useState('');
  const [source, setSource] = useState<DaemonInboxEvent>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [expandedGroupKeys, setExpandedGroupKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [actionsLimit, setActionsLimit] = useState(DEFAULT_VISIBLE_ACTIONS);

  const pendingRef = useRef<AbortController | null>(null);
  const requestGenRef = useRef(0);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const wasOpenRef = useRef(open);
  const inputRef = useRef<HTMLInputElement>(null);
  const previousSelectedModelRef = useRef<string | null>(null);
  const hadSourcePreviewRef = useRef(false);
  const resultSequenceRef = useRef<number | undefined>(undefined);
  const latestSequenceRef = useRef(analysisSequence ?? 0);
  latestSequenceRef.current = analysisSequence ?? latestSequenceRef.current;

  const abortInFlight = useCallback(() => {
    requestGenRef.current += 1;
    pendingRef.current?.abort();
    pendingRef.current = null;
    if (mountedRef.current) setBusy(false);
  }, []);

  const clearResult = useCallback(() => {
    setResult(undefined);
    setResultModel('');
    resultSequenceRef.current = undefined;
    setAskedQuestion(null);
    setSource(undefined);
    setFailed(false);
    setExpandedGroupKeys(new Set());
    setActionsLimit(DEFAULT_VISIBLE_ACTIONS);
  }, []);

  useOverlayLayer({
    band: 'drawer',
    active: open,
    preserveImeEscape: true,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestGenRef.current += 1;
      pendingRef.current?.abort();
      pendingRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      abortInFlight();
      setSource(undefined);
    } else if (!wasOpenRef.current) {
      setScope(resolveInitialScope(scopeDefault, target));
      setFailed(false);
    }
    wasOpenRef.current = open;
  }, [abortInFlight, open, scopeDefault, target]);

  useEffect(() => {
    abortInFlight();
    clearResult();
  }, [abortInFlight, clearResult, client]);

  useEffect(() => {
    const stillValid = Boolean(
      model && initial.models.some((entry) => entry.id === model),
    );
    if (stillValid) return;
    if (model) {
      userSelectedModelRef.current = false;
      setModel(resolveDefaultModelId(initial));
      return;
    }
    if (!userSelectedModelRef.current) {
      const next = resolveDefaultModelId(initial);
      if (next) setModel(next);
    }
  }, [initial, model]);

  const effectiveScope: InboxAskScope =
    scope === 'selected' && !hasSelection ? fallbackScope : scope;
  const selectedModel = initial.models.some((entry) => entry.id === model)
    ? model
    : '';
  const hasModels = initial.models.length > 0;
  const canSubmit = Boolean(selectedModel && question.trim());

  useEffect(() => {
    if (previousSelectedModelRef.current === null) {
      previousSelectedModelRef.current = selectedModel;
      return;
    }
    if (previousSelectedModelRef.current === selectedModel) return;
    previousSelectedModelRef.current = selectedModel;
    abortInFlight();
    clearResult();
  }, [abortInFlight, clearResult, selectedModel]);

  useEffect(() => {
    if (analysisSequence === undefined) return;
    if (resultSequenceRef.current === analysisSequence) return;
    abortInFlight();
    clearResult();
  }, [abortInFlight, clearResult, analysisSequence]);

  const contextKey = buildInboxAskContextKey(effectiveScope, target);
  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;
  const previousContextKeyRef = useRef(contextKey);
  useEffect(() => {
    if (previousContextKeyRef.current === contextKey) return;
    previousContextKeyRef.current = contextKey;
    abortInFlight();
    clearResult();
  }, [abortInFlight, clearResult, contextKey]);

  const handleClose = useCallback(() => {
    abortInFlight();
    if (openRef.current) onClose();
  }, [abortInFlight, onClose]);

  const submit = useCallback(
    async (rawQuestion: string) => {
      if (!selectedModel) return;
      const submittedModel = selectedModel;
      const trimmed = rawQuestion.trim();
      const prompt = buildInboxAskPrompt(trimmed, effectiveScope, target);
      if (!prompt) return;

      requestGenRef.current += 1;
      const gen = requestGenRef.current;
      pendingRef.current?.abort();
      const submittedContextKey = buildInboxAskContextKey(
        effectiveScope,
        target,
      );

      const controller = new AbortController();
      const requestToken = analysisRequestGate?.begin(controller);
      pendingRef.current = controller;
      setBusy(true);
      setFailed(false);

      try {
        const reply = await analyzeInboxWithBusyRetry(
          client,
          { modelServiceId: submittedModel, question: prompt },
          controller.signal,
          {
            canRetry: () =>
              requestGenRef.current === gen &&
              contextKeyRef.current === submittedContextKey &&
              mountedRef.current &&
              openRef.current &&
              (requestToken === undefined ||
                analysisRequestGate?.isCurrent(requestToken) !== false),
          },
        );
        if (
          controller.signal.aborted ||
          requestGenRef.current !== gen ||
          contextKeyRef.current !== submittedContextKey ||
          !mountedRef.current ||
          !openRef.current ||
          (requestToken !== undefined &&
            !analysisRequestGate?.isCurrent(requestToken))
        ) {
          return;
        }
        const committedSequence = advanceAnalysisSequence?.();
        resultSequenceRef.current =
          committedSequence ??
          (analysisSequence !== undefined
            ? latestSequenceRef.current
            : undefined);
        const turn = [
          { role: 'user' as const, text: trimmed },
          { role: 'assistant' as const, text: reply.answer },
        ];
        if (reply.reset) initial.replace?.(turn);
        else initial.append?.(turn);
        setResult(reply);
        setResultModel(submittedModel);
        setAskedQuestion(trimmed);
        setQuestion((current) => (current === rawQuestion ? '' : current));
        setExpandedGroupKeys(new Set());
        setActionsLimit(DEFAULT_VISIBLE_ACTIONS);
        inputRef.current?.focus();
      } catch {
        if (
          !controller.signal.aborted &&
          requestGenRef.current === gen &&
          mountedRef.current &&
          openRef.current &&
          (requestToken === undefined ||
            analysisRequestGate?.isCurrent(requestToken))
        ) {
          setFailed(true);
        }
      } finally {
        if (requestToken !== undefined) {
          analysisRequestGate?.end(requestToken);
        }
        if (pendingRef.current === controller) {
          pendingRef.current = null;
          if (mountedRef.current) setBusy(false);
        }
      }
    },
    [
      analysisSequence,
      analysisRequestGate,
      client,
      effectiveScope,
      initial,
      advanceAnalysisSequence,
      selectedModel,
      target,
    ],
  );

  const eventsById = useMemo(
    () => new Map((result?.events ?? []).map((event) => [event.id, event])),
    [result?.events],
  );
  const actions = useMemo(() => result?.actions ?? [], [result?.actions]);
  const executableActions = useMemo(
    () => actions.filter(isExecutableAction),
    [actions],
  );
  const contextLine = useMemo(
    () => describeContext(effectiveScope, target),
    [effectiveScope, target],
  );
  const inspectingSource =
    source && canInspectInboxSource(source, workspaces) ? source : undefined;
  useEffect(() => {
    if (source && !inspectingSource) setSource(undefined);
  }, [inspectingSource, source]);
  useEffect(() => {
    if (inspectingSource) {
      hadSourcePreviewRef.current = true;
      return;
    }
    if (hadSourcePreviewRef.current && open) {
      inputRef.current?.focus();
    }
    hadSourcePreviewRef.current = false;
  }, [inspectingSource, open]);

  const drawerClassName = narrow
    ? `p-0 data-[vaul-drawer-direction=right]:inset-0 data-[vaul-drawer-direction=right]:w-full data-[vaul-drawer-direction=right]:max-w-none data-[vaul-drawer-direction=right]:sm:max-w-none data-[vaul-drawer-direction=right]:rounded-none data-[vaul-drawer-direction=right]:border-0 data-[vaul-drawer-direction=left]:inset-0 data-[vaul-drawer-direction=left]:w-full data-[vaul-drawer-direction=left]:max-w-none data-[vaul-drawer-direction=left]:sm:max-w-none data-[vaul-drawer-direction=left]:rounded-none data-[vaul-drawer-direction=left]:border-0 ${styles.drawer} ${styles.drawerNarrow}`
    : `p-0 data-[vaul-drawer-direction=right]:w-[min(480px,100vw)] data-[vaul-drawer-direction=right]:sm:max-w-[480px] data-[vaul-drawer-direction=left]:w-[min(480px,100vw)] data-[vaul-drawer-direction=left]:sm:max-w-[480px] ${styles.drawer} ${styles.drawerWide}`;

  const scopeOptions: ReadonlyArray<{
    id: InboxAskScope;
    label: string;
    disabled?: boolean;
  }> = [
    { id: 'all', label: ask('scopeAll') },
    { id: 'view', label: ask('scopeView') },
    { id: 'selected', label: ask('scopeSelected'), disabled: !hasSelection },
  ];

  if (!open) return null;

  return (
    <Drawer
      open
      direction={isRtl ? 'left' : 'right'}
      shouldScaleBackground={false}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleClose();
      }}
    >
      <DrawerContent
        data-testid="inbox-ask-drawer"
        data-narrow={narrow ? 'true' : 'false'}
        className={drawerClassName}
        onEscapeKeyDown={(event) => {
          if (isImeComposingEscape(event)) {
            event.preventDefault();
            return;
          }
          if (inspectingSource) {
            event.preventDefault();
            setSource(undefined);
            return;
          }
          event.stopPropagation();
        }}
        onKeyDown={(event) => {
          // Stop React synthetic portal bubbling so parent inbox Escape
          // handlers (such as InboxAgent's section onKeyDown) never run,
          // including during IME composition (isComposing / keyCode 229).
          if (event.key === 'Escape') {
            event.stopPropagation();
          }
        }}
      >
        <header className={styles.header} data-vaul-no-drag>
          <div className={styles.headerText}>
            <div className={styles.titleRow}>
              <DrawerTitle className={styles.title}>{ask('title')}</DrawerTitle>
              <Badge variant="outline">
                {t('eventInbox.agent.readOnlyBadge')}
              </Badge>
            </div>
            <DrawerDescription className="sr-only">
              {ask('subtitle')}
            </DrawerDescription>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('dialog.close')}
            data-testid="inbox-ask-close"
            onClick={handleClose}
          >
            <XIcon size={16} aria-hidden="true" />
          </Button>
        </header>

        {inspectingSource && (
          <SourcePreview
            key={inspectingSource.id}
            client={client}
            source={inspectingSource}
            onBack={() => setSource(undefined)}
            allowNumberLink={allowNumberLink}
          />
        )}
        <div
          className={`${styles.body} ${inspectingSource ? styles.hidden : ''}`}
          data-vaul-no-drag
        >
          <section className={styles.section} aria-label={ask('scopeLabel')}>
            <p className={styles.sectionLabel}>{ask('scopeLabel')}</p>
            <div
              className={styles.scopeGroup}
              role="group"
              aria-label={ask('scopeLabel')}
            >
              {scopeOptions.map((option) => (
                <Button
                  key={option.id}
                  type="button"
                  size="xs"
                  variant={
                    effectiveScope === option.id ? 'secondary' : 'outline'
                  }
                  aria-pressed={effectiveScope === option.id}
                  disabled={option.disabled}
                  className={styles.wrapButton}
                  data-testid={`inbox-ask-scope-${option.id}`}
                  onClick={() => setScope(option.id)}
                >
                  {option.label}
                </Button>
              ))}
            </div>
            {!hasSelection && (
              <p className={styles.emptyHint}>{ask('noSelectionHint')}</p>
            )}
            {contextLine && (
              <p
                className={styles.contextSummary}
                data-testid="inbox-ask-context-summary"
              >
                <bdi>{contextLine}</bdi>
              </p>
            )}
          </section>

          <section className={styles.section} aria-label={ask('promptsLabel')}>
            <p className={styles.sectionLabel}>{ask('promptsLabel')}</p>
            <div className={styles.promptsGrid}>
              {QUICK_PROMPT_KEYS.map((key) => {
                const promptText = ask(key);
                return (
                  <Button
                    key={key}
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!hasModels}
                    className={styles.promptChip}
                    data-testid={`inbox-ask-quick-${key}`}
                    onClick={() => {
                      setQuestion(promptText);
                      setFailed(false);
                      inputRef.current?.focus();
                    }}
                  >
                    {promptText}
                  </Button>
                );
              })}
            </div>
          </section>

          {busy && (
            <div
              role="status"
              className={styles.statusRow}
              data-testid="inbox-ask-loading"
            >
              <Spinner role={undefined} aria-hidden="true" />
              <span>{t('common.loading')}</span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className={styles.statusStop}
                data-testid="inbox-ask-stop"
                onClick={abortInFlight}
              >
                {ask('stop')}
              </Button>
            </div>
          )}

          {failed && (
            <p role="alert" className={styles.error}>
              {t('eventInbox.agent.failed')}
            </p>
          )}

          {!result && !busy && !failed && (
            <p className={styles.emptyHint}>{ask('emptyHint')}</p>
          )}

          {result && (
            <>
              <section
                className={styles.answerCard}
                aria-label={ask('answerTitle')}
                data-testid="inbox-ask-answer"
              >
                {askedQuestion && (
                  <p className={styles.askedQuestion}>
                    <bdi>{askedQuestion}</bdi>
                  </p>
                )}
                <p className={styles.answerText}>{result.answer}</p>
                {result.stats && (
                  <p className={styles.stats} data-testid="inbox-ask-stats">
                    {[
                      t('eventInbox.agent.statsTotal', {
                        count: result.stats.totalEvents,
                      }),
                      t('eventInbox.agent.statsClustered', {
                        count: result.stats.clusteredCount,
                      }),
                      t('eventInbox.agent.statsAutoClean', {
                        count: result.stats.autoCleanCandidates,
                      }),
                      t('eventInbox.agent.statsSuppressed', {
                        count: result.stats.suppressedActiveCount,
                      }),
                    ].join(' · ')}
                  </p>
                )}
              </section>

              {DISPOSITIONS.map((disposition) => {
                const groups = result.groups.filter(
                  (group) => group.disposition === disposition,
                );
                if (groups.length === 0) return null;
                return (
                  <section
                    key={disposition}
                    className={styles.dispositionBlock}
                    data-testid={`inbox-ask-disposition-${disposition}`}
                  >
                    <h3 className={styles.dispositionHeading}>
                      <span>{t(`eventInbox.agent.${disposition}`)}</span>
                      <Badge variant="secondary">{groups.length}</Badge>
                    </h3>
                    {groups.map((group, groupIndex) => {
                      const groupKey = `${disposition}:${groupIndex}`;
                      const uniqueEventIds = [
                        ...new Set(group.eventIds),
                      ].filter((id) => eventsById.has(id));
                      const expanded = expandedGroupKeys.has(groupKey);
                      const visibleIds = expanded
                        ? uniqueEventIds
                        : uniqueEventIds.slice(0, DEFAULT_VISIBLE_GROUP_EVENTS);
                      return (
                        <div key={groupKey} className={styles.groupCard}>
                          <strong className={styles.groupTitle}>
                            {group.title}
                          </strong>
                          <p className={styles.groupReason}>{group.reason}</p>
                          {visibleIds.length > 0 && (
                            <div className={styles.eventList}>
                              {visibleIds.map((id) => {
                                const event = eventsById.get(id);
                                if (!event) return null;
                                const formattedTime = formatTimestamp(
                                  event.occurredAt,
                                  language,
                                );
                                const label = formattedTime
                                  ? `${event.summary} · ${formattedTime}`
                                  : event.summary;
                                return (
                                  <div key={id} className="space-y-1">
                                    <InboxNumber
                                      event={event}
                                      allowLink={allowNumberLink}
                                    />
                                    {canInspectInboxSource(
                                      event,
                                      workspaces,
                                    ) ? (
                                      <Button
                                        type="button"
                                        variant="outline"
                                        className={styles.eventButton}
                                        data-testid={`inbox-ask-event-${id}`}
                                        aria-label={`${ask('inspectEvent')}: ${event.summary}`}
                                        onClick={() => setSource(event)}
                                      >
                                        <span>{label}</span>
                                      </Button>
                                    ) : (
                                      <div
                                        className={styles.eventStatic}
                                        data-testid={`inbox-ask-event-${id}`}
                                      >
                                        {label}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                          {!expanded &&
                            uniqueEventIds.length >
                              DEFAULT_VISIBLE_GROUP_EVENTS && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className={styles.wrapButton}
                                onClick={() =>
                                  setExpandedGroupKeys((prev) => {
                                    const next = new Set(prev);
                                    next.add(groupKey);
                                    return next;
                                  })
                                }
                              >
                                {t('eventInbox.agent.showMore', {
                                  count:
                                    uniqueEventIds.length -
                                    DEFAULT_VISIBLE_GROUP_EVENTS,
                                })}
                              </Button>
                            )}
                        </div>
                      );
                    })}
                  </section>
                );
              })}

              {actions.length > 0 && (
                <section
                  className={styles.actionsBlock}
                  data-testid="inbox-ask-actions"
                >
                  <div className={styles.handoffRow}>
                    <h3 className={styles.actionsHeading}>
                      <span>{ask('actionsTitle')}</span>
                      <Badge variant="outline">
                        {t('eventInbox.agent.readOnlyBadge')}
                      </Badge>
                    </h3>
                    {executableActions.length > 0 && onOpenManual && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={styles.wrapButton}
                        data-testid="inbox-ask-open-manual"
                        onClick={() =>
                          onOpenManual({
                            result,
                            model: resultModel || selectedModel,
                            ...(resultSequenceRef.current !== undefined
                              ? {
                                  analysisSequence: resultSequenceRef.current,
                                }
                              : {}),
                          })
                        }
                      >
                        {ask('openManual')}
                      </Button>
                    )}
                  </div>
                  <p className={styles.notice}>
                    {executableActions.length > 0
                      ? ask('actionsNotice')
                      : ask('actionsReadOnlyOnly')}
                  </p>
                  <div className={styles.actionsList}>
                    {actions.slice(0, actionsLimit).map((action) => {
                      const actionEvent = eventsById.get(action.eventId);
                      const canInspect = Boolean(
                        actionEvent &&
                          canInspectInboxSource(actionEvent, workspaces),
                      );
                      return (
                        <div
                          key={action.actionId}
                          className={styles.actionCard}
                          data-testid={`inbox-ask-action-${action.actionId}`}
                        >
                          <div className={styles.actionHeader}>
                            <span className={styles.actionTitle}>
                              {action.title}
                            </span>
                            <Badge variant="secondary">
                              {t(`eventInbox.agent.kind.${action.kind}`)}
                            </Badge>
                            <Badge variant={riskBadgeVariant(action.risk)}>
                              {t(`eventInbox.agent.risk.${action.risk}`)}
                            </Badge>
                          </div>
                          <p className={styles.actionReason}>{action.reason}</p>
                          {actionEvent &&
                            (canInspect ||
                              actionEvent.eventNumber !== undefined) && (
                              <div className="space-y-1">
                                <InboxNumber
                                  event={actionEvent}
                                  allowLink={allowNumberLink}
                                />
                                {canInspect && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    className={styles.wrapButton}
                                    data-testid={`inbox-ask-action-inspect-${action.actionId}`}
                                    onClick={() => setSource(actionEvent)}
                                  >
                                    {ask('inspectEvent')}
                                  </Button>
                                )}
                              </div>
                            )}
                        </div>
                      );
                    })}
                  </div>
                  {actions.length > actionsLimit && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className={styles.wrapButton}
                      onClick={() =>
                        setActionsLimit((prev) => prev + LOAD_MORE_STEP)
                      }
                    >
                      {t('eventInbox.agent.showMore', {
                        count: Math.min(
                          actions.length - actionsLimit,
                          LOAD_MORE_STEP,
                        ),
                      })}
                    </Button>
                  )}
                </section>
              )}
            </>
          )}
        </div>

        <footer
          className={`${styles.footer} ${inspectingSource ? styles.hidden : ''}`}
          data-vaul-no-drag
        >
          <p className={styles.notice}>{ask('notice')}</p>
          {hasModels ? (
            <>
              <select
                className={styles.modelSelect}
                aria-label={t('eventInbox.agent.model')}
                data-testid="inbox-ask-model"
                value={selectedModel}
                onChange={(event) => {
                  userSelectedModelRef.current = true;
                  abortInFlight();
                  setFailed(false);
                  setModel(event.target.value);
                }}
              >
                <option value="" disabled>
                  {t('eventInbox.agent.model')}
                </option>
                {initial.models.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
              </select>
              <form
                className={styles.form}
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit(question);
                }}
              >
                <Input
                  ref={inputRef}
                  className={styles.formInput}
                  placeholder={ask('placeholder')}
                  aria-label={ask('placeholder')}
                  data-testid="inbox-ask-input"
                  value={question}
                  onChange={(event) => setQuestion(event.target.value)}
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={!canSubmit}
                  data-testid="inbox-ask-submit"
                >
                  {ask('submit')}
                </Button>
              </form>
            </>
          ) : (
            <p className={styles.emptyHint} data-testid="inbox-ask-no-models">
              {ask('noModels')}
            </p>
          )}
        </footer>
      </DrawerContent>
    </Drawer>
  );
}
