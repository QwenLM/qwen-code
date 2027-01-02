import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type DragEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BlocksIcon,
  CopyIcon,
  EllipsisIcon,
  EyeIcon,
  InfoIcon,
  PencilIcon,
  UnlinkIcon,
  FolderClosedIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  LibraryBigIcon,
  SquarePenIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/utils';
import { ShowMoreButton } from '../../sidebar-core/ShowMoreButton';
import { useWorkspaceDragReorder } from '../../sidebar-core/use-workspace-drag-reorder';
import {
  moveOrderKey,
  reorderOrderKeys,
} from '../../sidebar-core/workspace-order-utils';
import { WorkspaceGroup } from '../../sidebar-core/WorkspaceGroup';
import sectionStyles from '../sidebar/WorkspaceSection.module.css';
import sidebarStyles from '../sidebar/WebShellSidebar.module.css';
import {
  hasWorkerWorkspaceContext,
  usePersonalWorkerCatalog,
} from './compute-nodes/PersonalWorkerCatalogProvider';
import {
  PersonalWorkerWorkspaceBadge,
  RemoteWorkerFolderIcon,
} from './compute-nodes/PersonalWorkerWorkspaceBadge';
import {
  formatPersonalWorkerTooltip,
  isPersonalWorkerWorkspaceId,
  type PersonalWorkerWorkspaceMeta,
} from './compute-nodes/personal-worker-workspace-meta';
import { useWorkerWorkspaceMessages } from './compute-nodes/worker-workspace-messages';
import { PersonalWorkerWorkspaceMenu } from './compute-nodes/PersonalWorkerWorkspaceMenu';
import { ManagedWorkspaceDetails } from './ManagedWorkspaceDetails';
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';
import type { SessionTitleHistoryLoader } from '../sidebar/sessionTitleHistory';
import {
  subscribeManagedWorkspaceRefresh,
  subscribeManagedWorkspaceRemoval,
} from './local-workspace-managed-import-state';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
} from './managed-agent-provider';
import type {
  ManagedSidebarHostReorder,
  ManagedSidebarWorkspaceOrder,
} from './managed-sidebar-bridge';
import { useManagedWorkspaceOrder } from './use-managed-workspace-order';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '../ui/dropdown-menu';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';
import { ManagedWorkspaceRestore } from './ManagedWorkspaceRestore';
import {
  ManagedWorkspaceActionDialog,
  type WorkspaceAction,
} from './ManagedWorkspaceActionDialog';
import { sameRelativeCwd } from './managed-git-session';
import type { Locator } from './managed-workspace-git';
import { useManagedGitMenu } from './use-managed-git-menu';
import { useManagedExtensionCount } from './use-managed-extension-count';

export type ManagedGitTarget = Locator | { credentialsFor: string };

interface WorkspaceNavigationGroup {
  workspace?: ManagedAgentWorkspace;
  sessions: ManagedAgentSessionSummary[];
}

