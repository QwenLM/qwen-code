/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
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
import { ArrowKeyHistoryContext } from '../../WebShellContexts';
import { useBrowserNotificationSettings } from '../../browser-turn-notifications';
import { useThemePresets } from '../../themeContext';
import { runNavigationWithGuard } from '../../unsaved-navigation-guard';
import { isItemVisible } from '../../settings';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { workspaceLabel } from '../../utils/workspace';
import { matchesWorkspaceQuery } from '../../utils/workspace/workspaceFilter';
import { SearchDialogShell } from '../../sidebar-core/SearchDialogShell';
import {
  matchesManagedSearchQuery,
  type ManagedSidebarSearchCandidate,
} from '../managed/managed-sidebar-bridge';
import {
  useSessionSearch,
  type SessionSearchScope,
} from './use-session-search';
import {
  isPalettePinned,
  useCommandPaletteStore,
} from './command-palette-frecency';
import { useCommandPaletteI18n } from './command-palette-i18n';
import {
  buildActionAndCommandPaletteItems,
  buildEmptyPaletteGroups,
  buildSettingPaletteItems,
  filterAndRankCommandsAndActions,
  filterAndRankSettings,
  sliceForAllTab,
  type CommandPaletteContextProps,
  type CommandPaletteFilter,
  type LocalPaletteItem,
} from './command-palette-items';
import {
  CommandPaletteFilterBar,
  CommandPaletteRow,
  PaletteSectionHeading,
} from './CommandPaletteParts';

type SearchOptions = Parameters<typeof useSessionSearch>[0];
type SearchEntry = ReturnType<typeof useSessionSearch>['entries'][number];

type UnifiedFlatItem =
  | { kind: 'local'; item: LocalPaletteItem; sectionId: string }
  | { kind: 'daemon-session'; entry: SearchEntry }
  | { kind: 'managed-session'; candidate: ManagedSidebarSearchCandidate };

function flatEntryKey(entry: UnifiedFlatItem | undefined): string | undefined {
  if (!entry) return undefined;
  if (entry.kind === 'local') return `local:${entry.item.id}`;
  if (entry.kind === 'daemon-session') {
    return [
      'daemon',
      entry.entry.workspaceCwd,
      entry.entry.session.sessionId,
    ].join(':');
  }
  return [
    'managed',
    entry.candidate.workspaceId,
    entry.candidate.sessionId,
  ].join(':');
}

interface LocalSectionRender {
  id: string;
  label: string;
  items: Array<{ item: LocalPaletteItem; index: number }>;
  totalCount?: number;
  viewAllFilter?: CommandPaletteFilter;
}

export interface SessionSearchDialogProps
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
  /**
   * Optional unified Cmd+K command palette sources (settings, workspace
   * actions, custom slash commands). When omitted, the dialog operates in
   * session-only search mode.
   */
  commandPalette?: CommandPaletteContextProps;
}

let cachedMatchQuery: string | null = null;
let cachedMatchPattern: RegExp | null = null;

function matchPattern(query: string): RegExp {
  if (query !== cachedMatchQuery) {
    cachedMatchQuery = query;
    cachedMatchPattern = new RegExp(
      query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      'i',
    );
  }
  return cachedMatchPattern!;
}

