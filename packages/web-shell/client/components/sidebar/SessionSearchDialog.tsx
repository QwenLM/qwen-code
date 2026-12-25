import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  CloudIcon,
  CornerDownLeftIcon,
  MessageCircleIcon,
  SearchIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { workspaceLabel } from '../../utils/workspace';
import { matchesWorkspaceQuery } from '../../utils/workspaceFilter';
import { SearchDialogShell } from '../../sidebar-core/SearchDialogShell';
import {
  matchesManagedSearchQuery,
  type ManagedSidebarSearchCandidate,
} from '../managed/managed-sidebar-bridge';
import {
  useSessionSearch,
  type SessionSearchScope,
} from './use-session-search';

type SearchOptions = Parameters<typeof useSessionSearch>[0];
type SearchEntry = ReturnType<typeof useSessionSearch>['entries'][number];

interface SessionSearchDialogProps
  extends Omit<SearchOptions, 'query' | 'scope' | 'exemptCwds'> {
  onClose: () => void;
  onSelect: (entry: SearchEntry) => void;
  restoreFocus: HTMLElement | null;
  customContent?: ReactNode;
  additionalContent?: ReactNode;
  /** Structured Managed sessions participating directly in the dialog listbox. */
  managedCandidates?: readonly ManagedSidebarSearchCandidate[];
  /** Whether the currently active view/session belongs to Managed mode. */
  managedActive?: boolean;
  /** Active Managed workspace id used to scope `Current workspace` when `managedActive` is true. */
  activeManagedWorkspaceId?: string;
  managedLoading?: boolean;
  managedFailed?: boolean;
  managedTruncated?: boolean;
  onRetryManaged?: () => void;
  onManagedSearchScopeChange?: (scope: SessionSearchScope) => void;
  onQueryChange: (query: string) => void;
  /**
   * Daemon capability tags. Resolving `session_search_stream` here keeps the
   * sidebar's JSX to a single pass-through line under its size-ratchet ceiling.
   */
  capabilityFeatures?: readonly string[];
}

