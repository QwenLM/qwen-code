/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import {
  ActivityIcon,
  AlertCircleIcon,
  ArrowLeftIcon,
  CheckIcon,
  CopyIcon,
  RefreshCwIcon,
} from 'lucide-react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  useChannelEvents,
  useChannels,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { useI18n } from '../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { extractErrorDetail } from '../../utils/errorDetail';
import { workspaceLabel } from '../../utils/workspace';
import { isSafeHref } from '../messages/Markdown';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '../ui/empty';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import { githubEventNumber, githubEventWebUrl } from './channel-platform';
import {
  ambiguousJournalNames,
  ChannelSessionNavigation,
  ChannelSessionButton,
} from './ChannelSessionNavigation';
import styles from './ChannelEventsPage.module.css';

interface ChannelEventsPageProps {
  onClose?: () => void;
  initialFocusRef?: Ref<HTMLHeadingElement>;
  embedded?: boolean;
  workspaceCwd?: string;
  onWorkspaceCwdChange?: (cwd: string) => void;
  initialChannel?: string;
  onChannelChange?: (channel: string | undefined) => void;
}

const EVENT_TYPES = ['inbound', 'outbound', 'task', 'poll'] as const;
type EventTypeFilter = (typeof EVENT_TYPES)[number] | 'all';
const CHANNEL_PREFIX = 'channel:';

/**
 * Outcomes the page knows how to label. Anything else renders as its raw
 * token, so a new adapter outcome degrades to an unreadable-but-safe row
 * rather than a missing translation key. Exported for the catalog
 * completeness test: every entry here needs an EN and a ZH label.
 */
export const KNOWN_OUTCOMES = new Set([
  'accepted',
  'skipped',
  'posted',
  'suppressed',
  'posting',
  'failed',
  'failed_ambiguous',
  'repo_failed',
  'cursor_aged_out',
  'ok',
  'degraded',
  'running',
  'delivered',
  'retired',
  'reply_pending',
  'cancelled',
]);

/**
 * Recovery edges keep `degraded` on the wire (the outcome vocabulary is
 * unchanged); labeling them "Degraded" would read as an ongoing failure, so
 * the reason names the label instead. Module-level like KNOWN_OUTCOMES — it
 * is a constant, not per-render state.
 */
const RECOVERY_REASONS = new Set([
  'watch_reconcile_recovered',
  'watch_budget_recovered',
]);

const SENDER_DENIED_REASONS = new Set(['sender_denied', 'group_sender_denied']);
const FILTERED_RETIREMENT_REASONS = new Set([
  'preflight_rejected',
  'ci_notice_pairing_rejected',
  'bound_no_candidate',
  'siblings_still_follow',
  'already_delivered_other_role',
  'private_only_no_target',
]);
const FILTERED_DEAD_LETTER_PATTERNS = [
  'event already delivered privately',
  'the adapter PR state watch was retired',
  'all resolved bound fan-out slots are already settled',
  'all matching bound sessions authored this comment',
  'no watch-eligible bound session',
  'no role matched the event class',
];
const COPY_FEEDBACK_MS = 1500;
export const CHANNEL_EVENTS_LIMIT = 200;
const RESULTS = ['all', 'failed', 'filtered', 'pending', 'success'] as const;

function isRecoveredPoll(outcome: string, reason?: string): boolean {
  return outcome === 'degraded' && RECOVERY_REASONS.has(reason ?? '');
}

function isFilteredDeadLetter(error?: string): boolean {
  return FILTERED_DEAD_LETTER_PATTERNS.some(
    (pattern) => error?.includes(pattern) === true,
  );
}

