import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  EyeIcon,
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
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';
import { subscribeManagedWorkspaceRefresh } from './local-workspace-managed-import-state';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
} from './managed-agent-provider';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '../ui/dropdown-menu';
import type { Locator } from './managed-workspace-git';
import { useManagedGitMenu } from './use-managed-git-menu';

export type ManagedGitTarget = Locator | { credentialsFor: string };

interface WorkspaceNavigationGroup {
  workspace?: ManagedAgentWorkspace;
  sessions: ManagedAgentSessionSummary[];
}

export function ManagedWorkspaceNavigation({
  provider,
  clientId,
  sessions,
  sessionId,
  workspaceId,
  workspaceFilterId,
  mixed = false,
  workspaceTargets,
  active,
  search,
  revision,
  onSelectWorkspace,
  onClearWorkspace,
  onSelectSession,
  onWorkspacesChange,
  onArtifactLibraryChange,
  onOpenArtifactLibrary,
  onOpenGitHubPrs,
  onInvalidatePrPreview,
  onOpenGit,
  gitWorkspace,
  renderSessionActions,
}: {
  gitWorkspace?: { workspaceId: string; cwdRelative: string };
  provider: ManagedAgentProvider;
  onInvalidatePrPreview?: () => void;
  clientId: string;
  sessions: ManagedAgentSessionSummary[];
  sessionId?: string;
  workspaceId?: string;
  /** Optional filter: `'__none__'` hides all managed groups; a workspace id shows only that group. */
  workspaceFilterId?: string;
  mixed?: boolean;
  workspaceTargets?: ReadonlyMap<string, HTMLElement>;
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
  onArtifactLibraryChange?: (available: boolean) => void;
  onOpenArtifactLibrary?: (workspaceId: string, workspaceLabel: string) => void;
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
  renderSessionActions?: (session: ManagedAgentSessionSummary) => ReactNode;
}) {
  const { t } = useI18n();
  const personalWorkerCatalog = usePersonalWorkerCatalog();
  const binding = provider.workspaceBinding!;
  const [workspaces, setWorkspaces] = useState<ManagedAgentWorkspace[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [workspacePage, setWorkspacePage] =
    useState<Awaited<ReturnType<typeof binding.list>>>();
  const supported = workspacePage?.supported === true;
  const canOpenLibrary = Boolean(
    workspacePage?.artifactLibrary === true &&
      provider.workspaceArtifacts &&
      provider.toolResults &&
      onOpenArtifactLibrary,
  );
  useEffect(() => {
    onArtifactLibraryChange?.(canOpenLibrary);
  }, [canOpenLibrary, onArtifactLibraryChange]);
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
      subscribeManagedWorkspaceRefresh(provider.storageKey, (removedId) => {
        if (removedId) {
          setWorkspaces((current) =>
            current.filter((item) => item.workspaceId !== removedId),
          );
          if (removedId === workspaceId && !sessionId) onClearWorkspace?.();
        }
        setExternalRevision((current) => current + 1);
      }),
    [provider.storageKey, workspaceId, sessionId, onClearWorkspace],
  );

  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    busy.current = false;
    setLoading(true);
    setError(undefined);
    setNextCursor(undefined);
    setPrScope(undefined);
    void binding.list({ clientId, limit: 50, signal: abort.signal }).then(
      (page) => {
        if (abort.signal.aborted) return;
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
  useEffect(() => {
    onWorkspacesChange?.(supported ? workspaces : [], canCreateWorkspace);
  }, [onWorkspacesChange, supported, workspaces, canCreateWorkspace]);

  async function loadMore() {
    const abort = lifetime.current;
    if (!abort || abort.signal.aborted || busy.current || !nextCursor) return;
    busy.current = true;
    setLoading(true);
    setError(undefined);
    try {
      const page = await binding.list({
        clientId,
        cursor: nextCursor,
        limit: 50,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      setWorkspaces((current) => [
        ...new Map(
          [...current, ...page.data].map((item) => [item.workspaceId, item]),
        ).values(),
      ]);
      setNextCursor(page.nextCursor);
      setWorkspacePage(page);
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

  const groups = new Map<string | undefined, WorkspaceNavigationGroup>(
    workspaces.map((workspace) => [
      workspace.workspaceId,
      { workspace, sessions: [] },
    ]),
  );
  for (const session of sessions) {
    const id = session.workspace?.workspaceId;
    const group: WorkspaceNavigationGroup = groups.get(id) ?? { sessions: [] };
    group.sessions.push(session);
    groups.set(id, group);
  }
  if (workspaceId && !groups.has(workspaceId)) {
    groups.set(workspaceId, { sessions: [] });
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
  if (workspaceFilterId === '__none__') {
    return null;
  }
  const query = search.trim().toLocaleLowerCase();
  const visibleGroups = [...groups].filter(([id]) =>
    workspaceFilterId ? id === workspaceFilterId : true,
  );
  const hasWorkerContext =
    hasWorkerWorkspaceContext(personalWorkerCatalog, workspaces) ||
    sessions.some((s) => isPersonalWorkerWorkspaceId(s.workspace?.workspaceId));

  return (
    <>
      {error && (
        <p role="alert" className={sectionStyles.error}>
          {t('managed.workspaceLoadFailed')} {error}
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
        const key = JSON.stringify([provider.storageKey, id]);
        const bindingRecord =
          workerMeta &&
          personalWorkerCatalog.workspaces.find(
            (item) => item.workspaceId === id,
          );
        const row = (
          <ManagedWorkspaceGroup
            key={key}
            mixed={mixed}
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
            onOpenGit={group.workspace && !workerMeta ? onOpenGit : undefined}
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
            renderSessionActions={renderSessionActions}
          />
        );
        return target ? createPortal(row, target, key) : row;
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
    </>
  );
}

function ManagedWorkspaceGroup({
  mixed,
  storageKey,
  workspaceId,
  label,
  workerMeta,
  workerActions,
  showExecutionBadge,
  gitScope,
  gitDiscoveryEnabled,
  cwdRelative,
  sessions,
  sessionId,
  active,
  searchActive,
  canCreate,
  canPreview,
  onSelectWorkspace,
  onSelectSession,
  onOpenArtifactLibrary,
  onOpenGitHubPrs,
  onOpenGit,
  renderSessionActions,
}: {
  mixed: boolean;
  storageKey: string;
  workspaceId?: string;
  label: string;
  workerMeta?: PersonalWorkerWorkspaceMeta;
  workerActions?: ReactNode;
  showExecutionBadge: boolean;
  gitScope?: { workspaceId: string; cwdRelative: string };
  gitDiscoveryEnabled: boolean;
  cwdRelative?: string;
  sessions: ManagedAgentSessionSummary[];
  sessionId?: string;
  active: boolean;
  searchActive: boolean;
  canCreate: boolean;
  canPreview: boolean;
  onSelectWorkspace?: (workspaceId: string) => void;
  onSelectSession: (sessionId: string, workspaceId?: string) => void;
  onOpenArtifactLibrary?: (workspaceId: string, workspaceLabel: string) => void;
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
  renderSessionActions?: (session: ManagedAgentSessionSummary) => ReactNode;
}) {
  const { t } = useI18n();
  const gitTrigger = useRef<HTMLButtonElement>(null);
  const gitMenu = useManagedGitMenu();
  const groupGit =
    gitDiscoveryEnabled && gitScope?.workspaceId === workspaceId
      ? gitScope
      : undefined;
  const showGitMenu = Boolean(onOpenGit && (!gitDiscoveryEnabled || groupGit));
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
      label={label}
      labelTitle={labelTitle}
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
      }}
      headerActions={
        workspaceId &&
        (onSelectWorkspace ||
          workerActions ||
          showGitMenu ||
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
                  <DropdownMenuItem
                    onSelect={() => {
                      gitMenu.beginHandoff();
                      onOpenGit(
                        {
                          workspaceId,
                          cwdRelative:
                            groupGit?.cwdRelative ?? cwdRelative ?? '.',
                        },
                        gitTrigger.current,
                      );
                    }}
                  >
                    {t('branchPicker.label')}
                  </DropdownMenuItem>
                  {!gitDiscoveryEnabled && (
                    <DropdownMenuItem
                      onSelect={() => {
                        gitMenu.beginHandoff();
                        onOpenGit(
                          { credentialsFor: workspaceId },
                          gitTrigger.current,
                        );
                      }}
                    >
                      {t('managed.githubPrs.credential.title')}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {onOpenGitHubPrs && (
              <button
                type="button"
                className={sidebarStyles.workspaceHeaderAction}
                aria-label={`${t('githubPrs.title')}: ${label}`}
                title={t('githubPrs.title')}
                onClick={() => onOpenGitHubPrs(workspaceId, label, cwdRelative)}
              >
                <GitPullRequestIcon
                  size={16}
                  strokeWidth={1.2}
                  aria-hidden="true"
                />
              </button>
            )}
            {onOpenGitHubPrs && canPreview && (
              <button
                type="button"
                className={sidebarStyles.workspaceHeaderAction}
                aria-label={`${t('managed.prPreview')}: ${label}`}
                title={t('managed.prPreview')}
                onClick={(event) =>
                  onOpenGitHubPrs(
                    workspaceId,
                    label,
                    cwdRelative,
                    event.currentTarget,
                  )
                }
              >
                <EyeIcon size={16} strokeWidth={1.2} aria-hidden="true" />
              </button>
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
          onSelect={() => onSelectSession(session.sessionId, workspaceId)}
          actions={renderSessionActions?.(session)}
        />
      ))}
    </WorkspaceGroup>
  );
}