function Match({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(escaped, 'i').exec(text);
  if (!match) return text;
  const start = match.index;
  const end = start + match[0].length;
  return (
    <>
      {text.slice(0, start)}
      <mark className="bg-transparent font-semibold text-foreground">
        {text.slice(start, end)}
      </mark>
      {text.slice(end)}
    </>
  );
}

function SnippetMatch({
  snippet,
  matchStart,
  matchEnd,
  query,
}: {
  snippet: string;
  matchStart?: number;
  matchEnd?: number;
  query: string;
}) {
  if (
    typeof matchStart === 'number' &&
    typeof matchEnd === 'number' &&
    matchStart >= 0 &&
    matchEnd > matchStart &&
    matchEnd <= snippet.length
  ) {
    return (
      <>
        {snippet.slice(0, matchStart)}
        <mark className="bg-transparent font-semibold text-foreground">
          {snippet.slice(matchStart, matchEnd)}
        </mark>
        {snippet.slice(matchEnd)}
      </>
    );
  }
  return <Match text={snippet} query={query} />;
}

export function SessionSearchDialog({
  onClose,
  onSelect,
  restoreFocus,
  customContent,
  additionalContent,
  managedCandidates,
  managedActive = false,
  activeManagedWorkspaceId,
  managedLoading = false,
  managedFailed = false,
  managedTruncated = false,
  onRetryManaged,
  onManagedSearchScopeChange,
  onQueryChange,
  capabilityFeatures,
  ...options
}: SessionSearchDialogProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [scope, setScope] = useState<SessionSearchScope>('all');
  useEffect(() => {
    onManagedSearchScopeChange?.(scope);
  }, [onManagedSearchScopeChange, scope]);
  const resetManagedScopeRef = useRef(onManagedSearchScopeChange);
  resetManagedScopeRef.current = onManagedSearchScopeChange;
  useEffect(
    () => () => {
      resetManagedScopeRef.current?.('all');
    },
    [],
  );
  const panelRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const suppressDaemon = Boolean(managedActive && scope === 'current');
  const includeManaged = scope === 'all' || Boolean(managedActive);
  const trimmed = query.trim();
  // Only a proper subset narrows the search. A shared label (including a
  // single workspace) must leave the session text filter in effect.
  const searchable = options.workspaces.filter(
    (workspace) =>
      workspace.trusted !== false &&
      ((options.qualified && scope === 'all') ||
        workspace.cwd === options.primaryWorkspaceCwd),
  );
  const matches = trimmed
    ? searchable.filter((workspace) =>
        matchesWorkspaceQuery([workspaceLabel(workspace)], trimmed),
      )
    : [];
  const exemptCwds =
    matches.length < searchable.length ? matches.map(({ cwd }) => cwd) : [];
  const { entries, loading, failed, retry, progress, stopped, stop } =
    useSessionSearch({
      ...options,
      client:
        customContent === undefined && !suppressDaemon
          ? options.client
          : undefined,
      initialSessions: suppressDaemon ? [] : options.initialSessions,
      // Streaming emits only text hits. Name matches need the catalog.
      streamingSupported:
        !exemptCwds.length &&
        (options.streamingSupported ??
          capabilityFeatures?.includes('session_search_stream') === true),
      scope,
      query,
      exemptCwds,
    });
  const narrowed = exemptCwds.length
    ? entries.filter(
        ({ workspaceCwd }) =>
          workspaceCwd !== undefined && exemptCwds.includes(workspaceCwd),
      )
    : entries;
  // Only fall back to text hits once all workspace results have arrived.
  const daemonEntries = suppressDaemon
    ? []
    : !loading && !narrowed.length
      ? entries
      : narrowed;
  const daemonLoading = suppressDaemon ? false : loading;
  const daemonFailed = suppressDaemon ? false : failed;
  const daemonProgress = suppressDaemon ? undefined : progress;
  const daemonStopped = suppressDaemon ? false : stopped;
  const effectiveLoading =
    daemonLoading || (includeManaged && Boolean(managedLoading));
  const effectiveFailed =
    daemonFailed || (includeManaged && Boolean(managedFailed));
  const managedEntries = useMemo(() => {
    if (!managedCandidates?.length || !includeManaged) return [];
    const scoped =
      scope === 'current' && managedActive
        ? managedCandidates.filter((candidate) =>
            activeManagedWorkspaceId
              ? candidate.workspaceId === activeManagedWorkspaceId
              : !candidate.workspaceId,
          )
        : managedCandidates;
    return trimmed
      ? scoped.filter((candidate) =>
          matchesManagedSearchQuery(candidate, trimmed),
        )
      : scoped.slice(0, 20);
  }, [
    activeManagedWorkspaceId,
    includeManaged,
    managedActive,
    managedCandidates,
    scope,
    trimmed,
  ]);
  const totalCount = daemonEntries.length + managedEntries.length;
  const activeIndex = Math.min(selected, totalCount - 1);
  const activeId = activeIndex >= 0 ? `${id}-${activeIndex}` : undefined;

  useEffect(() => {
    if (activeId)
      document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  const select = (entry: SearchEntry) => {
    onClose();
    onSelect(entry);
  };

  const selectManaged = (candidate: ManagedSidebarSearchCandidate) => {
    onClose();
    candidate.onSelect();
  };

  const retryFailed = () => {
    if (!suppressDaemon) retry();
    if (includeManaged) onRetryManaged?.();
  };

  const { keyboardMode } = useListboxKeyboard({
    itemCount: totalCount,
    activeIndex,
    onActiveIndexChange: setSelected,
    onConfirm: (index) => {
      if (index < daemonEntries.length) {
        const entry = daemonEntries[index];
        if (entry) select(entry);
        return;
      }
      const managed = managedEntries[index - daemonEntries.length];
      if (managed) selectManaged(managed);
    },
    enabled: customContent === undefined,
    scope: panelRef,
  });

  return (
    <SearchDialogShell
      query={query}
      onQueryChange={(value) => {
        setQuery(value);
        setSelected(0);
        onQueryChange(value);
      }}
      onClose={onClose}
      restoreFocus={restoreFocus}
      loading={effectiveLoading && customContent === undefined}
      showNavigateHints={customContent === undefined}
      contentRef={panelRef}
      inputAriaControls={customContent === undefined ? id : undefined}
      inputActiveDescendant={customContent === undefined ? activeId : undefined}
      statusRegion={
        customContent === undefined &&
        daemonProgress &&
        (daemonLoading || daemonStopped) ? (
          <div
            role="region"
            aria-label={
              daemonLoading
                ? daemonProgress.stage === 'metadata'
                  ? t('sidebar.searchStageMetadata')
                  : t('sidebar.searchStageContent')
                : t('sidebar.searchWorkspaceProgress', {
                    completed: daemonProgress.completedWorkspaces,
                    total: daemonProgress.totalWorkspaces,
                  })
            }
            className="shrink-0 border-b border-border/60 px-5 py-2 text-[11px] text-muted-foreground"
          >
            {/* Stage changes are announced once while loading; frame-by-frame
                counters stay out of the live region so assistive tech is not
                flooded, and a stopped search stops announcing active stages. */}
            {daemonLoading && (
              <span className="sr-only" role="status" aria-live="polite">
                {daemonProgress.stage === 'metadata'
                  ? t('sidebar.searchStageMetadata')
                  : t('sidebar.searchStageContent')}
              </span>
            )}
            <div className="flex items-center gap-2">
              {daemonLoading && (
                <span className="truncate">
                  {daemonProgress.stage === 'metadata'
                    ? t('sidebar.searchStageMetadata')
                    : t('sidebar.searchStageContent')}
                </span>
              )}
              <span className="ms-auto shrink-0 tabular-nums">
                {t('sidebar.searchWorkspaceProgress', {
                  completed: daemonProgress.completedWorkspaces,
                  total: daemonProgress.totalWorkspaces,
                })}
              </span>
              {daemonLoading && (
                <button
                  type="button"
                  onClick={stop}
                  className="shrink-0 rounded px-2 py-0.5 text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {t('sidebar.searchStop')}
                </button>
              )}
            </div>
            {daemonProgress.activeWorkspace && (
              <div className="mt-0.5 flex items-center gap-2">
                <span className="truncate">
                  {options.workspaces.find(
                    (workspace) =>
                      workspace.cwd === daemonProgress.activeWorkspace,
                  )?.displayName ||
                    daemonProgress.activeWorkspace
                      .split(/[\\/]/)
                      .filter(Boolean)
                      .pop() ||
                    daemonProgress.activeWorkspace}
                </span>
                {daemonProgress.totalFiles !== undefined && (
                  <span className="ms-auto shrink-0 tabular-nums">
                    {t('sidebar.searchFileProgress', {
                      scanned: daemonProgress.scannedFiles ?? 0,
                      total: daemonProgress.totalFiles,
                    })}
                  </span>
                )}
              </div>
            )}
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={daemonProgress.totalWorkspaces}
              aria-valuenow={daemonProgress.completedWorkspaces}
              aria-label={t('sidebar.searchWorkspaceProgress', {
                completed: daemonProgress.completedWorkspaces,
                total: daemonProgress.totalWorkspaces,
              })}
              className="mt-1.5 h-1 overflow-hidden rounded-full bg-muted"
            >
              <div
                className="h-full rounded-full bg-primary transition-[width]"
                style={{
                  width: `${
                    daemonProgress.totalWorkspaces > 0
                      ? Math.min(
                          100,
                          Math.round(
                            (daemonProgress.completedWorkspaces /
                              daemonProgress.totalWorkspaces) *
                              100,
                          ),
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
          </div>
        ) : undefined
      }
    >
      {additionalContent}
      {customContent !== undefined ? (
        customContent
      ) : (
        <>
          <div className="flex items-center gap-2 px-3 pt-2 pb-3 text-xs font-medium text-muted-foreground">
            <span className="truncate">
              {trimmed
                ? t('sidebar.searchResults')
                : t('sidebar.recentSessions')}
            </span>
            <div
              role="group"
              aria-label={t('sidebar.workspaceFilter')}
              className="ms-auto flex shrink-0 overflow-hidden rounded-md border border-border/60"
            >
              {(['all', 'current'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={scope === value}
                  onClick={() => {
                    setScope(value);
                    setSelected(0);
                  }}
                  className={`px-2 py-1 text-[11px] font-normal focus-visible:outline-2 focus-visible:outline-ring ${
                    scope === value
                      ? 'bg-accent text-foreground'
                      : 'text-muted-foreground hover:bg-accent/60'
                  }`}
                >
                  {value === 'all'
                    ? t('sidebar.searchScopeAll')
                    : t('sidebar.searchScopeCurrent')}
                </button>
              ))}
            </div>
          </div>
          {Boolean(
            daemonProgress?.timedOutWorkspaces.length || daemonStopped,
          ) && (
            <div
              role="status"
              className="flex items-center justify-between gap-3 px-3 pb-3 text-xs text-muted-foreground"
            >
              <span>
                {daemonProgress?.timedOutWorkspaces.length && daemonStopped
                  ? `${t('sidebar.searchTimedOut')} ${t('sidebar.searchStopped')}`
                  : daemonProgress?.timedOutWorkspaces.length
                    ? t('sidebar.searchTimedOut')
                    : t('sidebar.searchStopped')}
              </span>
              <button
                type="button"
                onClick={retry}
                className="shrink-0 rounded px-2 py-1 text-foreground hover:bg-accent"
              >
                {t('common.retry')}
              </button>
            </div>
          )}
          {Boolean(daemonProgress?.truncatedWorkspaces.length) && (
            <div className="px-3 pb-2 text-[11px] text-muted-foreground">
              {t('sidebar.searchTruncated')}
            </div>
          )}
          {includeManaged && Boolean(trimmed) && managedTruncated && (
            <div
              className="px-3 pb-2 text-[11px] text-muted-foreground"
              data-managed-search-truncated
            >
              {t('managed.searchTruncated')}
            </div>
          )}
          {effectiveFailed && (
            <div
              role="status"
              className="flex items-center justify-between gap-3 px-3 pb-3 text-xs text-muted-foreground"
            >
              <span>{t('sidebar.searchPartialFailure')}</span>
              <button
                type="button"
                onClick={retryFailed}
                className="shrink-0 rounded px-2 py-1 text-foreground hover:bg-accent"
              >
                {t('common.retry')}
              </button>
            </div>
          )}
          <div
            id={id}
            role="listbox"
            aria-label={t('sidebar.searchResults')}
            aria-busy={effectiveLoading}
          >
            {daemonEntries.map((entry, index) => {
              const title =
                entry.session.displayName?.trim() ||
                t('sidebar.untitledSession');
              const workspaceName = entry.workspaceCwd
                ? options.workspaces.find(
                    (workspace) => workspace.cwd === entry.workspaceCwd,
                  )?.displayName ||
                  entry.workspaceCwd.split(/[\\/]/).filter(Boolean).pop() ||
                  entry.workspaceCwd
                : t('sidebar.noWorkspace');
              return (
                <div
                  id={`${id}-${index}`}
                  key={JSON.stringify([
                    entry.workspaceCwd,
                    entry.session.sessionId,
                  ])}
                  role="option"
                  aria-selected={index === activeIndex}
                  className={`group flex cursor-pointer items-center gap-3 rounded-lg px-3 py-3 ${
                    index === activeIndex
                      ? 'bg-accent'
                      : keyboardMode
                        ? ''
                        : 'hover:bg-accent/60'
                  }`}
                  onPointerMove={(event) => {
                    if (event.pointerType === 'mouse') setSelected(index);
                  }}
                  onClick={() => select(entry)}
                >
                  <MessageCircleIcon
                    className="size-[18px] shrink-0 text-muted-foreground"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-foreground">
                      <Match text={title} query={trimmed} />
                    </div>
                    {entry.snippet && (
                      <div className="mt-1 truncate text-xs text-muted-foreground">
                        <Match text={entry.snippet} query={trimmed} />
                      </div>
                    )}
                  </div>
                  <span
                    title={entry.workspaceCwd}
                    className="max-w-24 truncate text-xs text-muted-foreground"
                  >
                    {workspaceName}
                  </span>
                  <CornerDownLeftIcon
                    className={`hidden size-3.5 shrink-0 text-muted-foreground sm:block ${index === activeIndex ? '' : 'invisible'}`}
                    aria-hidden="true"
                  />
                </div>
              );
            })}
            {managedEntries.map((candidate, offset) => {
              const index = daemonEntries.length + offset;
              const title = candidate.title.trim() || candidate.sessionId;
              const wsLabel =
                candidate.workspaceLabel ||
                candidate.workspaceId ||
                t('managed.sessions');
              return (
                <div
                  id={`${id}-${index}`}
                  key={`managed:${candidate.sessionId}`}
                  role="option"
                  aria-selected={index === activeIndex}
                  data-managed-search-option={candidate.sessionId}
                  className={`group flex cursor-pointer items-center gap-3 rounded-lg px-3 py-3 ${
                    index === activeIndex
                      ? 'bg-accent'
                      : keyboardMode
                        ? ''
                        : 'hover:bg-accent/60'
                  }`}
                  onPointerMove={(event) => {
                    if (event.pointerType === 'mouse') setSelected(index);
                  }}
                  onClick={() => selectManaged(candidate)}
                >
                  <CloudIcon
                    className="size-[18px] shrink-0 text-muted-foreground"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-foreground">
                      <Match text={title} query={trimmed} />
                    </div>
                    {candidate.snippet && (
                      <div
                        className="mt-1 truncate text-xs text-muted-foreground"
                        data-managed-search-snippet
                      >
                        <SnippetMatch
                          snippet={candidate.snippet}
                          matchStart={candidate.matchStart}
                          matchEnd={candidate.matchEnd}
                          query={trimmed}
                        />
                      </div>
                    )}
                  </div>
                  <span
                    title={wsLabel}
                    className="max-w-28 truncate text-xs text-muted-foreground"
                  >
                    <Match text={wsLabel} query={trimmed} />
                  </span>
                  <CornerDownLeftIcon
                    className={`hidden size-3.5 shrink-0 text-muted-foreground sm:block ${index === activeIndex ? '' : 'invisible'}`}
                    aria-hidden="true"
                  />
                </div>
              );
            })}
          </div>
          {!totalCount && !effectiveFailed && (
            <div
              role="status"
              className="flex h-60 flex-col items-center justify-center gap-3 px-6 text-center"
            >
              <SearchIcon
                className="size-7 text-muted-foreground/60"
                strokeWidth={1.5}
                aria-hidden="true"
              />
              <p className="text-sm text-muted-foreground">
                {effectiveLoading
                  ? t('sidebar.searchLoading')
                  : trimmed
                    ? t('sidebar.searchEmpty')
                    : t('sidebar.searchRecentEmpty')}
              </p>
              {!effectiveLoading && trimmed && (
                <p className="text-xs text-muted-foreground">
                  {t('sidebar.searchEmptyHint')}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </SearchDialogShell>
  );
}