export function eventResult(outcome: string, reason?: string, error?: string) {
  if (isRecoveredPoll(outcome, reason)) return 'success';
  switch (outcome) {
    case 'failed':
    case 'failed_ambiguous':
    case 'repo_failed':
    case 'cursor_aged_out':
    case 'degraded':
      return 'failed';
    case 'retired':
      if (reason === 'dead_letter') {
        return isFilteredDeadLetter(error) ? 'filtered' : 'failed';
      }
      return FILTERED_RETIREMENT_REASONS.has(reason ?? '')
        ? 'filtered'
        : undefined;
    case 'skipped':
      return reason === 'github_api_error' ? 'failed' : 'filtered';
    case 'suppressed':
      return 'filtered';
    case 'posting':
    case 'running':
    case 'reply_pending':
      return 'pending';
    case 'accepted':
    case 'posted':
    case 'delivered':
    case 'ok':
      return 'success';
    default:
      return undefined;
  }
}

const HINTS = new Map([
  ['sender_denied', 'sender'],
  ['group_sender_denied', 'groupSender'],
  ['document_sender_denied', 'senderPolicy'],
  ['todo_sender_denied', 'senderPolicy'],
  ['group_not_allowlisted', 'group'],
  ['group_disabled', 'policy'],
  ['dm_disabled', 'policy'],
  ['sender_pairing_required', 'pairing'],
  ['group_pairing_required', 'pairing'],
  ['document_sender_pairing_required', 'pairing'],
  ['todo_sender_pairing_required', 'pairing'],
  ['ci_notice_pairing_rejected', 'pairingPolicy'],
  ['preflight_rejected', 'preflight'],
  ['mention_required', 'mention'],
  ['group_mention_required', 'mention'],
  ['bound_watch_required', 'boundWatch'],
  ['no_role_matched', 'boundTargets'],
  ['bound_no_candidate', 'boundTargets'],
  ['private_only_no_target', 'boundTargets'],
  ['comment_watch_no_target', 'commentWatch'],
  ['comment_digest_retired', 'preflight'],
  ['message_route', 'route'],
  ['github_api_error', 'github'],
  ['dead_letter_write_failed', 'localState'],
  ['bindings_cold_empty', 'bindings'],
  ['bindings_partial', 'bindings'],
  ['bindings_unreachable', 'bindings'],
  ['watch_budget_low', 'budget'],
]);

export const CHANNEL_EVENT_HINT_IDS = Array.from(
  new Set([
    ...HINTS.values(),
    'ambiguous',
    'deadLetter',
    'cursorAgedOut',
    'repoFailed',
  ]),
);

export function eventHint(outcome: string, reason?: string, error?: string) {
  if (outcome === 'failed_ambiguous') return 'ambiguous';
  if (outcome === 'cursor_aged_out') return 'cursorAgedOut';
  if (outcome === 'repo_failed') return 'repoFailed';
  if (reason === 'dead_letter') {
    if (!isFilteredDeadLetter(error)) {
      if (error?.includes('binding snapshot never completed'))
        return 'bindings';
      return 'deadLetter';
    }
    if (error?.includes('authored this comment')) return 'commentWatch';
    if (error?.includes('no watch-eligible bound session')) return 'boundWatch';
    if (error?.includes('no role matched the event class')) {
      return 'boundTargets';
    }
    return undefined;
  }
  return HINTS.get(reason ?? '');
}