function Match({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const match = matchPattern(query).exec(text);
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
  commandPalette,
  ...options
}: SessionSearchDialogProps) {
  const { t } = useI18n();
  const pt = useCommandPaletteI18n();
  const [query, setQuery] = useState('');
  const [selected, setSelectedState] = useState(0);
  const [selectionResetNonce, setSelectionResetNonce] = useState(0);
  const selectedRef = useRef(0);
  const selectionAnchorRef = useRef<{ index: number; key?: string }>({
    index: 0,
  });
  const setSelected = useCallback((next: number) => {
    if (selectedRef.current === next) return;
    selectedRef.current = next;
    selectionAnchorRef.current = { index: next };
    setSelectedState(next);
  }, []);
  const resetSelected = useCallback(() => {
    selectedRef.current = 0;
    selectionAnchorRef.current = { index: 0 };
    setSelectedState(0);
    setSelectionResetNonce((nonce) => nonce + 1);
  }, []);
  const [scope, setScope] = useState<SessionSearchScope>('all');
  const [filter, setFilter] = useState<CommandPaletteFilter>('all');
  const unifiedPaletteEnabled =
    commandPalette !== undefined && customContent === undefined;
  const {
    snapshot: paletteSnapshot,
    recordUsage,
    togglePin,
  } = useCommandPaletteStore(unifiedPaletteEnabled);

  const themePresets = useThemePresets();
  const arrowKeyHistory = useContext(ArrowKeyHistoryContext);
  const notifications = useBrowserNotificationSettings();
  const hasAppearance =
    Boolean(themePresets.onThemePresetChange) &&
    isItemVisible('builtin:appearance', commandPalette?.settingsPresentation);
  const hasArrowKeyHistory = arrowKeyHistory !== null;
  const hasNotifications = notifications !== undefined;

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
  const suppressRestoreFocusRef = useRef(false);
  const focusSearchInput = useCallback(() => {
    panelRef.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, []);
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
  const daemonEntries = useMemo(() => {
    const narrowed = exemptCwds.length
      ? entries.filter(
          ({ workspaceCwd }) =>
            workspaceCwd !== undefined &&
            exemptCwds.includes(workspaceCwd),
        )
      : entries;
    // Only fall back to text hits once all workspace results have arrived.
    return suppressDaemon
      ? []
      : !loading && !narrowed.length
        ? entries
        : narrowed;
  }, [entries, suppressDaemon, exemptCwds, loading]);
  const daemonLoading = suppressDaemon ? false : loading;
  const daemonFailed = suppressDaemon ? false : failed;
  const daemonProgress = suppressDaemon ? undefined : progress;
  const daemonStopped = suppressDaemon ? false : stopped;
  const effectiveLoading =
    daemonLoading || (includeManaged && Boolean(managedLoading));
  const effectiveFailed =
    daemonFailed || (includeManaged && Boolean(managedFailed));
  const normalizedQuery = trimmed.toLowerCase();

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

  const settingItems = useMemo(() => {
    if (!unifiedPaletteEnabled || !commandPalette) return [];
    return buildSettingPaletteItems({
      settings: commandPalette.workspaceSettings ?? [],
      settingsAvailable: commandPalette.settingsAvailable !== false,
      presentation: commandPalette.settingsPresentation,
      workspaceSettingsWritable:
        commandPalette.workspaceSettingsWritable ?? true,
      hasAppearance,
      hasArrowKeyHistory,
      hasNotifications,
      hasLiveSetup: Boolean(commandPalette.hasLiveSetup),
      hasModelManagement: Boolean(commandPalette.hasModelManagement),
      t,
    });
  }, [
    commandPalette,
    hasAppearance,
    hasArrowKeyHistory,
    hasNotifications,
    t,
    unifiedPaletteEnabled,
  ]);

  const commandAndActionItems = useMemo(() => {
    if (!unifiedPaletteEnabled || !commandPalette) return [];
    return buildActionAndCommandPaletteItems(
      commandPalette,
      options.workspaces,
      pt,
    );
  }, [commandPalette, options.workspaces, pt, unifiedPaletteEnabled]);

  const matchedSettings = useMemo(() => {
    if (!unifiedPaletteEnabled) return [];
    return filterAndRankSettings(
      settingItems,
      normalizedQuery,
      paletteSnapshot,
      t,
      hasAppearance,
    );
  }, [
    hasAppearance,
    normalizedQuery,
    paletteSnapshot,
    settingItems,
    t,
    unifiedPaletteEnabled,
  ]);

  const matchedCommands = useMemo(() => {
    if (!unifiedPaletteEnabled) return [];
    return filterAndRankCommandsAndActions(
      commandAndActionItems,
      normalizedQuery,
      paletteSnapshot,
    );
  }, [
    commandAndActionItems,
    normalizedQuery,
    paletteSnapshot,
    unifiedPaletteEnabled,
  ]);

  const showSessions =
    !unifiedPaletteEnabled || filter === 'all' || filter === 'sessions';
  const sessionTotal = daemonEntries.length + managedEntries.length;

  const { localSections, flatItems, sessionStartIndex } = useMemo(() => {
    const flat: UnifiedFlatItem[] = [];
    const sections: LocalSectionRender[] = [];

    const pushSection = (
      sectionId: string,
      label: string,
      items: readonly LocalPaletteItem[],
      meta?: { totalCount?: number; viewAllFilter?: CommandPaletteFilter },
    ) => {
      if (items.length === 0) return;
      const indexed: Array<{ item: LocalPaletteItem; index: number }> = [];
      for (const item of items) {
        const index = flat.length;
        flat.push({ kind: 'local', item, sectionId });
        indexed.push({ item, index });
      }
      sections.push({
        id: sectionId,
        label,
        items: indexed,
        totalCount: meta?.totalCount,
        viewAllFilter: meta?.viewAllFilter,
      });
    };

    if (unifiedPaletteEnabled) {
      if (!normalizedQuery) {
        const groups = buildEmptyPaletteGroups({
          filter,
          settings: matchedSettings,
          commandsAndActions: matchedCommands,
          snapshot: paletteSnapshot,
        });
        pushSection('pinned', pt('palette.section.pinned'), groups.pinned);
        pushSection(
          'frequent',
          pt('palette.section.frequent'),
          groups.frequent,
        );
        pushSection(
          'quick-actions',
          pt('palette.section.quickActions'),
          groups.quickActions,
        );
        pushSection(
          'settings-idle',
          pt('palette.section.settings'),
          groups.settingsPreview,
        );
        pushSection(
          'commands-idle',
          pt('palette.section.commands'),
          groups.commandsPreview,
        );
      } else {
        if (filter === 'all') {
          const cmdSlice = sliceForAllTab(matchedCommands);
          pushSection(
            'commands',
            pt('palette.section.commands'),
            cmdSlice.visible,
            cmdSlice.hasMore
              ? {
                  totalCount: cmdSlice.totalCount,
                  viewAllFilter: 'commands',
                }
              : undefined,
          );
          const settingSlice = sliceForAllTab(matchedSettings);
          pushSection(
            'settings',
            pt('palette.section.settings'),
            settingSlice.visible,
            settingSlice.hasMore
              ? {
                  totalCount: settingSlice.totalCount,
                  viewAllFilter: 'settings',
                }
              : undefined,
          );
        } else if (filter === 'commands') {
          pushSection(
            'commands',
            pt('palette.section.commands'),
            matchedCommands,
          );
        } else if (filter === 'settings') {
          pushSection(
            'settings',
            pt('palette.section.settings'),
            matchedSettings,
          );
        }
      }
    }

    const startIndex = flat.length;
    if (showSessions) {
      for (const entry of daemonEntries) {
        flat.push({ kind: 'daemon-session', entry });
      }
      for (const candidate of managedEntries) {
        flat.push({ kind: 'managed-session', candidate });
      }
    }

    return {
      localSections: sections,
      flatItems: flat,
      sessionStartIndex: startIndex,
    };
  }, [
    daemonEntries,
    filter,
    managedEntries,
    matchedCommands,
    matchedSettings,
    normalizedQuery,
    paletteSnapshot,
    pt,
    showSessions,
    unifiedPaletteEnabled,
  ]);

  const totalCount = flatItems.length;
  const activeIndex = Math.min(selected, totalCount - 1);
  const activeId = activeIndex >= 0 ? `${id}-${activeIndex}` : undefined;

  useLayoutEffect(() => {
    const currentKey = flatEntryKey(flatItems[activeIndex]);
    const previous = selectionAnchorRef.current;
    if (previous.index === activeIndex) {
      if (previous.key !== undefined && previous.key !== currentKey) {
        const nextIndex = flatItems.findIndex(
          (entry) => flatEntryKey(entry) === previous.key,
        );
        if (nextIndex >= 0 && nextIndex !== activeIndex) {
          selectionAnchorRef.current = { index: nextIndex, key: previous.key };
          selectedRef.current = nextIndex;
          setSelectedState(nextIndex);
          return;
        }
      }
    }
    if (activeIndex >= 0 && selectedRef.current !== activeIndex) {
      selectedRef.current = activeIndex;
      setSelectedState(activeIndex);
    }
    selectionAnchorRef.current = { index: activeIndex, key: currentKey };
  }, [activeIndex, flatItems]);

  useEffect(() => {
    if (!activeId) return;
    panelRef.current
      ?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId, filter, normalizedQuery, scope, selectionResetNonce]);

  const select = useCallback(
    (entry: SearchEntry) => {
      runNavigationWithGuard(() => {
        onClose();
        onSelect(entry);
      });
    },
    [onClose, onSelect],
  );

  const selectManaged = useCallback(
    (candidate: ManagedSidebarSearchCandidate) => {
      runNavigationWithGuard(() => {
        onClose();
        candidate.onSelect();
      });
    },
    [onClose],
  );

  const activateLocalItem = useCallback(
    (item: LocalPaletteItem, forceExecute = false) => {
      if (item.kind === 'action') {
        if (item.disabled) return;
        const activate = () => {
          recordUsage(item.id);
          onClose();
          item.run();
        };
        if (item.navigates === false) {
          activate();
        } else {
          runNavigationWithGuard(activate);
        }
        return;
      }
      if (item.kind === 'setting') {
        runNavigationWithGuard(() => {
          recordUsage(item.id);
          if (commandPalette?.onOpenSettingTarget) {
            suppressRestoreFocusRef.current = true;
          }
          onClose();
          commandPalette?.onOpenSettingTarget?.(item.target);
        });
        return;
      }
      runNavigationWithGuard(() => {
        recordUsage(item.id);
        if (commandPalette?.onRunCommand) {
          suppressRestoreFocusRef.current = true;
        }
        onClose();
        commandPalette?.onRunCommand?.(
          item.command,
          forceExecute || item.autoExecute ? 'execute' : 'insert',
        );
      });
    },
    [commandPalette, onClose, recordUsage],
  );

  const handleRowHover = useCallback(
    (index: number) => setSelected(index),
    [setSelected],
  );
  const handleRowActivate = useCallback(
    (item: LocalPaletteItem) => activateLocalItem(item, false),
    [activateLocalItem],
  );

  const activateFlatIndex = useCallback(
    (index: number, forceExecute = false) => {
      const target = flatItems[index];
      if (!target) return;
      if (target.kind === 'local') {
        activateLocalItem(target.item, forceExecute);
        return;
      }
      if (target.kind === 'daemon-session') {
        select(target.entry);
        return;
      }
      selectManaged(target.candidate);
    },
    [activateLocalItem, flatItems, select, selectManaged],
  );

  useEffect(() => {
    if (!unifiedPaletteEnabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Enter' ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      const panel = panelRef.current;
      const targetNode = (event.composedPath()[0] ??
        event.target) as Node | null;
      if (!panel || !targetNode || !panel.contains(targetNode)) return;
      const active = flatItems[activeIndex];
      if (
        !active ||
        active.kind !== 'local' ||
        active.item.kind !== 'command'
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      activateFlatIndex(activeIndex, true);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activateFlatIndex, activeIndex, flatItems, unifiedPaletteEnabled]);

  const retryFailed = () => {
    if (!suppressDaemon) retry();
    if (includeManaged) onRetryManaged?.();
  };

  const { keyboardMode } = useListboxKeyboard({
    itemCount: totalCount,
    activeIndex,
    onActiveIndexChange: setSelected,
    onConfirm: (index) => activateFlatIndex(index, false),
    enabled: customContent === undefined,
    scope: panelRef,
  });

  const filterCounts = useMemo(
    () => ({
      all: sessionTotal + matchedSettings.length + matchedCommands.length,
      sessions: sessionTotal,
      settings: matchedSettings.length,
      commands: matchedCommands.length,
    }),
    [matchedCommands.length, matchedSettings.length, sessionTotal],
  );

  const showSessionProgress =
    customContent === undefined &&
    showSessions &&
    daemonProgress &&
    (daemonLoading || daemonStopped);

  const renderEmptyState = () => {
    if (totalCount > 0) return null;
    if (showSessions && effectiveFailed) return null;

    if (unifiedPaletteEnabled && filter === 'settings') {
      return (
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
            {trimmed
              ? pt('palette.empty.settings')
              : pt('palette.empty.settingsIdle')}
          </p>
          {trimmed && (
            <p className="text-xs text-muted-foreground">
              {pt('palette.empty.settingsHint')}
            </p>
          )}
        </div>
      );
    }

    if (unifiedPaletteEnabled && filter === 'commands') {
      return (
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
            {trimmed
              ? pt('palette.empty.commands')
              : pt('palette.empty.commandsIdle')}
          </p>
          {trimmed && (
            <p className="text-xs text-muted-foreground">
              {pt('palette.empty.commandsHint')}
            </p>
          )}
        </div>
      );
    }

    return (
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
              ? unifiedPaletteEnabled && filter === 'all'
                ? pt('palette.empty.all')
                : t('sidebar.searchEmpty')
              : t('sidebar.searchRecentEmpty')}
        </p>
        {!effectiveLoading && trimmed && (
          <p className="text-xs text-muted-foreground">
            {unifiedPaletteEnabled && filter === 'all'
              ? pt('palette.empty.allHint')
              : t('sidebar.searchEmptyHint')}
          </p>
        )}
      </div>
    );
  };

  const activeItem = activeIndex >= 0 ? flatItems[activeIndex] : undefined;
  const activeCommandCanForceRun =
    unifiedPaletteEnabled &&
    activeItem?.kind === 'local' &&
    activeItem.item.kind === 'command' &&
    !activeItem.item.autoExecute;
  const forceRunShortcutLabel =
    typeof navigator !== 'undefined' &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform ?? '')
      ? '⌘↵'
      : 'Ctrl↵';

  const viewAllSections = localSections.filter(
    (section) => section.viewAllFilter && section.totalCount !== undefined,
  );
  const showWorkspaceScope = showSessions && customContent === undefined;
  const showSessionStatuses =
    customContent === undefined &&
    showSessions &&
    Boolean(
      daemonProgress?.timedOutWorkspaces.length ||
        daemonStopped ||
        daemonProgress?.truncatedWorkspaces.length ||
        (includeManaged && trimmed && managedTruncated) ||
        effectiveFailed,
    );
  const scopeSwitcher = showWorkspaceScope ? (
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
            resetSelected();
            focusSearchInput();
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
  ) : null;
  const sessionNotices = showSessionStatuses ? (
    <div
      role="status"
      data-palette-session-notices=""
      className="shrink-0 space-y-1.5 border-b border-border/60 px-5 py-2 text-xs text-muted-foreground"
    >
      {Boolean(daemonProgress?.timedOutWorkspaces.length || daemonStopped) && (
        <div className="flex items-center justify-between gap-3">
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
        <div className="text-[11px]">{t('sidebar.searchTruncated')}</div>
      )}
      {includeManaged && Boolean(trimmed) && managedTruncated && (
        <div className="text-[11px]" data-managed-search-truncated>
          {t('managed.searchTruncated')}
        </div>
      )}
      {effectiveFailed && (
        <div className="flex items-center justify-between gap-3">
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
    </div>
  ) : null;

  return (
    <SearchDialogShell
      query={query}
      onQueryChange={(value) => {
        setQuery(value);
        resetSelected();
        onQueryChange(value);
      }}
      onClose={onClose}
      restoreFocus={restoreFocus}
      shouldRestoreFocus={() => !suppressRestoreFocusRef.current}
      ariaLabel={unifiedPaletteEnabled ? pt('palette.ariaLabel') : undefined}
      placeholder={
        unifiedPaletteEnabled ? pt('palette.placeholder') : undefined
      }
      loading={showSessions && effectiveLoading && customContent === undefined}
      showNavigateHints={customContent === undefined}
      footerExtraHints={
        activeCommandCanForceRun ? (
          <span className="flex items-center gap-1" data-palette-run-hint="">
            <kbd className="rounded border border-border px-1">
              {forceRunShortcutLabel}
            </kbd>
            {pt('palette.hint.run')}
          </span>
        ) : undefined
      }
      contentRef={panelRef}
      inputAriaControls={customContent === undefined ? id : undefined}
      inputActiveDescendant={customContent === undefined ? activeId : undefined}
      filterBar={
        unifiedPaletteEnabled || showWorkspaceScope ? (
          <>
            {unifiedPaletteEnabled && (
              <CommandPaletteFilterBar
                activeFilter={filter}
                onSelectFilter={(next) => {
                  setFilter(next);
                  resetSelected();
                  focusSearchInput();
                }}
                counts={filterCounts}
                showCounts={Boolean(trimmed)}
                pt={pt}
              />
            )}
            {(viewAllSections.length > 0 || showWorkspaceScope) && (
              <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-4 py-1.5">
                {viewAllSections.map((section) => (
                  <button
                    key={section.id}
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setFilter(section.viewAllFilter!);
                      resetSelected();
                      focusSearchInput();
                    }}
                    className="rounded px-1.5 py-0.5 text-xs font-normal text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    {pt('palette.section.viewAll', {
                      count: section.totalCount!,
                    })}
                  </button>
                ))}
                {scopeSwitcher}
              </div>
            )}
          </>
        ) : undefined
      }
      statusRegion={
        showSessionProgress || showSessionStatuses ? (
          <>
            {showSessionProgress && (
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
            )}
            {sessionNotices}
          </>
        ) : undefined
      }
    >
      {additionalContent}
      {customContent !== undefined ? (
        customContent
      ) : (
        <>
          <div
            id={id}
            role="listbox"
            aria-label={
              unifiedPaletteEnabled
                ? pt('palette.ariaLabel')
                : t('sidebar.searchResults')
            }
            aria-busy={showSessions && effectiveLoading}
          >
            {localSections.map((section) => (
              <div key={section.id} data-palette-section={section.id}>
                <PaletteSectionHeading label={section.label} />
                {section.items.map(({ item, index }) => (
                  <CommandPaletteRow
                    key={`${section.id}:${item.id}`}
                    id={`${id}-${index}`}
                    index={index}
                    item={item}
                    query={trimmed}
                    active={index === activeIndex}
                    keyboardNavigating={keyboardMode}
                    pinned={isPalettePinned(item.id, paletteSnapshot)}
                    onHover={handleRowHover}
                    onActivate={handleRowActivate}
                    onTogglePin={togglePin}
                    pt={pt}
                  />
                ))}
              </div>
            ))}
            {showSessions && (
              <>
                <div
                  role="presentation"
                  className={`flex items-center gap-2 px-3 pb-2 text-xs font-medium text-muted-foreground ${
                    localSections.length > 0 ? 'pt-3' : 'pt-2 pb-3'
                  }`}
                >
                  <span className="truncate">
                    {trimmed
                      ? t('sidebar.searchResults')
                      : t('sidebar.recentSessions')}
                  </span>
                </div>
                {daemonEntries.map((entry, offset) => {
                  const index = sessionStartIndex + offset;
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
                  const index =
                    sessionStartIndex + daemonEntries.length + offset;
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
              </>
            )}
          </div>
          {renderEmptyState()}
        </>
      )}
    </SearchDialogShell>
  );
}