export function ManagedWorkspaceNavigation({
  provider,
  clientId,
  sessionsTruncated = false,
  sessions,
  overviewSessions = sessions,
  sessionId,
  workspaceId,
  workspaceFilterId,
  mixed = false,
  workspaceTargets,
  hostReorder,
  scrollContainerRef,
  onWorkspaceOrderChange,
  active,
  search,
  revision,
  onSelectWorkspace,
  onClearWorkspace,
  onSelectSession,
  onWorkspacesChange,
  onWorkspaceRemoved,
  onWorkspaceRestored,
  onWorkspaceRenamed,
  onArtifactLibraryChange,
  onOpenArtifactLibrary,
  onOpenExtensions,
  onOpenGitHubPrs,
  onInvalidatePrPreview,
  onOpenGit,
  gitWorkspace,
  completedUnreadIds,
  getRefreshPrsAction,
  renderSessionActions,
}: {
  gitWorkspace?: { workspaceId: string; cwdRelative: string };
  provider: ManagedAgentProvider;
  onInvalidatePrPreview?: () => void;
  clientId: string;
  sessionsTruncated?: boolean;
  sessions: ManagedAgentSessionSummary[];
  overviewSessions?: ManagedAgentSessionSummary[];
  sessionId?: string;
  workspaceId?: string;
  /** Optional filter: `'__none__'` hides all managed groups; a workspace id shows only that group. */
  workspaceFilterId?: string;
  mixed?: boolean;
  workspaceTargets?: ReadonlyMap<string, HTMLElement>;
  hostReorder?: ManagedSidebarHostReorder;
  /** Scrolls the list back to where the drag started once bodies re-expand. */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  onWorkspaceOrderChange?: (order: ManagedSidebarWorkspaceOrder) => void;
  active: boolean;
  search: string;
  revision: number;
  onSelectWorkspace?: (workspaceId: string) => void;
  onClearWorkspace?: () => void;
  onSelectSession: (sessionId: string, workspaceId?: string) => void;
  onWorkspacesChange?: (
    workspaces: ManagedAgentWorkspace[],
    canCreateWorkspace: boolean,
  ) => void;
  onWorkspaceRemoved?: (workspaceId: string) => void;
  onWorkspaceRestored?: (workspaceId: string) => void;
  onWorkspaceRenamed?: (workspaceId: string, displayName: string) => void;
  onArtifactLibraryChange?: (available: boolean | undefined) => void;
  onOpenArtifactLibrary?: (workspaceId: string, workspaceLabel: string) => void;
  onOpenExtensions?: () => void;
  onOpenGit?: (
    target: ManagedGitTarget,
    trigger: HTMLButtonElement | null,
  ) => void;
  onOpenGitHubPrs?: (
    workspaceId: string,
    workspaceLabel: string,
    cwdRelative?: string,
    previewTrigger?: HTMLButtonElement,
    githubPrListCache?: boolean,
    githubPrPreviewCache?: boolean,
  ) => void;
  completedUnreadIds?: ReadonlySet<string>;
  getRefreshPrsAction?: (
    session: ManagedAgentSessionSummary,
  ) => (() => Promise<void> | void) | undefined;
  renderSessionActions?: (session: ManagedAgentSessionSummary) => ReactNode;
}) {
  const { t } = useI18n();
  const personalWorkerCatalog = usePersonalWorkerCatalog();
  const binding = provider.workspaceBinding!;
  const [workspaces, setWorkspaces] = useState<ManagedAgentWorkspace[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const [showRemoved, setShowRemoved] = useState(false);
  const callbacks = useRef({
    onWorkspaceRemoved,
    onWorkspaceRenamed,
    onWorkspaceRestored,
  });
  useLayoutEffect(() => {
    callbacks.current = {
      onWorkspaceRemoved,
      onWorkspaceRenamed,
      onWorkspaceRestored,
    };
  }, [onWorkspaceRemoved, onWorkspaceRenamed, onWorkspaceRestored]);
  const mutationRevision = useRef(0);
  const scope = useRef<{
    provider: ManagedAgentProvider;
    clientId: string;
  } | null>(null);
  useLayoutEffect(() => {
    scope.current = { provider, clientId };
    setDataScope(undefined);
    setRemoved([]);
    setShowRemoved(false);
    return () => {
      scope.current = null;
    };
  }, [provider, clientId]);
  const removedButtonRef = useRef<HTMLButtonElement>(null);
  const fallbackFocusRef = useRef<HTMLSpanElement>(null);
  const restoreFocusAfterMutation = useCallback(() => {
    // Radix restores focus from a timeout scheduled during unmount, so a
    // single 0ms timeout would be overridden and leave focus on the body.
    setTimeout(() => {
      setTimeout(() => {
        const focusApplied = (el: HTMLElement | null | undefined) => {
          if (!el || !el.isConnected) return false;
          el.focus();
          return document.activeElement === el;
        };
        if (focusApplied(removedButtonRef.current)) return;
        for (const el of Array.from(
          document.querySelectorAll<HTMLElement>(
            '[data-managed-workspace-menu]',
          ),
        )) {
          if (!el.closest('[hidden]') && focusApplied(el)) return;
        }
        focusApplied(fallbackFocusRef.current);
      }, 0);
    }, 0);
  }, []);
  const [dataScope, setDataScope] = useState<{
    provider: ManagedAgentProvider;
    clientId: string;
  }>();
  const currentDataScope =
    dataScope?.provider === provider && dataScope.clientId === clientId;
  const [nextCursor, setNextCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [workspacePage, setWorkspacePage] =
    useState<Awaited<ReturnType<typeof binding.list>>>();
  const supported = workspacePage?.supported === true;
  const [orderError, setOrderError] = useState(false);
  const [restoreRevision, setRestoreRevision] = useState(0);
  const standaloneSaveSeqRef = useRef(0);
  // The discovery page survives a provider switch until the next list resolves,
  // so gate order reads on the page belonging to the current data scope.
  const discoveryCurrent = workspacePage !== undefined && currentDataScope;
  const managedOrder = useManagedWorkspaceOrder({
    workspaceBinding: binding,
    clientId,
    scope: provider.storageKey,
    serverSupported: discoveryCurrent
      ? supported && workspacePage.workspaceOrder === true
      : undefined,
    revision: revision + restoreRevision,
    onError: hostReorder ? undefined : () => setOrderError(true),
  });
  const orderReadFailed = managedOrder.ready && !managedOrder.canReorder;
  useEffect(() => {
    setOrderError(false);
  }, [provider, clientId, revision]);
  useEffect(() => {
    onWorkspaceOrderChange?.(managedOrder);
  }, [managedOrder, onWorkspaceOrderChange]);
  const artifactLibrarySupported = currentDataScope
    ? Boolean(
        workspacePage?.artifactLibrary === true &&
          provider.workspaceArtifacts &&
          provider.toolResults,
      )
    : undefined;
  const canOpenLibrary = Boolean(
    artifactLibrarySupported && onOpenArtifactLibrary,
  );
  useEffect(() => {
    onArtifactLibraryChange?.(artifactLibrarySupported);
  }, [artifactLibrarySupported, onArtifactLibraryChange]);
  const [prScope, setPrScope] = useState<{
    provider: ManagedAgentProvider;
    clientId: string;
    preview: boolean;
    previewCache: boolean;
    cache: boolean;
  }>();
  const currentScope =
    prScope?.provider === provider && prScope.clientId === clientId
      ? prScope
      : undefined;
  const canPreview =
    currentScope?.preview === true && Boolean(provider.githubPrs?.preview);
  const canPreviewCache = canPreview && currentScope?.previewCache === true;
  const canCache = currentScope?.cache === true;
  useLayoutEffect(
    () =>
      canPreview || canPreviewCache || canCache
        ? onInvalidatePrPreview
        : undefined,
    [
      canPreview,
      canPreviewCache,
      canCache,
      onInvalidatePrPreview,
      workspaceFilterId,
      workspaces,
    ],
  );
  const [error, setError] = useState<string>();
  const [externalRevision, setExternalRevision] = useState(0);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const busy = useRef(false);

  useEffect(
    () =>
      subscribeManagedWorkspaceRefresh(provider.storageKey, (restoredId) => {
        setExternalRevision((current) => current + 1);
        if (restoredId) {
          setRestoreRevision((current) => current + 1);
          callbacks.current.onWorkspaceRestored?.(restoredId);
        }
      }),
    [provider.storageKey],
  );

  useEffect(
    () =>
      subscribeManagedWorkspaceRemoval(provider.storageKey, (removedId) => {
        if (removedId) {
          setWorkspaces((current) =>
            current.filter((item) => item.workspaceId !== removedId),
          );
          mutationRevision.current++;
          callbacks.current.onWorkspaceRemoved?.(removedId);
          if (removedId === workspaceId && !sessionId) onClearWorkspace?.();
          restoreFocusAfterMutation();
        }
        setExternalRevision((current) => current + 1);
      }),
    [
      provider.storageKey,
      workspaceId,
      sessionId,
      onClearWorkspace,
      restoreFocusAfterMutation,
    ],
  );

  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    busy.current = false;
    setLoading(true);
    setError(undefined);
    setNextCursor(undefined);
    setPrScope(undefined);
    const startedAt = mutationRevision.current;
    void binding.list({ clientId, limit: 50, signal: abort.signal }).then(
      (page) => {
        if (abort.signal.aborted) return;
        if (startedAt !== mutationRevision.current) {
          setExternalRevision((current) => current + 1);
          return;
        }
        setWorkspaces([
          ...new Map(
            [
              ...page.data,
              ...(page.defaultWorkspace ? [page.defaultWorkspace] : []),
            ].map((item) => [item.workspaceId, item]),
          ).values(),
        ]);
        setNextCursor(page.nextCursor);
        setWorkspacePage(page);
        setDataScope({ provider, clientId });
        setPrScope({
          provider,
          clientId,
          preview: page.supported && page.githubPrCiPreview === true,
          previewCache:
            page.supported &&
            page.githubPrCiPreview === true &&
            page.githubPrPreviewCache === true,
          cache: page.supported && page.githubPrListCache === true,
        });
        setLoading(false);
      },
      (failure: unknown) => {
        if (abort.signal.aborted) return;
        setWorkspacePage(undefined);
        setDataScope({ provider, clientId });
        setError(failure instanceof Error ? failure.message : String(failure));
        setLoading(false);
      },
    );
    return () => abort.abort();
  }, [binding, provider, clientId, revision, externalRevision]);

  const canChooseDirectory =
    binding.directories &&
    (workspacePage?.canImportLocalDirectory ||
      (workspacePage?.canSelectDirectory &&
        workspaces.some((workspace) => workspace.canSelectDirectory)));
  const canUseWorker =
    binding.personalWorker &&
    personalWorkerCatalog.nodes.some(
      (node) => node.online && !node.draining && node.status === 'ACTIVE',
    );
  const canCreateWorkspace =
    supported &&
    Boolean(
      workspacePage.canCreateWorkspace || canChooseDirectory || canUseWorker,
    );
  const restoreListAvailable = Boolean(
    currentDataScope &&
      supported &&
      workspacePage?.canRestoreWorkspace === true &&
      binding.listRemovedWorkspaces &&
      binding.restoreWorkspace,
  );
  useEffect(() => {
    if (!restoreListAvailable) setShowRemoved(false);
  }, [restoreListAvailable]);
  useEffect(() => {
    const remaining = removed.filter(
      (id) => !workspaces.some((w) => w.workspaceId === id),
    );
    if (remaining.length !== removed.length) setRemoved(remaining);
  }, [removed, workspaces]);
  useEffect(() => {
    onWorkspacesChange?.(supported ? workspaces : [], canCreateWorkspace);
  }, [onWorkspacesChange, supported, workspaces, canCreateWorkspace]);

  async function loadMore() {
    const abort = lifetime.current;
    if (!abort || abort.signal.aborted || busy.current || !nextCursor) return;
    busy.current = true;
    const startedAt = mutationRevision.current;
    setLoading(true);
    setError(undefined);
    try {
      const page = await binding.list({
        clientId,
        cursor: nextCursor,
        limit: 50,
        signal: abort.signal,
      });
      if (abort.signal.aborted || startedAt !== mutationRevision.current)
        return;
      setWorkspaces((current) => [
        ...new Map(
          [...current, ...page.data].map((item) => [item.workspaceId, item]),
        ).values(),
      ]);
      setNextCursor(page.nextCursor);
      setWorkspacePage(page);
      setDataScope({ provider, clientId });
      setPrScope({
        provider,
        clientId,
        preview: page.supported && page.githubPrCiPreview === true,
        previewCache:
          page.supported &&
          page.githubPrCiPreview === true &&
          page.githubPrPreviewCache === true,
        cache: page.supported && page.githubPrListCache === true,
      });
    } catch (failure) {
      if (!abort.signal.aborted) {
        setPrScope(undefined);
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (!abort.signal.aborted) {
        busy.current = false;
        setLoading(false);
      }
    }
  }

  const [knownNames, setKnownNames] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  useEffect(() => {
    setKnownNames((prev) => {
      const next = new Map(prev);
      let changed = false;
      for (const workspace of [
        ...workspaces,
        ...personalWorkerCatalog.workspaces,
      ]) {
        if (
          workspace.displayName &&
          next.get(workspace.workspaceId) !== workspace.displayName
        ) {
          next.set(workspace.workspaceId, workspace.displayName);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [workspaces, personalWorkerCatalog.workspaces]);
  const query = search.trim().toLocaleLowerCase();
  const visibleGroups = useMemo(() => {
    const groups = new Map<string | undefined, WorkspaceNavigationGroup>(
      workspaces.map((workspace) => [
        workspace.workspaceId,
        { workspace, sessions: [] },
      ]),
    );
    for (const session of sessions) {
      const id = session.workspace?.workspaceId;
      const group: WorkspaceNavigationGroup = groups.get(id) ?? {
        sessions: [],
      };
      group.sessions.push(session);
      groups.set(id, group);
    }
    if (workspaceId && !groups.has(workspaceId)) {
      groups.set(workspaceId, { sessions: [] });
    }
    const entries = [...groups].filter(
      ([id]) =>
        (!id || !removed.includes(id)) &&
        (!workspaceFilterId || id === workspaceFilterId),
    );
    if (managedOrder.order.length === 0) return entries;
    const rank = new Map<string, number>();
    managedOrder.order.forEach((id, index) => {
      if (!rank.has(id)) rank.set(id, index);
    });
    const named: Array<[string, WorkspaceNavigationGroup]> = [];
    const unnamed: Array<[undefined, WorkspaceNavigationGroup]> = [];
    for (const entry of entries) {
      if (entry[0] === undefined) {
        unnamed.push([undefined, entry[1]]);
      } else {
        named.push([entry[0], entry[1]]);
      }
    }
    named.sort((a, b) => {
      const aRank = rank.get(a[0]);
      const bRank = rank.get(b[0]);
      if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
      if (aRank !== undefined) return -1;
      if (bRank !== undefined) return 1;
      return 0;
    });
    return [...named, ...unnamed];
  }, [
    managedOrder.order,
    removed,
    sessions,
    workspaceFilterId,
    workspaceId,
    workspaces,
  ]);

  const standaloneOrderedIds = useMemo(
    () =>
      visibleGroups
        .map(([id]) => id)
        .filter((id): id is string => typeof id === 'string'),
    [visibleGroups],
  );
  const standaloneReorderEnabled =
    workspaceFilterId !== '__none__' &&
    !workspaceTargets &&
    !hostReorder &&
    managedOrder.canReorder &&
    !query &&
    !workspaceFilterId &&
    standaloneOrderedIds.length > 1;
  const saveStandaloneOrder = useCallback(
    (next: string[] | null) => {
      if (!next) return;
      const saveSeq = ++standaloneSaveSeqRef.current;
      setOrderError(false);
      void managedOrder.saveOrder(next).then(
        (saved) => {
          if (saved && standaloneSaveSeqRef.current === saveSeq) {
            setOrderError(false);
          }
        },
        () => {},
      );
    },
    [managedOrder],
  );
  const standaloneDrag = useWorkspaceDragReorder({
    enabled: standaloneReorderEnabled,
    visibleKeys: standaloneOrderedIds,
    resetKey: provider.storageKey,
    scrollContainerRef,
    onReorder: (movedId, targetId, after) => {
      saveStandaloneOrder(
        reorderOrderKeys(
          standaloneOrderedIds,
          managedOrder.order,
          movedId,
          targetId,
          after,
        ),
      );
    },
  });
  const moveStandaloneWorkspace = useCallback(
    (id: string, delta: -1 | 1) => {
      saveStandaloneOrder(
        moveOrderKey(standaloneOrderedIds, managedOrder.order, id, delta),
      );
    },
    [managedOrder.order, saveStandaloneOrder, standaloneOrderedIds],
  );
  const hasWorkerContext =
    hasWorkerWorkspaceContext(personalWorkerCatalog, workspaces) ||
    sessions.some((s) => isPersonalWorkerWorkspaceId(s.workspace?.workspaceId));
  if (workspaceFilterId === '__none__') {
    return null;
  }

  return (
    <>
      {error && (
        <p role="alert" className={sectionStyles.error}>
          {t('managed.workspaceLoadFailed')} {error}
        </p>
      )}
      {(orderReadFailed || (orderError && !hostReorder)) && (
        <p role="alert" className={sectionStyles.error}>
          {t('sidebar.workspaceOrderError')}
        </p>
      )}
      {loading && (
        <p role="status" className={sectionStyles.empty}>
          {t('managed.loading')}
        </p>
      )}
      {visibleGroups.map(([id, group]) => {
        const label =
          group.workspace?.displayName ||
          (id && knownNames.get(id)) ||
          id ||
          t('managed.sessions');
        const workerMeta = personalWorkerCatalog.getWorkspaceMeta(id);
        const searchHaystack = `${label} ${id ?? ''} ${workerMeta?.nodeDisplayName ?? ''} ${workerMeta?.canonicalRoot ?? ''}`;
        const matchesWorkspace =
          !query || searchHaystack.toLocaleLowerCase().includes(query);
        const visible = matchesWorkspace
          ? group.sessions
          : group.sessions.filter((session) =>
              `${session.title} ${session.sessionId}`
                .toLocaleLowerCase()
                .includes(query),
            );
        if (!matchesWorkspace && !visible.length) return null;
        // The host can still hold a slot node the sidebar already unmounted, and
        // a portal into a detached node renders the group nowhere.
        const mounted = id ? workspaceTargets?.get(id) : undefined;
        const target = mounted?.isConnected ? mounted : undefined;
        const key = JSON.stringify([provider.storageKey, clientId, id]);
        const bindingRecord =
          workerMeta &&
          personalWorkerCatalog.workspaces.find(
            (item) => item.workspaceId === id,
          );
        const cwdRelative = group.workspace?.defaultCwdRelative ?? '.';
        const remote = workerMeta || isPersonalWorkerWorkspaceId(id);
        const detailsProvider =
          currentDataScope &&
          supported &&
          group.workspace?.state === 'active' &&
          !group.workspace.capabilities?.blocked &&
          (!remote || workerMeta)
            ? provider
            : undefined;
        // Extension reads depend on the data source and an active workspace,
        // not on whether the workspace can be removed right now.
        const extensionProvider =
          currentDataScope &&
          supported &&
          group.workspace?.state === 'active' &&
          (!remote || workerMeta)
            ? provider
            : undefined;
        const openExtensions =
          extensionProvider?.extensions &&
          !remote &&
          active &&
          id &&
          id === workspaceId &&
          sessionId &&
          group.sessions.some((s) => s.sessionId === sessionId)
            ? onOpenExtensions
            : undefined;
        const standaloneIndex = id ? standaloneOrderedIds.indexOf(id) : -1;
        const hostMoveActions =
          id && target && hostReorder?.canReorder
            ? hostReorder.getMoveActions(id)
            : undefined;
        const moveUp = hostMoveActions
          ? hostMoveActions.moveUp
          : id && standaloneReorderEnabled && standaloneIndex > 0
            ? () => moveStandaloneWorkspace(id, -1)
            : undefined;
        const moveDown = hostMoveActions
          ? hostMoveActions.moveDown
          : id &&
              standaloneReorderEnabled &&
              standaloneIndex >= 0 &&
              standaloneIndex < standaloneOrderedIds.length - 1
            ? () => moveStandaloneWorkspace(id, 1)
            : undefined;
        const hostCanReorderRow = Boolean(
          hostMoveActions?.moveUp || hostMoveActions?.moveDown,
        );
        const dragHandleProps =
          id && hostReorder
            ? hostCanReorderRow
              ? {
                  draggable: true as const,
                  onDragStart: (event: DragEvent<HTMLElement>) =>
                    hostReorder.onDragStart(id, event),
                  onDragEnd: () => hostReorder.onDragEnd(),
                }
              : undefined
            : id
              ? standaloneDrag.getDragHandleProps(id)
              : undefined;
        const bodyHidden = hostReorder
          ? hostReorder.dragging
          : standaloneDrag.isDragging;
        const row = (
          <ManagedWorkspaceGroup
            key={key}
            wrapHeader={
              id
                ? (row) => (
                    <ManagedWorkspaceDetails
                      bindingKey={JSON.stringify([
                        workerMeta?.nodeId,
                        workerMeta?.canonicalRoot,
                        bindingRecord?.markerId,
                        bindingRecord?.registrationRevision,
                      ])}
                      provider={detailsProvider}
                      clientId={clientId}
                      workspaceId={id}
                      label={label}
                      cwdRelative={cwdRelative}
                      onOpenExtensions={openExtensions}
                      sessionId={openExtensions ? sessionId : undefined}
                      extensionProvider={extensionProvider}
                      onOpenGit={
                        detailsProvider &&
                        !remote &&
                        onOpenGit &&
                        (!provider.gitDiscovery ||
                          (gitWorkspace?.workspaceId === id &&
                            sameRelativeCwd(
                              gitWorkspace.cwdRelative,
                              cwdRelative,
                            )))
                          ? (trigger) =>
                              onOpenGit(
                                { workspaceId: id, cwdRelative },
                                trigger,
                              )
                          : undefined
                      }
                      worker={workerMeta}
                      readWorkerGit={
                        personalWorkerCatalog.active &&
                        personalWorkerCatalog.supported &&
                        bindingRecord?.markerId &&
                        workerMeta?.nodeState === 'ONLINE' &&
                        workerMeta.canonicalRoot
                          ? personalWorkerCatalog.readWorkspaceGit
                          : undefined
                      }
                      sessions={overviewSessions}
                      truncated={sessionsTruncated}
                    >
                      {row}
                    </ManagedWorkspaceDetails>
                  )
                : undefined
            }
            mixed={mixed}
            state={group.workspace?.state}
            sharedStorage={
              group.workspace?.capabilities?.sharedStorage === true
            }
            blocked={group.workspace?.capabilities?.blocked === true}
            rename={
              id &&
              currentDataScope &&
              supported &&
              group.workspace?.capabilities?.rename === true &&
              binding.renameWorkspace
                ? async (displayName) => {
                    await binding.renameWorkspace!(id, displayName);
                    if (
                      scope.current?.provider !== provider ||
                      scope.current.clientId !== clientId
                    )
                      return;
                    setWorkspaces((items) =>
                      items.map((w) =>
                        w.workspaceId === id ? { ...w, displayName } : w,
                      ),
                    );
                    mutationRevision.current++;
                    callbacks.current.onWorkspaceRenamed?.(id, displayName);
                  }
                : undefined
            }
            remove={
              id &&
              currentDataScope &&
              supported &&
              group.workspace?.capabilities?.sharedStorage !== true &&
              group.workspace?.capabilities?.remove === true &&
              binding.removeWorkspace
                ? async () => {
                    await binding.removeWorkspace!(id);
                    if (
                      scope.current?.provider !== provider ||
                      scope.current.clientId !== clientId
                    )
                      return;
                    setRemoved((ids) => [...ids, id]);
                    setWorkspaces((items) =>
                      items.filter((w) => w.workspaceId !== id),
                    );
                    mutationRevision.current++;
                    callbacks.current.onWorkspaceRemoved?.(id);
                    restoreFocusAfterMutation();
                  }
                : undefined
            }
            storageKey={JSON.stringify(['managed', provider.storageKey, id])}
            workspaceId={id}
            label={label}
            workerMeta={workerMeta}
            workerActions={
              workerMeta && group.workspace?.state === 'active' ? (
                <PersonalWorkerWorkspaceMenu
                  key={JSON.stringify([
                    personalWorkerCatalog.scopeKey,
                    clientId,
                    workerMeta.nodeId,
                    workerMeta.canonicalRoot,
                    bindingRecord?.markerId,
                    bindingRecord?.registrationRevision,
                  ])}
                  legacyBinding={Boolean(
                    bindingRecord && !bindingRecord.markerId,
                  )}
                  meta={workerMeta}
                  label={label}
                  onSelectWorkspace={onSelectWorkspace}
                />
              ) : undefined
            }
            showExecutionBadge={Boolean(id && (workerMeta || hasWorkerContext))}
            sessions={visible}
            sessionId={sessionId}
            active={active}
            searchActive={Boolean(query)}
            canPreview={canPreview && Boolean(group.workspace) && !workerMeta}
            canCreate={supported && group.workspace?.canCreateSession === true}
            cwdRelative={group.workspace?.defaultCwdRelative}
            dragHandleProps={dragHandleProps}
            bodyHidden={bodyHidden}
            moveUp={moveUp}
            moveDown={moveDown}
            onSelectWorkspace={onSelectWorkspace}
            onSelectSession={onSelectSession}
            onOpenArtifactLibrary={
              canOpenLibrary ? onOpenArtifactLibrary : undefined
            }
            gitScope={
              provider.gitDiscovery && group.workspace?.state === 'active'
                ? gitWorkspace
                : undefined
            }
            gitDiscoveryEnabled={Boolean(provider.gitDiscovery)}
            extensionProvider={openExtensions ? extensionProvider : undefined}
            clientId={clientId}
            onOpenExtensions={openExtensions}
            onOpenGit={group.workspace && !remote ? onOpenGit : undefined}
            onOpenGitHubPrs={
              !provider.githubPrs
                ? undefined
                : (canCache || (canPreviewCache && !workerMeta)) &&
                    group.workspace &&
                    onOpenGitHubPrs
                  ? (id, name, cwd, trigger) => {
                      if (trigger && canPreviewCache && !workerMeta) {
                        onOpenGitHubPrs(
                          id,
                          name,
                          cwd,
                          trigger,
                          canCache ? true : undefined,
                          true,
                        );
                      } else if (canCache) {
                        onOpenGitHubPrs(id, name, cwd, trigger, true);
                      } else {
                        onOpenGitHubPrs(id, name, cwd);
                      }
                    }
                  : onOpenGitHubPrs
            }
            completedUnreadIds={completedUnreadIds}
            getRefreshPrsAction={getRefreshPrsAction}
            renderSessionActions={renderSessionActions}
            loadSessionTitleHistory={
              provider.getSessionTitleHistory
                ? (targetSessionId) => (signal) =>
                    provider.getSessionTitleHistory!(targetSessionId, {
                      signal,
                    })
                : undefined
            }
          />
        );
        if (target && id) {
          return createPortal(
            <div {...hostReorder?.getDropTargetProps(id)}>{row}</div>,
            target,
            key,
          );
        }
        if (id && !hostReorder && !workspaceTargets) {
          const dropPosition = standaloneDrag.getDropPosition(id);
          return (
            <div
              key={key}
              data-sidebar-managed-workspace={id}
              className={cn(
                dropPosition === 'after' && sidebarStyles.workspaceDropAfter,
                dropPosition === 'before' && sidebarStyles.workspaceDropBefore,
              )}
              {...standaloneDrag.getDropTargetProps(id)}
            >
              {row}
            </div>
          );
        }
        return row;
      })}
      {!visibleGroups.length && !loading && !error && (
        <p className={sectionStyles.empty}>{t('managed.workspaceEmpty')}</p>
      )}
      {nextCursor && (
        <ShowMoreButton
          disabled={loading}
          onClick={() => void loadMore()}
          ariaLabel={`${t('managed.more')} ${t('managed.workspaceLabel')}`}
          label={`${t('managed.more')} · ${t('managed.workspaceLabel')}`}
        />
      )}
      {restoreListAvailable && (
        <>
          <Button
            ref={removedButtonRef}
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            onClick={() => setShowRemoved(true)}
          >
            {t('managed.workspaceRemovedList')}
          </Button>
          {showRemoved && (
            <ManagedWorkspaceRestore
              binding={binding}
              clientId={clientId}
              onClose={() => {
                setShowRemoved(false);
                setTimeout(() => removedButtonRef.current?.focus(), 0);
              }}
              onRestored={(item) => {
                mutationRevision.current++;
                setWorkspaces((items) => [
                  ...items.filter((w) => w.workspaceId !== item.workspaceId),
                  item,
                ]);
                setShowRemoved(false);
                setRestoreRevision((current) => current + 1);
                setTimeout(() => removedButtonRef.current?.focus(), 0);
                callbacks.current.onWorkspaceRestored?.(item.workspaceId);
              }}
            />
          )}
        </>
      )}
      <span ref={fallbackFocusRef} tabIndex={-1} className="sr-only" />
    </>
  );
}

function ManagedWorkspaceGroup({
  wrapHeader,
  mixed,
  sharedStorage,
  blocked,
  state,
  rename,
  remove,
  storageKey,
  workspaceId,
  label,
  workerMeta,
  workerActions,
  showExecutionBadge,
  gitScope,
  gitDiscoveryEnabled,
  extensionProvider,
  clientId,
  cwdRelative,
  sessions,
  sessionId,
  active,
  searchActive,
  canCreate,
  canPreview,
  dragHandleProps,
  bodyHidden,
  moveUp,
  moveDown,
  onSelectWorkspace,
  onSelectSession,
  onOpenArtifactLibrary,
  onOpenExtensions,
  onOpenGitHubPrs,
  onOpenGit,
  completedUnreadIds,
  getRefreshPrsAction,
  renderSessionActions,
  loadSessionTitleHistory,
}: {
  wrapHeader?: (row: ReactElement) => ReactNode;
  mixed: boolean;
  sharedStorage: boolean;
  blocked?: boolean;
  state?: string;
  rename?: (name: string) => Promise<void>;
  remove?: () => Promise<void>;
  storageKey: string;
  workspaceId?: string;
  label: string;
  workerMeta?: PersonalWorkerWorkspaceMeta;
  workerActions?: ReactNode;
  showExecutionBadge: boolean;
  gitScope?: { workspaceId: string; cwdRelative: string };
  gitDiscoveryEnabled: boolean;
  extensionProvider?: ManagedAgentProvider;
  clientId: string;
  cwdRelative?: string;
  sessions: ManagedAgentSessionSummary[];
  sessionId?: string;
  active: boolean;
  searchActive: boolean;
  canCreate: boolean;
  canPreview: boolean;
  dragHandleProps?: ComponentProps<typeof WorkspaceGroup>['dragHandleProps'];
  bodyHidden?: boolean;
  moveUp?: () => void;
  moveDown?: () => void;
  onSelectWorkspace?: (workspaceId: string) => void;
  onSelectSession: (sessionId: string, workspaceId?: string) => void;
  onOpenArtifactLibrary?: (workspaceId: string, workspaceLabel: string) => void;
  onOpenExtensions?: () => void;
  onOpenGit?: (
    target: ManagedGitTarget,
    trigger: HTMLButtonElement | null,
  ) => void;
  onOpenGitHubPrs?: (
    workspaceId: string,
    workspaceLabel: string,
    cwdRelative?: string,
    previewTrigger?: HTMLButtonElement,
  ) => void;
  completedUnreadIds?: ReadonlySet<string>;
  getRefreshPrsAction?: (
    session: ManagedAgentSessionSummary,
  ) => (() => Promise<void> | void) | undefined;
  renderSessionActions?: (session: ManagedAgentSessionSummary) => ReactNode;
  loadSessionTitleHistory?: (
    sessionId: string,
  ) => SessionTitleHistoryLoader | undefined;
}) {
  const { t } = useI18n();
  const gitTrigger = useRef<HTMLButtonElement>(null);
  const gitMenu = useManagedGitMenu();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useManagedGitMenu();
  const [openMenu, setOpenMenu] = useState(false);
  const extensions = useManagedExtensionCount(
    openMenu ? extensionProvider : undefined,
    clientId,
    workspaceId ?? '',
    sessionId,
  );
  const [action, setAction] = useState<WorkspaceAction>();
  const [copyStatus, setCopyStatus] = useState<string>();
  useEffect(() => {
    if (!openMenu) setCopyStatus(undefined);
  }, [openMenu, copyStatus]);
  function showDialog(next: WorkspaceAction) {
    menu.beginHandoff();
    setAction(next);
  }
  const groupGit =
    gitDiscoveryEnabled && gitScope?.workspaceId === workspaceId
      ? gitScope
      : undefined;
  const showGitMenu = Boolean(onOpenGit && (!gitDiscoveryEnabled || groupGit));
  function gitItems(handoff: typeof menu, button: typeof trigger) {
    if (!showGitMenu || !onOpenGit || !workspaceId) return null;
    function open(target: ManagedGitTarget) {
      handoff.beginHandoff();
      onOpenGit!(target, button.current);
    }
    return (
      <>
        <DropdownMenuItem
          onSelect={() =>
            open({
              workspaceId,
              cwdRelative: groupGit?.cwdRelative ?? cwdRelative ?? '.',
            })
          }
        >
          <GitBranchIcon />
          {t('branchPicker.label')}
        </DropdownMenuItem>
        {!gitDiscoveryEnabled && (
          <DropdownMenuItem
            onSelect={() => open({ credentialsFor: workspaceId })}
          >
            <GitBranchIcon />
            {t('managed.githubPrs.credential.title')}
          </DropdownMenuItem>
        )}
      </>
    );
  }
  const workerCopy = useWorkerWorkspaceMessages();
  const containsSelection = sessions.some(
    (item) => item.sessionId === sessionId,
  );
  const labelTitle = workerMeta
    ? formatPersonalWorkerTooltip(label, workerMeta, workerCopy, cwdRelative)
    : showExecutionBadge
      ? workerCopy.tooltipLocal(label)
      : workspaceId;

  const sectionProps: Record<string, string | undefined> = {
    'data-managed-workspace': workspaceId ?? '',
    ...(showExecutionBadge
      ? {
          'data-workspace-execution': workerMeta ? 'remote-worker' : 'local',
        }
      : {}),
    ...(workerMeta?.nodeId ? { 'data-worker-node-id': workerMeta.nodeId } : {}),
  };

  return (
    <WorkspaceGroup
      storageKey={storageKey}
      revealWhen={active && containsSelection}
      revealKey={sessionId}
      searchActive={searchActive}
      headerOpen={bodyHidden ? false : undefined}
      bodyHidden={bodyHidden}
      dragHandleProps={dragHandleProps}
      label={label}
      labelTitle={labelTitle}
      wrapHeader={wrapHeader}
      renderHeader={
        showExecutionBadge || mixed
          ? (open) => {
              const FolderIcon = open ? FolderOpenIcon : FolderClosedIcon;
              return (
                <>
                  <span
                    className={`${sectionStyles.chevron}${open ? ` ${sectionStyles.chevronOpen}` : ''}`}
                    aria-hidden="true"
                  >
                    {workerMeta ? (
                      <RemoteWorkerFolderIcon open={open} />
                    ) : (
                      <FolderIcon size={14} strokeWidth={1.4} />
                    )}
                  </span>
                  <span
                    className={cn(
                      sectionStyles.headerContent,
                      mixed && 'flex-wrap',
                    )}
                  >
                    <span className={sectionStyles.name} title={labelTitle}>
                      {label}
                    </span>
                    {mixed && (
                      <span
                        className={`${sectionStyles.badge} max-w-full truncate`}
                      >
                        {t('managed.managedMode')}
                      </span>
                    )}
                    {showExecutionBadge && (
                      <PersonalWorkerWorkspaceBadge
                        className={mixed ? 'max-w-full' : undefined}
                        workspaceLabel={label}
                        meta={workerMeta}
                        cwdRelative={cwdRelative}
                        data-testid="managed-workspace-execution-badge"
                      />
                    )}
                  </span>
                </>
              );
            }
          : undefined
      }
      sectionProps={sectionProps}
      headerRowProps={{
        className: workerActions
          ? 'group/managed-workspace flex-wrap [&>button]:basis-0!'
          : 'group/managed-workspace',
        onContextMenu(event) {
          if (
            !workspaceId ||
            !event.currentTarget.contains(event.target as Node)
          )
            return;
          event.preventDefault();
          setOpenMenu(true);
        },
        onKeyDown(event) {
          if (
            workspaceId &&
            (event.key === 'ContextMenu' ||
              (event.shiftKey && event.key === 'F10')) &&
            event.currentTarget.contains(event.target as Node)
          ) {
            event.preventDefault();
            setOpenMenu(true);
          }
        },
      }}
      headerActions={
        workspaceId &&
        (onSelectWorkspace ||
          workerActions ||
          moveUp ||
          moveDown ||
          showGitMenu ||
          onOpenExtensions ||
          onOpenGitHubPrs ||
          onOpenArtifactLibrary) ? (
          <div
            className={cn(
              sidebarStyles.workspaceHeaderActions,
              mixed && sidebarStyles.inlineWorkspaceActions,
              workerActions
                ? 'contents! [@media(hover:hover)_and_(pointer:fine)]:[&>button]:opacity-0 group-hover/managed-workspace:[&>button]:opacity-100 group-focus-within/managed-workspace:[&>button]:opacity-100 [[data-action-sheet]_&]:[&>button]:opacity-100'
                : 'pointer-events-none opacity-0 group-hover/managed-workspace:pointer-events-auto group-hover/managed-workspace:opacity-100 group-focus-within/managed-workspace:pointer-events-auto group-focus-within/managed-workspace:opacity-100 [@media(pointer:coarse)]:pointer-events-auto [@media(pointer:coarse)]:opacity-100 [[data-action-sheet]_&]:pointer-events-auto [[data-action-sheet]_&]:opacity-100',
            )}
            data-workspace-actions=""
          >
            {showGitMenu && onOpenGit && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild ref={gitTrigger}>
                  <button
                    type="button"
                    className={sidebarStyles.workspaceHeaderAction}
                    aria-label={`${t('branchPicker.label')}: ${label}`}
                    title={t('branchPicker.label')}
                  >
                    <GitBranchIcon
                      size={16}
                      strokeWidth={1.2}
                      aria-hidden="true"
                    />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-max max-w-[calc(100vw-1rem)]"
                  {...gitMenu.menuProps}
                >
                  {gitItems(gitMenu, gitTrigger)}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {onOpenArtifactLibrary && (
              <button
                type="button"
                className={sidebarStyles.workspaceHeaderAction}
                aria-label={`${t('managed.artifactLibrary.title')}: ${label}`}
                title={t('managed.artifactLibrary.title')}
                onClick={() => onOpenArtifactLibrary(workspaceId, label)}
              >
                <LibraryBigIcon
                  size={16}
                  strokeWidth={1.2}
                  aria-hidden="true"
                />
              </button>
            )}
            <DropdownMenu open={openMenu} onOpenChange={setOpenMenu}>
              <DropdownMenuTrigger
                ref={trigger}
                className={sidebarStyles.workspaceHeaderAction}
                aria-label={`${t('sidebar.workspaceActions')}: ${label}`}
                title={t('sidebar.workspaceActions')}
                data-managed-workspace-menu=""
              >
                <EllipsisIcon size={16} aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-max max-w-[calc(100vw-1rem)] [@media(pointer:coarse)]:[&_[role=menuitem]]:min-h-10"
                {...menu.menuProps}
              >
                {moveUp && (
                  <DropdownMenuItem onSelect={moveUp}>
                    <ArrowUpIcon />
                    {t('sidebar.moveWorkspaceUp')}
                  </DropdownMenuItem>
                )}
                {moveDown && (
                  <DropdownMenuItem onSelect={moveDown}>
                    <ArrowDownIcon />
                    {t('sidebar.moveWorkspaceDown')}
                  </DropdownMenuItem>
                )}
                {gitItems(menu, trigger)}
                {extensions && onOpenExtensions && (
                  <DropdownMenuItem
                    onSelect={() => {
                      menu.beginHandoff();
                      onOpenExtensions();
                    }}
                  >
                    <BlocksIcon />
                    {t('sidebar.overview.extensions')}
                  </DropdownMenuItem>
                )}
                {onOpenGitHubPrs && (
                  <DropdownMenuItem
                    onSelect={() => {
                      menu.beginHandoff();
                      onOpenGitHubPrs(workspaceId, label, cwdRelative);
                    }}
                  >
                    <GitPullRequestIcon />
                    {t('githubPrs.title')}
                  </DropdownMenuItem>
                )}
                {onOpenGitHubPrs && canPreview && (
                  <DropdownMenuItem
                    onSelect={() => {
                      menu.beginHandoff();
                      onOpenGitHubPrs(
                        workspaceId,
                        label,
                        cwdRelative,
                        trigger.current!,
                      );
                    }}
                  >
                    <EyeIcon />
                    {t('managed.prPreview')}
                  </DropdownMenuItem>
                )}
                {onOpenArtifactLibrary && (
                  <DropdownMenuItem
                    onSelect={() => {
                      menu.beginHandoff();
                      onOpenArtifactLibrary(workspaceId, label);
                    }}
                  >
                    <LibraryBigIcon />
                    {t('managed.artifactLibrary.title')}
                  </DropdownMenuItem>
                )}
                {(showGitMenu ||
                  extensions ||
                  onOpenGitHubPrs ||
                  onOpenArtifactLibrary) && <DropdownMenuSeparator />}
                <DropdownMenuItem onSelect={() => showDialog('details')}>
                  <InfoIcon />
                  {t('managed.workspaceDetails')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={(event) => {
                    event.preventDefault();
                    void writeClipboardText(workspaceId).then(
                      () => setCopyStatus(t('code.copied')),
                      () => setCopyStatus(t('managed.workspaceCopyFailed')),
                    );
                  }}
                >
                  <CopyIcon />
                  {t('managed.workspaceCopyId')}
                </DropdownMenuItem>
                {copyStatus && (
                  <DropdownMenuLabel className="max-w-64 whitespace-normal text-xs">
                    {copyStatus}
                  </DropdownMenuLabel>
                )}
                {rename && (
                  <DropdownMenuItem onSelect={() => showDialog('rename')}>
                    <PencilIcon />
                    {t('sidebar.renameWorkspace')}
                  </DropdownMenuItem>
                )}
                {sharedStorage && (
                  <DropdownMenuItem
                    disabled
                    className="max-w-64 whitespace-normal"
                  >
                    {t('managed.workspaceSharedStorage')}
                  </DropdownMenuItem>
                )}
                {blocked && (
                  <DropdownMenuItem
                    disabled
                    className="max-w-64 whitespace-normal"
                  >
                    {t('managed.workspaceRemoveBlocked')}
                  </DropdownMenuItem>
                )}
                {remove && (
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => showDialog('remove')}
                  >
                    <UnlinkIcon />
                    {t('sidebar.removeWorkspace')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            {copyStatus && (
              <span role="status" className="sr-only">
                {copyStatus}
              </span>
            )}
            {action && (
              <ManagedWorkspaceActionDialog
                action={action}
                workspaceId={workspaceId}
                label={label}
                state={state}
                cwdRelative={cwdRelative}
                rename={rename}
                remove={remove}
                onClose={() => setAction(undefined)}
                restoreFocus={() => trigger.current?.focus()}
              />
            )}
            {onSelectWorkspace && (
              <button
                type="button"
                className={sidebarStyles.workspaceHeaderAction}
                disabled={!canCreate}
                aria-label={`${t('sidebar.newTask')}: ${label}`}
                title={t('sidebar.newTask')}
                onClick={() => onSelectWorkspace(workspaceId)}
              >
                <SquarePenIcon size={16} strokeWidth={1.2} aria-hidden="true" />
              </button>
            )}
            {workerActions}
          </div>
        ) : undefined
      }
      isEmpty={!sessions.length}
      emptyLabel={t('sidebar.noSessions')}
    >
      {sessions.map((session) => (
        <ManagedSessionNavigationRow
          key={session.sessionId}
          session={session}
          active={active && sessionId === session.sessionId}
          workspaceLabel={label}
          completedUnread={completedUnreadIds?.has(session.sessionId)}
          onRefreshPrs={getRefreshPrsAction?.(session)}
          onSelect={() => onSelectSession(session.sessionId, workspaceId)}
          onLoadTitleHistory={loadSessionTitleHistory?.(session.sessionId)}
          actions={renderSessionActions?.(session)}
        />
      ))}
    </WorkspaceGroup>
  );
}
