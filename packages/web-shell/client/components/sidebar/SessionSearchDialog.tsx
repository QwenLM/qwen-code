import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CornerDownLeftIcon,
  LoaderCircleIcon,
  MessageCircleIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import {
  useSessionSearch,
  type SessionSearchScope,
} from './use-session-search';
import sidebarStyles from './WebShellSidebar.module.css';

type SearchOptions = Parameters<typeof useSessionSearch>[0];
type SearchEntry = ReturnType<typeof useSessionSearch>['entries'][number];

interface SessionSearchDialogProps
  extends Omit<SearchOptions, 'query' | 'scope'> {
  onClose: () => void;
  onSelect: (entry: SearchEntry) => void;
  restoreFocus: HTMLElement | null;
  customContent?: ReactNode;
  additionalContent?: ReactNode;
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
  onQueryChange,
  capabilityFeatures,
  ...options
}: SessionSearchDialogProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [scope, setScope] = useState<SessionSearchScope>('all');
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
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
  const activeIndex = Math.min(selected, entries.length - 1);
  const activeId = activeIndex >= 0 ? `${id}-${activeIndex}` : undefined;
  const trimmed = query.trim();

  useEffect(() => {
    if (activeId)
      document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  useEffect(() => {
    // Radix dismisses on document capture and prevents the native IME
    // cancellation. Hide a composing Escape from that listener only, then
    // restore it before the event reaches the focused input (the same shape as
    // DialogShell's preserveImeEscape).
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229)
      ) {
        return;
      }
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      document.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { capture: true, once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });
    return () =>
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
  }, []);

  const select = (entry: SearchEntry) => {
    onClose();
    onSelect(entry);
  };

  const { keyboardMode } = useListboxKeyboard({
    itemCount: entries.length,
    activeIndex,
    onActiveIndexChange: setSelected,
    onConfirm: (index) => {
      const entry = entries[index];
      if (entry) select(entry);
    },
    enabled: customContent === undefined,
    scope: panelRef,
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        ref={panelRef}
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex w-[92vw] max-w-[48rem] flex-col gap-0 overflow-hidden rounded-2xl p-0 shadow-2xl sm:max-w-[48rem]"
        // The dialog portals outside the drawer subtree. These two markers are
        // what the App-level drawer guards key on: [data-web-shell-dialog]
        // keeps touch scrolling alive, and [data-keyboard-scope] leaves Escape
        // to the dialog instead of the drawer behind it.
        data-web-shell-dialog
        data-keyboard-scope
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (restoreFocus?.isConnected) restoreFocus.focus();
        }}
      >
        <DialogTitle className="sr-only">{t('sidebar.search')}</DialogTitle>
        <div className="flex h-16 shrink-0 items-center gap-3 border-b border-border/60 px-5">
          <SearchIcon
            className="size-5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            ref={inputRef}
            value={query}
            placeholder={t('sidebar.searchPlaceholder')}
            aria-label={t('sidebar.search')}
            autoComplete="off"
            aria-controls={customContent === undefined ? id : undefined}
            aria-activedescendant={
              customContent === undefined ? activeId : undefined
            }
            className="h-full rounded-none border-0 bg-transparent px-0 text-base shadow-none focus-visible:border-transparent focus-visible:ring-0 md:text-base dark:bg-transparent"
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(0);
              listRef.current?.scrollTo?.({ top: 0 });
              onQueryChange(event.target.value);
            }}
          />
          {loading && customContent === undefined && (
            <LoaderCircleIcon
              aria-label={t('common.loading')}
              className="size-4 shrink-0 animate-spin text-muted-foreground"
            />
          )}
          <DialogClose
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            aria-label={t('common.close')}
          >
            <XIcon className="size-4" />
          </DialogClose>
        </div>
        {customContent === undefined && progress && (loading || stopped) && (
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
        )}
        <div
          ref={listRef}
          className="h-[min(440px,60dvh)] overflow-y-auto overscroll-contain p-2"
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
              </div>
              {!entries.length && !failed && (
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
        </div>
        <div
          className={`flex min-h-10 shrink-0 items-center gap-4 border-t border-border/60 px-5 text-[11px] text-muted-foreground ${sidebarStyles.searchDialogKeyboardHints}`}
          data-web-shell-search-shortcuts=""
        >
          {customContent === undefined && (
            <>
              <span className="flex items-center gap-1">
                <ArrowUpIcon className="size-3" />
                <ArrowDownIcon className="size-3" />
                {t('sidebar.searchNavigate')}
              </span>
              <span className="flex items-center gap-1">
                <CornerDownLeftIcon className="size-3" />
                {t('sidebar.searchOpen')}
              </span>
            </>
          )}
          <span className="ms-auto flex items-center gap-1.5">
            <kbd className="rounded border border-border px-1">Esc</kbd>
            {t('common.close')}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
