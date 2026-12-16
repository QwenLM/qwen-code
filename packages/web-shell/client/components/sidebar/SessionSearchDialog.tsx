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
  extends Omit<SearchOptions, 'query' | 'scope'> {
  onClose: () => void;
  onSelect: (entry: SearchEntry) => void;
  restoreFocus: HTMLElement | null;
  customContent?: ReactNode;
  additionalContent?: ReactNode;
  /** Structured Managed sessions participating directly in the dialog listbox. */
  managedCandidates?: readonly ManagedSidebarSearchCandidate[];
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

export function SessionSearchDialog({
  onClose,
  onSelect,
  restoreFocus,
  customContent,
  additionalContent,
  managedCandidates,
  onQueryChange,
  capabilityFeatures,
  ...options
}: SessionSearchDialogProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [scope, setScope] = useState<SessionSearchScope>('all');
  const panelRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const { entries, loading, failed, retry, progress, stopped, stop } =
    useSessionSearch({
      ...options,
      client: customContent === undefined ? options.client : undefined,
      streamingSupported:
        options.streamingSupported ??
        capabilityFeatures?.includes('session_search_stream') === true,
      scope,
      query,
    });
  const trimmed = query.trim();
  const managedEntries = useMemo(() => {
    if (!managedCandidates?.length || scope === 'current') return [];
    const matched = trimmed
      ? managedCandidates.filter((candidate) =>
          matchesManagedSearchQuery(candidate, trimmed),
        )
      : managedCandidates.slice(0, 20);
    return matched;
  }, [managedCandidates, scope, trimmed]);
  const totalCount = entries.length + managedEntries.length;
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

  const { keyboardMode } = useListboxKeyboard({
    itemCount: totalCount,
    activeIndex,
    onActiveIndexChange: setSelected,
    onConfirm: (index) => {
      if (index < entries.length) {
        const entry = entries[index];
        if (entry) select(entry);
        return;
      }
      const managed = managedEntries[index - entries.length];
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
      loading={loading && customContent === undefined}
      showNavigateHints={customContent === undefined}
      contentRef={panelRef}
      inputAriaControls={customContent === undefined ? id : undefined}
      inputActiveDescendant={customContent === undefined ? activeId : undefined}
      statusRegion={
        customContent === undefined && progress && (loading || stopped) ? (
          <div
            role="region"
            aria-label={
              loading
                ? progress.stage === 'metadata'
                  ? t('sidebar.searchStageMetadata')
                  : t('sidebar.searchStageContent')
                : t('sidebar.searchWorkspaceProgress', {
                    completed: progress.completedWorkspaces,
                    total: progress.totalWorkspaces,
                  })
            }
            className="shrink-0 border-b border-border/60 px-5 py-2 text-[11px] text-muted-foreground"
          >
            {/* Stage changes are announced once while loading; frame-by-frame
                counters stay out of the live region so assistive tech is not
                flooded, and a stopped search stops announcing active stages. */}
            {loading && (
              <span className="sr-only" role="status" aria-live="polite">
                {progress.stage === 'metadata'
                  ? t('sidebar.searchStageMetadata')
                  : t('sidebar.searchStageContent')}
              </span>
            )}
            <div className="flex items-center gap-2">
              {loading && (
                <span className="truncate">
                  {progress.stage === 'metadata'
                    ? t('sidebar.searchStageMetadata')
                    : t('sidebar.searchStageContent')}
                </span>
              )}
              <span className="ms-auto shrink-0 tabular-nums">
                {t('sidebar.searchWorkspaceProgress', {
                  completed: progress.completedWorkspaces,
                  total: progress.totalWorkspaces,
                })}
              </span>
              {loading && (
                <button
                  type="button"
                  onClick={stop}
                  className="shrink-0 rounded px-2 py-0.5 text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {t('sidebar.searchStop')}
                </button>
              )}
            </div>
            {progress.activeWorkspace && (
              <div className="mt-0.5 flex items-center gap-2">
                <span className="truncate">
                  {options.workspaces.find(
                    (workspace) => workspace.cwd === progress.activeWorkspace,
                  )?.displayName ||
                    progress.activeWorkspace
                      .split(/[\\/]/)
                      .filter(Boolean)
                      .pop() ||
                    progress.activeWorkspace}
                </span>
                {progress.totalFiles !== undefined && (
                  <span className="ms-auto shrink-0 tabular-nums">
                    {t('sidebar.searchFileProgress', {
                      scanned: progress.scannedFiles ?? 0,
                      total: progress.totalFiles,
                    })}
                  </span>
                )}
              </div>
            )}
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={progress.totalWorkspaces}
              aria-valuenow={progress.completedWorkspaces}
              aria-label={t('sidebar.searchWorkspaceProgress', {
                completed: progress.completedWorkspaces,
                total: progress.totalWorkspaces,
              })}
              className="mt-1.5 h-1 overflow-hidden rounded-full bg-muted"
            >
              <div
                className="h-full rounded-full bg-primary transition-[width]"
                style={{
                  width: `${
                    progress.totalWorkspaces > 0
                      ? Math.min(
                          100,
                          Math.round(
                            (progress.completedWorkspaces /
                              progress.totalWorkspaces) *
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
                  onClick={() => setScope(value)}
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
          {Boolean(progress?.timedOutWorkspaces.length || stopped) && (
            <div
              role="status"
              className="flex items-center justify-between gap-3 px-3 pb-3 text-xs text-muted-foreground"
            >
              <span>
                {progress?.timedOutWorkspaces.length && stopped
                  ? `${t('sidebar.searchTimedOut')} ${t('sidebar.searchStopped')}`
                  : progress?.timedOutWorkspaces.length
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
          {Boolean(progress?.truncatedWorkspaces.length) && (
            <div className="px-3 pb-2 text-[11px] text-muted-foreground">
              {t('sidebar.searchTruncated')}
            </div>
          )}
          {failed && (
            <div
              role="status"
              className="flex items-center justify-between gap-3 px-3 pb-3 text-xs text-muted-foreground"
            >
              <span>{t('sidebar.searchPartialFailure')}</span>
              <button
                type="button"
                onClick={retry}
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
            aria-busy={loading}
          >
            {entries.map((entry, index) => {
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
              const index = entries.length + offset;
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
          {!totalCount && !failed && (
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
                {loading
                  ? t('sidebar.searchLoading')
                  : trimmed
                    ? t('sidebar.searchEmpty')
                    : t('sidebar.searchRecentEmpty')}
              </p>
              {!loading && trimmed && (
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