export function ChannelEventsPage({
  onClose,
  initialFocusRef,
  embedded = false,
  workspaceCwd: controlledWorkspaceCwd,
  onWorkspaceCwdChange,
  initialChannel,
  onChannelChange,
}: ChannelEventsPageProps) {
  const { t, language } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const workspace = useWorkspace();
  const navigation = useContext(ChannelSessionNavigation);
  const supportsChannelEvents =
    workspace.capabilities?.features.includes('channel_management') === true;
  // The provider's cwd is the daemon-wide primary workspace, so a Channel
  // started in a registered secondary workspace needs its own selection here
  // — the same one the management page offers.
  const registeredWorkspaces = useMemo<DaemonWorkspaceCapability[]>(() => {
    const listed = (workspace.capabilities?.workspaces ?? []).filter(
      (entry) => entry.kind !== 'live',
    );
    const available =
      listed.length > 0
        ? listed
        : workspace.workspaceCwd
          ? [
              {
                id: 'primary',
                cwd: workspace.workspaceCwd,
                primary: true,
                trusted: true,
              },
            ]
          : [];
    if (navigation && !navigation.legacyPrimary) {
      return available.filter((entry) =>
        navigation.workspaces.includes(entry.cwd),
      );
    }
    return available;
  }, [navigation, workspace.capabilities?.workspaces, workspace.workspaceCwd]);
  const defaultWorkspace =
    registeredWorkspaces.find((entry) => entry.primary) ??
    registeredWorkspaces.find((entry) => entry.trusted) ??
    registeredWorkspaces[0];
  const [selectedWorkspaceCwd, setSelectedWorkspaceCwd] = useState<
    string | undefined
  >(() => controlledWorkspaceCwd);
  const effectiveWorkspaceCwd = controlledWorkspaceCwd ?? selectedWorkspaceCwd;
  const activeWorkspace =
    effectiveWorkspaceCwd === undefined
      ? defaultWorkspace
      : registeredWorkspaces.find(
          (entry) => entry.cwd === effectiveWorkspaceCwd,
        );
  const workspaceCwd = activeWorkspace?.trusted
    ? activeWorkspace.cwd
    : undefined;
  const resolvedWorkspaceRef = useRef(workspaceCwd !== undefined);
  const userSelectedWorkspaceRef = useRef(false);
  const [selection, setSelection] = useState({
    workspaceCwd,
    channel: initialChannel,
  });
  const channel =
    selection.workspaceCwd === workspaceCwd ? selection.channel : undefined;
  if (selection.workspaceCwd !== workspaceCwd) {
    const preserveInitial =
      selection.workspaceCwd === undefined &&
      !resolvedWorkspaceRef.current &&
      !userSelectedWorkspaceRef.current &&
      initialChannel !== undefined &&
      selection.channel === initialChannel;
    setSelection({
      workspaceCwd,
      channel: preserveInitial ? initialChannel : undefined,
    });
  } else if (
    workspaceCwd === undefined &&
    !resolvedWorkspaceRef.current &&
    !userSelectedWorkspaceRef.current &&
    selection.channel === undefined &&
    initialChannel !== undefined
  ) {
    setSelection({ workspaceCwd, channel: initialChannel });
  }
  if (workspaceCwd !== undefined) resolvedWorkspaceRef.current = true;
  const [type, setType] = useState<EventTypeFilter>('all');
  const [result, setResult] = useState('all');
  const [copyState, setCopyState] = useState<{
    key: string;
    status: 'copied' | 'failed';
  } | null>(null);
  const copyTokenRef = useRef(0);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    copyTokenRef.current += 1;
    window.clearTimeout(copyTimerRef.current);
    setCopyState(null);
  }, [workspaceCwd, channel, type, result]);

  const handleCopyActor = useCallback(async (key: string, actor: string) => {
    const token = ++copyTokenRef.current;
    window.clearTimeout(copyTimerRef.current);
    setCopyState(null);
    try {
      await writeClipboardText(actor);
      if (!mountedRef.current || copyTokenRef.current !== token) return;
      setCopyState({ key, status: 'copied' });
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current && copyTokenRef.current === token) {
          setCopyState(null);
        }
      }, COPY_FEEDBACK_MS);
    } catch (copyError: unknown) {
      warnClipboardWriteFailure(copyError);
      if (!mountedRef.current || copyTokenRef.current !== token) return;
      setCopyState({ key, status: 'failed' });
    }
  }, []);

  const handleSelectWorkspace = useCallback(
    (cwd: string) => {
      if (cwd !== workspaceCwd) {
        userSelectedWorkspaceRef.current = true;
        setSelection({ workspaceCwd, channel: undefined });
      }
      setSelectedWorkspaceCwd(cwd);
      onWorkspaceCwdChange?.(cwd);
    },
    [onWorkspaceCwdChange, workspaceCwd],
  );

  const { data, loading, error, reload } = useChannelEvents({
    enabled: supportsChannelEvents && Boolean(workspaceCwd),
    workspaceCwd,
    ...(channel ? { channel } : {}),
    ...(type === 'all' ? {} : { types: [type] }),
    limit: CHANNEL_EVENTS_LIMIT,
  });
  const {
    channels,
    reload: reloadChannels,
    error: channelsError,
  } = useChannels({
    autoLoad: supportsChannelEvents && Boolean(workspaceCwd),
    enabled: supportsChannelEvents && Boolean(workspaceCwd),
    workspaceCwd,
  });

  const events = useMemo(
    () => (workspaceCwd ? (data?.events ?? []) : []),
    [data?.events, workspaceCwd],
  );
  const visibleEvents =
    result === 'all'
      ? events
      : events.filter(
          (event) =>
            eventResult(event.outcome, event.reason, event.error) === result,
        );
  const emptyJournal = events.length === 0 && !data?.truncated;
  const truncatedEmptyWindow = events.length === 0 && data?.truncated === true;
  const noMatches =
    data !== undefined && events.length > 0 && visibleEvents.length === 0;
  const ambiguousNames = useMemo(
    () => ambiguousJournalNames(channels),
    [channels],
  );
  const channelOptions = useMemo(() => {
    const names = new Set(Object.keys(channels));
    for (const event of events) names.add(event.channel);
    if (channel) names.add(channel);
    return [...names].sort((left, right) => left.localeCompare(right));
  }, [channel, channels, events]);
  const timeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(language, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }),
    [language],
  );

  const outcomeLabel = (outcome: string, reason?: string) =>
    isRecoveredPoll(outcome, reason)
      ? t('channelEvents.outcome.recovered')
      : KNOWN_OUTCOMES.has(outcome)
        ? t(`channelEvents.outcome.${outcome}`)
        : outcome;

  return (
    <div
      className={
        embedded ? `${styles.page} ${styles.pageEmbedded}` : styles.page
      }
    >
      {!embedded ? (
        <header className={styles.pageHeader}>
          {onClose && (
            <Button
              variant="ghost"
              size="icon"
              className={styles.backButton}
              onClick={onClose}
              aria-label={t('common.back')}
            >
              <ArrowLeftIcon className="rtl:-scale-x-100" />
            </Button>
          )}
          <h1 ref={initialFocusRef} tabIndex={-1} className={styles.title}>
            {t('channelEvents.title')}
          </h1>
        </header>
      ) : null}

      <div className={styles.pageBody}>
        <p className={styles.subtitle}>{t('channelEvents.subtitle')}</p>

        {!supportsChannelEvents ? (
          <Alert>
            <AlertCircleIcon />
            <AlertTitle>{t('channelEvents.errorTitle')}</AlertTitle>
            <AlertDescription>
              {t('channelEvents.unavailable')}
            </AlertDescription>
          </Alert>
        ) : !workspaceCwd &&
          (effectiveWorkspaceCwd ||
            activeWorkspace ||
            (navigation && !navigation.legacyPrimary)) ? (
          <Alert role="alert">
            <AlertCircleIcon />
            <AlertTitle>
              {t('capacityChoice.blocked.runtime_unavailable')}
            </AlertTitle>
            <AlertDescription>
              {registeredWorkspaces.some((entry) => entry.trusted) ? (
                <div className="flex flex-col items-start gap-2">
                  {registeredWorkspaces
                    .filter((entry) => entry.trusted)
                    .map((entry) => (
                      <Button
                        key={entry.id}
                        variant="outline"
                        className="max-w-full"
                        onClick={() => handleSelectWorkspace(entry.cwd)}
                      >
                        <span className="truncate" dir="auto">
                          {entry.cwd}
                        </span>
                      </Button>
                    ))}
                </div>
              ) : (
                t('channels.workspace.noneAvailable')
              )}
            </AlertDescription>
          </Alert>
        ) : (
          <>
            <div className={styles.toolbar}>
              <div className={styles.filters}>
                {registeredWorkspaces.length > 0 && (
                  <Select
                    value={workspaceCwd ?? ''}
                    onValueChange={handleSelectWorkspace}
                  >
                    <SelectTrigger
                      className={styles.channelSelect}
                      aria-label={t('channels.workspace.label')}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {registeredWorkspaces.map((entry) => (
                        <SelectItem
                          key={entry.id}
                          value={entry.cwd}
                          disabled={!entry.trusted}
                        >
                          {workspaceLabel(entry)}
                          {entry.primary
                            ? ` · ${t('channels.workspace.primary')}`
                            : ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                <Select
                  value={channel ? CHANNEL_PREFIX + channel : 'all'}
                  onValueChange={(value) => {
                    const next =
                      value === 'all'
                        ? undefined
                        : value.slice(CHANNEL_PREFIX.length);
                    setSelection({ workspaceCwd, channel: next });
                    onChannelChange?.(next);
                  }}
                >
                  <SelectTrigger
                    className={styles.channelSelect}
                    aria-label={t('channelEvents.filterChannel')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">
                      {t('channelEvents.allChannels')}
                    </SelectItem>
                    {channelOptions.map((name) => (
                      <SelectItem key={name} value={CHANNEL_PREFIX + name}>
                        {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={result} onValueChange={setResult}>
                  <SelectTrigger
                    className={styles.channelSelect}
                    aria-label={t('channelEvents.filterResult')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {RESULTS.map((value) => (
                      <SelectItem key={value} value={value}>
                        {t(`channelEvents.result.${value}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div
                  className={styles.typeFilters}
                  role="group"
                  aria-label={t('channelEvents.filterType')}
                >
                  {(['all', ...EVENT_TYPES] as EventTypeFilter[]).map(
                    (value) => (
                      <Button
                        key={value}
                        type="button"
                        size="sm"
                        variant={type === value ? 'secondary' : 'outline'}
                        aria-pressed={type === value}
                        onClick={() => setType(value)}
                      >
                        {value === 'all'
                          ? t('channelEvents.typeAll')
                          : t(`channelEvents.type.${value}`)}
                      </Button>
                    ),
                  )}
                </div>
              </div>
              <Button
                variant="outline"
                className={styles.refreshButton}
                disabled={loading || !workspaceCwd}
                onClick={() => {
                  void reloadChannels();
                  void reload();
                }}
              >
                {loading ? <Spinner /> : <RefreshCwIcon />}
                {t('channelEvents.refresh')}
              </Button>
            </div>

            {error ? (
              <Alert variant="destructive">
                <AlertCircleIcon />
                <AlertTitle>{t('channelEvents.errorTitle')}</AlertTitle>
                <AlertDescription>{extractErrorDetail(error)}</AlertDescription>
              </Alert>
            ) : channelsError ? (
              <Alert>
                <AlertCircleIcon />
                <AlertTitle>{t('channelEvents.channelsErrorTitle')}</AlertTitle>
                <AlertDescription>
                  {extractErrorDetail(channelsError)}
                </AlertDescription>
              </Alert>
            ) : null}

            {loading && events.length === 0 && !truncatedEmptyWindow ? (
              <div
                className={styles.loadingState}
                role="status"
                aria-label={t('channelEvents.loading')}
              >
                <Spinner />
                {t('channelEvents.loading')}
              </div>
            ) : null}

            {!loading && !error && emptyJournal ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <ActivityIcon />
                  </EmptyMedia>
                  <EmptyTitle>{t('channelEvents.emptyTitle')}</EmptyTitle>
                  <EmptyDescription>
                    {t('channelEvents.emptyDescription')}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : null}

            {data && (data.truncated || result !== 'all') ? (
              <p className={styles.truncated}>
                {t('channelEvents.window', { limit: CHANNEL_EVENTS_LIMIT })}{' '}
                {data.truncated && <span>{t('channelEvents.truncated')}</span>}
              </p>
            ) : null}
            {truncatedEmptyWindow ? (
              <p className={styles.truncated} role="status">
                {t('channelEvents.truncatedEmpty')}
              </p>
            ) : null}
            {noMatches ? (
              <p className={styles.truncated} role="status">
                {t('channelEvents.noMatch')}
              </p>
            ) : null}

            {visibleEvents.length > 0 ? (
              <ul
                className={styles.eventList}
                data-testid="channel-events-list"
              >
                {visibleEvents
                  .slice()
                  .reverse()
                  .map((event, index) => {
                    const hint = eventHint(
                      event.outcome,
                      event.reason,
                      event.error,
                    );
                    const at = new Date(event.at);
                    // Same derivation the URL uses: the shared inbound path
                    // journals without `number`, only `thread: 'pr:42'`.
                    const number = githubEventNumber(event);
                    const target = event.repository
                      ? `${event.repository}${
                          number !== undefined ? `#${number}` : ''
                        }`
                      : event.thread;
                    const targetUrl = githubEventWebUrl(
                      event,
                      // The journal's merged metadata is authoritative:
                      // system settings can override a same-named workspace
                      // channel, which the scope-local listing would miss.
                      // The listing stays as the fallback for older daemons
                      // that do not send channelLinkMeta.
                      data?.channelLinkMeta?.[event.channel] ??
                        channels[event.channel]?.config,
                    );
                    const safeTargetUrl =
                      targetUrl && isSafeHref(targetUrl)
                        ? targetUrl
                        : undefined;
                    const rowKey = `${event.at}-${event.channel}-${index}`;
                    const resultBucket = eventResult(
                      event.outcome,
                      event.reason,
                      event.error,
                    );
                    const deniedActor =
                      SENDER_DENIED_REASONS.has(event.reason ?? '') &&
                      event.actor &&
                      event.actor.trim().length > 0
                        ? event.actor
                        : undefined;
                    const copyKey = deniedActor
                      ? `${rowKey}:${deniedActor}`
                      : undefined;
                    const rowCopyState =
                      copyKey && copyState?.key === copyKey
                        ? copyState.status
                        : undefined;
                    return (
                      <li key={rowKey} className={styles.eventRow}>
                        <span className={styles.time}>
                          {Number.isNaN(at.getTime())
                            ? event.at
                            : timeFormatter.format(at)}
                        </span>
                        <Badge variant="outline" className={styles.channel}>
                          {event.channel}
                        </Badge>
                        <Badge variant="secondary" className={styles.type}>
                          {t(`channelEvents.type.${event.type}`)}
                        </Badge>
                        <span
                          className={styles.outcome}
                          data-outcome={event.outcome}
                          data-result={resultBucket}
                        >
                          {outcomeLabel(event.outcome, event.reason)}
                        </span>
                        <span className={styles.target}>
                          {safeTargetUrl ? (
                            <a
                              href={safeTargetUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={styles.targetLink}
                              aria-label={t('channelEvents.openTarget', {
                                target: target ?? '',
                              })}
                              onClick={(click) =>
                                openExternalLink(click, safeTargetUrl)
                              }
                            >
                              {target ?? ''}
                            </a>
                          ) : target ? (
                            <span className={styles.targetText}>{target}</span>
                          ) : null}
                          {event.actor ? (
                            <span
                              className={
                                target
                                  ? `${styles.actor} ${styles.actorWithTarget}`
                                  : styles.actor
                              }
                            >
                              @{event.actor}
                            </span>
                          ) : null}
                        </span>
                        <span className={styles.marker}>
                          {event.reason || event.triggerKind ? (
                            <code className={styles.markerCode}>
                              {event.reason ?? event.triggerKind}
                            </code>
                          ) : null}
                          {event.sessionId ? (
                            <code
                              className={styles.markerCode}
                              title={event.sessionId}
                            >
                              {t('channelEvents.session', {
                                id: event.sessionId.slice(0, 8),
                              })}
                            </code>
                          ) : null}
                          {event.type === 'poll' &&
                          typeof event.detail?.['notifications'] ===
                            'number' ? (
                            <span className={styles.duration}>
                              {t('channelEvents.notifications', {
                                count: event.detail['notifications'] as number,
                              })}
                            </span>
                          ) : null}
                          {event.type === 'poll' &&
                          typeof event.detail?.['streak'] === 'number' ? (
                            <span className={styles.duration}>
                              {t('channelEvents.streak', {
                                count: event.detail['streak'] as number,
                              })}
                            </span>
                          ) : null}
                          {event.type === 'poll' &&
                          typeof event.detail?.['sessions'] === 'number' ? (
                            <span className={styles.duration}>
                              {t('channelEvents.sessions', {
                                count: event.detail['sessions'] as number,
                              })}
                            </span>
                          ) : null}
                          {typeof event.detail?.['filtered'] === 'number' ? (
                            <span className={styles.duration}>
                              {t('channelEvents.moreFiltered', {
                                count: event.detail['filtered'] as number,
                              })}
                            </span>
                          ) : null}
                          {event.type === 'poll' &&
                          typeof event.detail?.['remaining'] === 'number' &&
                          typeof event.detail?.['reserve'] === 'number' ? (
                            <span className={styles.duration}>
                              {t('channelEvents.budget', {
                                remaining: event.detail['remaining'] as number,
                                reserve: event.detail['reserve'] as number,
                              })}
                            </span>
                          ) : null}
                          {event.durationMs !== undefined ? (
                            <span className={styles.duration}>
                              {t('channelEvents.duration', {
                                ms: event.durationMs,
                              })}
                            </span>
                          ) : null}
                          {deniedActor && copyKey ? (
                            <>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className={styles.sessionButton}
                                data-copy-state={rowCopyState}
                                aria-label={
                                  rowCopyState === 'copied'
                                    ? t('channelEvents.senderIdCopied')
                                    : t('channelEvents.copySenderId')
                                }
                                title={
                                  rowCopyState === 'copied'
                                    ? t('channelEvents.senderIdCopied')
                                    : t('channelEvents.copySenderId')
                                }
                                onClick={() =>
                                  void handleCopyActor(copyKey, deniedActor)
                                }
                              >
                                {rowCopyState === 'copied' ? (
                                  <CheckIcon aria-hidden="true" />
                                ) : (
                                  <CopyIcon aria-hidden="true" />
                                )}
                              </Button>
                              {rowCopyState === 'copied' ? (
                                <span className="sr-only" role="status">
                                  {t('channelEvents.senderIdCopied')}
                                </span>
                              ) : null}
                            </>
                          ) : null}
                          {event.sessionId &&
                          !ambiguousNames.has(event.channel) ? (
                            <ChannelSessionButton
                              event={event}
                              workspaceCwd={workspaceCwd}
                              className={styles.sessionButton}
                            />
                          ) : null}
                        </span>
                        {rowCopyState === 'failed' && deniedActor ? (
                          <span className={styles.copyError} role="status">
                            {t('copy.failedFallback')}{' '}
                            <code
                              className={styles.copyFallbackValue}
                              dir="ltr"
                            >
                              {deniedActor}
                            </code>
                          </span>
                        ) : null}
                        {hint ? (
                          <span className={styles.hint}>
                            {t(`channelEvents.hint.${hint}`)}
                          </span>
                        ) : null}
                        {event.error ? (
                          <span
                            className={
                              resultBucket === 'filtered'
                                ? styles.errorMuted
                                : styles.error
                            }
                          >
                            {event.error}
                          </span>
                        ) : null}
                      </li>
                    );
                  })}
              </ul>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
