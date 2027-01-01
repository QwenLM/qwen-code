/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { FileDiffIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  sameRelativeCwd,
  useManagedGitCatalogSync,
} from './managed-git-session';
import { usePersonalWorkerCatalog } from './compute-nodes/PersonalWorkerCatalogProvider';
import {
  formatPersonalWorkerGitUnavailable,
  PersonalWorkerDiffDialog,
} from './compute-nodes/PersonalWorkerDiffDialog';
import { useWorkerWorkspaceMessages } from './compute-nodes/worker-workspace-messages';
import { isNonRetryableClientError } from './managed-request-error';
import { ManagedGitCredentialsDialog } from './ManagedGitCredentialsDialog';
import { ManagedWorkspaceGitDialog } from './ManagedWorkspaceGitDialog';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
} from './managed-agent-provider';
import type { ManagedGitTarget } from './ManagedWorkspaceNavigation';
import type { GitScope, WorkspaceGitReadClient } from './managed-workspace-git';
import {
  InvalidWorkspaceGitCapabilitiesError,
  normalizeGitCwd,
} from './managed-workspace-git';

type Workspace = Pick<GitScope, 'workspaceId' | 'cwdRelative'>;

function sameGitScope(a: GitScope, b: GitScope): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.workspaceId === b.workspaceId &&
    a.cwdRelative === b.cwdRelative &&
    a.worktreeId === b.worktreeId &&
    a.worktreeRevision === b.worktreeRevision
  );
}

function httpErrorInfo(error: unknown): { status?: unknown; code?: unknown } {
  return typeof error === 'object' && error !== null ? error : {};
}

function normalizedGitCwd(value: string): string | undefined {
  try {
    return normalizeGitCwd(value);
  } catch {
    return undefined;
  }
}

function sessionScope(
  session?: ManagedAgentSessionSummary,
): GitScope | undefined {
  if (!session?.workspace || !session.sessionId) return;
  const { sessionId, workspace, worktree } = session;
  const { workspaceId, cwdRelative, state } = workspace;
  if (state !== undefined && state !== 'ready') return;
  const normalizedCwd = normalizedGitCwd(cwdRelative);
  const worktreeCwd = worktree
    ? normalizedGitCwd(worktree.cwdRelative)
    : undefined;
  if (normalizedCwd === undefined || (worktree && worktreeCwd === undefined))
    return;
  if (!worktree) return { sessionId, workspaceId, cwdRelative: normalizedCwd };
  if (
    worktree.state !== 'ready' ||
    worktree.sessionId !== sessionId ||
    worktree.workspaceId !== workspaceId ||
    worktreeCwd !== normalizedCwd ||
    !worktree.id ||
    !Number.isSafeInteger(worktree.revision) ||
    worktree.revision < 1
  )
    return;
  return {
    sessionId,
    workspaceId,
    cwdRelative: normalizedCwd,
    worktreeId: worktree.id,
    worktreeRevision: worktree.revision,
  };
}

export interface ManagedConversationChangesAction {
  readonly title: string;
  readonly open: (trigger: HTMLButtonElement | null) => void;
}

export function ManagedChangesTrigger({
  action,
  className,
  onOpen,
}: {
  action?: ManagedConversationChangesAction;
  className: string;
  onOpen?: (trigger: HTMLButtonElement | null) => void;
}) {
  const { t } = useI18n();
  if (!action) return null;
  const handleOpen = onOpen ?? action.open;
  return (
    <button
      type="button"
      className={className}
      data-testid="managed-changes-trigger"
      aria-label={t('gitDiff.title')}
      aria-haspopup="dialog"
      title={action.title}
      onClick={(event) => handleOpen(event.currentTarget)}
    >
      <FileDiffIcon aria-hidden="true" />
    </button>
  );
}

export function useManagedGitDialog({
  provider,
  workspaceId,
  sessionId,
  interactive,
  findSession,
  catalog,
  summary,
  workspaces,
  workspaceLabels,
}: {
  workspaces?: ManagedAgentWorkspace[];
  workspaceLabels?: ReadonlyMap<string, string>;
  findSession?: (id: string) => ManagedAgentSessionSummary | undefined;
  catalog?: {
    rows: ReadonlyMap<string, ManagedAgentSessionSummary>;
    clientId: string;
  };
  provider: ManagedAgentProvider;
  workspaceId?: string;
  sessionId?: string;
  interactive: boolean;
  summary?: ManagedAgentSessionSummary;
}) {
  const [selection, setSelection] = useState<Workspace>();
  const [grant, setGrant] = useState<{
    key: string;
    discovery: NonNullable<ManagedAgentProvider['gitDiscovery']>;
    gitInspect: boolean;
  }>();
  const discovery = provider.gitDiscovery;
  const selectionInactive = sessionId !== undefined || !interactive;
  const [wasSelectionInactive, setWasSelectionInactive] =
    useState(selectionInactive);
  if (selectionInactive !== wasSelectionInactive) {
    setWasSelectionInactive(selectionInactive);
    if (selectionInactive) {
      setSelection(undefined);
      setGrant(undefined);
    }
  }
  const [prevSource, setPrevSource] = useState({
    discovery,
    storageKey: provider.storageKey,
  });
  if (
    prevSource.discovery !== discovery ||
    prevSource.storageKey !== provider.storageKey
  ) {
    setPrevSource({ discovery, storageKey: provider.storageKey });
    setSelection(undefined);
    setGrant(undefined);
  }
  const selected: GitScope | undefined =
    sessionId !== undefined
      ? summary?.sessionId === sessionId
        ? sessionScope(summary)
        : undefined
      : selection;
  const {
    workspaceId: id,
    cwdRelative,
    worktreeId,
    worktreeRevision,
  } = selected ?? {};
  const contextRevision = summary?.workspace?.contextRevision;
  const [refresh, setRefresh] = useState(0);
  const normalizedCwd = useMemo(() => {
    if (!cwdRelative) return undefined;
    try {
      return normalizeGitCwd(cwdRelative);
    } catch {
      return undefined;
    }
  }, [cwdRelative]);
  const { t } = useI18n();
  const workerCopy = useWorkerWorkspaceMessages();
  const {
    active: workerCatalogActive,
    supported: workerSupported,
    workspaces: workerWorkspaces,
    getWorkspaceMeta,
    readWorkspaceGit: readWorkerWorkspaceGit,
  } = usePersonalWorkerCatalog();
  const key =
    interactive &&
    discovery &&
    id &&
    !getWorkspaceMeta(id) &&
    normalizedCwd &&
    (!workspaceId || workspaceId === id)
      ? JSON.stringify({
          workspaceId: id,
          cwdRelative: normalizedCwd,
          sessionId,
          worktreeId,
          worktreeRevision,
        })
      : undefined;
  const probeRef = useRef<AbortController | undefined>(undefined);
  const grantRef = useRef(grant);
  grantRef.current = grant;
  useEffect(() => {
    if (!key || !discovery) return;
    const scopeKey = key;
    const probeDiscovery = discovery;
    const abort = new AbortController();
    probeRef.current = abort;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    function onError(error: unknown) {
      if (abort.signal.aborted) return;
      if (
        isNonRetryableClientError(error) ||
        error instanceof InvalidWorkspaceGitCapabilitiesError
      ) {
        setGrant((current) =>
          current !== undefined &&
          current.key === key &&
          current.discovery === discovery
            ? undefined
            : current,
        );
      } else if (
        (grantRef.current === undefined ||
          grantRef.current.key !== key ||
          grantRef.current.discovery !== discovery) &&
        attempt < 2
      ) {
        timer = setTimeout(run, attempt === 0 ? 2000 : 5000);
        attempt++;
      }
    }
    function run() {
      if (abort.signal.aborted) return;
      void Promise.resolve()
        .then(() => {
          if (abort.signal.aborted) return;
          return probeDiscovery.capabilities(
            JSON.parse(scopeKey) as GitScope,
            abort.signal,
          );
        })
        .then((result) => {
          if (abort.signal.aborted) return;
          if (!result || typeof result.gitInspect !== 'boolean') {
            onError(
              new InvalidWorkspaceGitCapabilitiesError(
                'Invalid workspace Git capabilities',
              ),
            );
            return;
          }
          const { gitInspect } = result;
          setGrant((current) =>
            current !== undefined &&
            current.key === scopeKey &&
            current.discovery === probeDiscovery &&
            current.gitInspect === gitInspect
              ? current
              : { key: scopeKey, discovery: probeDiscovery, gitInspect },
          );
        }, onError);
    }
    const recheck = () => setRefresh((n) => n + 1);
    window.addEventListener('focus', recheck);
    run();
    return () => {
      clearTimeout(timer);
      if (probeRef.current === abort) probeRef.current = undefined;
      abort.abort();
      window.removeEventListener('focus', recheck);
    };
  }, [key, discovery, refresh, contextRevision]);
  const access = useMemo(
    () =>
      grant &&
      key &&
      discovery &&
      grant.key === key &&
      grant.discovery === discovery
        ? { scope: JSON.parse(key) as GitScope, gitInspect: grant.gitInspect }
        : undefined,
    [grant, key, discovery],
  );
  const client = useMemo<
    | Pick<
        WorkspaceGitReadClient,
        | 'readWorkspaceGit'
        | 'inspectWorkspaceGit'
        | 'previewWorkspaceGit'
        | 'mutateWorkspaceGit'
      >
    | undefined
  >(() => {
    if (!discovery) return provider.workspaceGit;
    if (!access) return;
    return {
      previewWorkspaceGit: discovery.previewWorkspaceGit?.bind(discovery),
      mutateWorkspaceGit: discovery.mutateWorkspaceGit?.bind(discovery),
      inspectWorkspaceGit:
        access.gitInspect && discovery.inspectWorkspaceGit
          ? async (request, signal) => {
              try {
                return await discovery.inspectWorkspaceGit!(request, signal);
              } catch (error) {
                if (!signal?.aborted) {
                  const { status } = httpErrorInfo(error);
                  if (status === 401 || status === 403 || status === 404) {
                    probeRef.current?.abort();
                    setGrant((current) =>
                      current !== undefined &&
                      current.key === key &&
                      current.discovery === discovery
                        ? { ...current, gitInspect: false }
                        : current,
                    );
                  }
                }
                throw error;
              }
            }
          : undefined,
      async readWorkspaceGit(request, signal) {
        try {
          return await discovery.readWorkspaceGit(request, signal);
        } catch (error) {
          const { status, code } = httpErrorInfo(error);
          if (
            !signal?.aborted &&
            !(status === 409 && code === 'workspace_git_not_repository') &&
            isNonRetryableClientError(error)
          ) {
            probeRef.current?.abort();
            setGrant((current) =>
              current !== undefined &&
              current.key === key &&
              current.discovery === discovery
                ? undefined
                : current,
            );
          }
          throw error;
        }
      },
    };
  }, [access, discovery, provider, key]);
  const [gitDialog, setGitDialog] = useState<
    | {
        provider: ManagedAgentProvider;
        kind: 'managed';
        target: ManagedGitTarget;
        triggerRef: RefObject<HTMLButtonElement | null>;
      }
    | {
        provider: ManagedAgentProvider;
        kind: 'worker';
        workspaceId: string;
        triggerRef: RefObject<HTMLButtonElement | null>;
      }
  >();
  const openGit =
    interactive && client
      ? (target: ManagedGitTarget, trigger: HTMLButtonElement | null) => {
          if (
            access &&
            ('credentialsFor' in target ||
              ('sessionId' in target
                ? target.sessionId !== access.scope.sessionId
                : access.scope.sessionId !== undefined ||
                  target.workspaceId !== access.scope.workspaceId ||
                  !sameRelativeCwd(
                    target.cwdRelative,
                    access.scope.cwdRelative,
                  )))
          )
            return;
          setGitDialog({
            provider,
            kind: 'managed',
            target,
            triggerRef: { current: trigger },
          });
        }
      : undefined;

  function closeGit() {
    setGitDialog(undefined);
  }

  useEffect(() => {
    if (!client) {
      setGitDialog((current) =>
        current?.kind === 'managed' ? undefined : current,
      );
    }
  }, [client]);

  useEffect(
    () => setGitDialog(undefined),
    [provider, workspaceId, sessionId, interactive],
  );

  const selectedWorkspaceId = selection?.workspaceId;
  const selectedCwdRelative = selection?.cwdRelative;
  useEffect(() => {
    if (sessionId !== undefined || !selectedWorkspaceId) return;
    setGitDialog((current) => {
      if (!current) return current;
      if (current.kind === 'worker') {
        return current.workspaceId !== selectedWorkspaceId
          ? undefined
          : current;
      }
      if ('workspaceId' in current.target) {
        return current.target.workspaceId !== selectedWorkspaceId ||
          (selectedCwdRelative !== undefined &&
            !sameRelativeCwd(current.target.cwdRelative, selectedCwdRelative))
          ? undefined
          : current;
      }
      return current;
    });
  }, [sessionId, selectedWorkspaceId, selectedCwdRelative]);

  const managedTarget =
    gitDialog?.provider === provider && gitDialog.kind === 'managed'
      ? gitDialog.target
      : undefined;
  const openId =
    managedTarget && 'sessionId' in managedTarget
      ? managedTarget.sessionId
      : undefined;
  const session = useManagedGitCatalogSync(
    openId ? findSession?.(openId) : undefined,
    openId ? catalog?.rows.get(openId) : undefined,
    catalog &&
      ((id, signal) =>
        provider.getSession(id, { clientId: catalog.clientId, signal })),
    Boolean(discovery),
  );
  const tree = session?.worktree;
  const workspace = session?.workspace;
  const inspectTree =
    client?.inspectWorkspaceGit &&
    tree?.state === 'ready' &&
    (discovery
      ? tree.gitInspect !== false &&
        access?.scope.sessionId === tree.sessionId &&
        access.scope.workspaceId === tree.workspaceId &&
        sameRelativeCwd(access.scope.cwdRelative, tree.cwdRelative) &&
        access.scope.worktreeId === tree.id &&
        access.scope.worktreeRevision === tree.revision
      : tree.gitInspect === true) &&
    typeof tree.baseCommit === 'string' &&
    /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree.baseCommit) &&
    tree.sessionId === session?.sessionId &&
    workspace &&
    (!workspace.state || workspace.state === 'ready') &&
    tree.workspaceId === workspace.workspaceId &&
    sameRelativeCwd(tree.cwdRelative, workspace.cwdRelative)
      ? tree
      : undefined;
  const scope = sessionScope(session);
  const worktree =
    managedTarget &&
    'sessionId' in managedTarget &&
    scope?.worktreeId &&
    scope.sessionId === managedTarget.sessionId &&
    (!access || sameGitScope(access.scope, scope))
      ? (tree ?? undefined)
      : undefined;
  const operations =
    managedTarget && 'workspaceId' in managedTarget
      ? workspaces?.find(
          (row) =>
            row.state === 'active' &&
            row.workspaceId === managedTarget.workspaceId &&
            sameRelativeCwd(
              row.defaultCwdRelative ?? '.',
              managedTarget.cwdRelative,
            ),
        )?.gitOperations
      : worktree?.gitOperations;
  function resolveWorkspaceName(wsId: string): string {
    const mapped = workspaceLabels?.get(wsId)?.trim();
    if (mapped) return mapped;
    const managed = workspaces?.find((row) => row.workspaceId === wsId);
    if (managed?.displayName?.trim()) return managed.displayName.trim();
    const worker = workerWorkspaces.find((row) => row.workspaceId === wsId);
    if (worker?.displayName?.trim()) return worker.displayName.trim();
    return wsId;
  }
  function formatTargetLabel(wsId: string, cwd?: string): string {
    const name = resolveWorkspaceName(wsId);
    const normalized = cwd ? normalizedGitCwd(cwd) : undefined;
    return normalized && normalized !== '.' ? `${name} · ${normalized}` : name;
  }
  const managedTargetLabel =
    managedTarget && !('credentialsFor' in managedTarget)
      ? 'sessionId' in managedTarget
        ? workspace?.workspaceId
          ? formatTargetLabel(workspace.workspaceId, workspace.cwdRelative)
          : undefined
        : formatTargetLabel(
            managedTarget.workspaceId,
            managedTarget.cwdRelative,
          )
      : undefined;
  const workerDialogMeta =
    gitDialog?.provider === provider && gitDialog.kind === 'worker'
      ? getWorkspaceMeta(gitDialog.workspaceId)
      : undefined;
  useEffect(() => {
    if (
      gitDialog?.kind === 'worker' &&
      (!workerCatalogActive || !workerDialogMeta)
    ) {
      setGitDialog(undefined);
    }
  }, [gitDialog?.kind, workerCatalogActive, workerDialogMeta]);
  const workerDialogBinding =
    gitDialog?.provider === provider && gitDialog.kind === 'worker'
      ? workerWorkspaces.find(
          (row) => row.workspaceId === gitDialog.workspaceId,
        )
      : undefined;
  const dialog =
    interactive && gitDialog?.provider === provider ? (
      gitDialog.kind === 'worker' ? (
        workerCatalogActive && workerDialogMeta ? (
          <PersonalWorkerDiffDialog
            key={gitDialog.workspaceId}
            meta={workerDialogMeta}
            label={resolveWorkspaceName(gitDialog.workspaceId)}
            legacyBinding={Boolean(
              workerDialogBinding && !workerDialogBinding.markerId,
            )}
            supported={workerSupported}
            readWorkspaceGit={readWorkerWorkspaceGit}
            modalRestoreFocusRef={gitDialog.triggerRef}
            onClose={closeGit}
          />
        ) : null
      ) : client ? (
        'credentialsFor' in gitDialog.target ? (
          provider.workspaceGit && (
            <ManagedGitCredentialsDialog
              client={provider.workspaceGit}
              workspaceId={gitDialog.target.credentialsFor}
              modalRestoreFocusRef={gitDialog.triggerRef}
              onClose={closeGit}
            />
          )
        ) : (
          <ManagedWorkspaceGitDialog
            client={client}
            locator={gitDialog.target}
            targetLabel={managedTargetLabel}
            inspectTree={inspectTree}
            worktree={worktree}
            gitOperations={operations}
            modalRestoreFocusRef={gitDialog.triggerRef}
            onClose={closeGit}
          />
        )
      ) : null
    ) : null;
  const publishSelection = useCallback((target?: Workspace) => {
    setSelection((current) =>
      current?.workspaceId === target?.workspaceId &&
      current?.cwdRelative === target?.cwdRelative
        ? current
        : target,
    );
  }, []);
  function sessionAction(targetSession: ManagedAgentSessionSummary) {
    if (
      !openGit ||
      !targetSession.workspace ||
      getWorkspaceMeta(targetSession.workspace.workspaceId)
    )
      return;
    if (discovery) {
      const row = sessionScope(targetSession);
      if (
        !row ||
        !access ||
        row.sessionId !== sessionId ||
        !sameGitScope(access.scope, row)
      )
        return;
    }
    return (trigger: HTMLButtonElement | null) =>
      openGit({ sessionId: targetSession.sessionId }, trigger);
  }
  function buildWorkerChangesAction(wsId: string) {
    const meta = getWorkspaceMeta(wsId);
    if (!meta || !workerCatalogActive || workerSupported === null) return;
    const label = resolveWorkspaceName(wsId);
    const binding = workerWorkspaces.find((row) => row.workspaceId === wsId);
    const legacyBinding = Boolean(binding && !binding.markerId);
    const ready =
      workerSupported === true &&
      Boolean(meta.canonicalRoot) &&
      !legacyBinding &&
      meta.nodeState === 'ONLINE' &&
      Boolean(readWorkerWorkspaceGit);
    const statusHint = legacyBinding
      ? workerCopy.upgradeWorker
      : !ready
        ? formatPersonalWorkerGitUnavailable(
            meta.nodeState,
            workerCopy,
            t('gitDiff.unavailable'),
          )
        : undefined;
    return {
      title: statusHint
        ? `${t('gitDiff.title')} · ${label} · ${statusHint}`
        : `${t('gitDiff.title')} · ${label}`,
      open(trigger: HTMLButtonElement | null) {
        setGitDialog({
          provider,
          kind: 'worker',
          workspaceId: wsId,
          triggerRef: { current: trigger },
        });
      },
    };
  }
  let conversationChanges:
    | {
        readonly title: string;
        readonly open: (trigger: HTMLButtonElement | null) => void;
      }
    | undefined;
  if (interactive) {
    if (sessionId !== undefined) {
      if (
        summary?.sessionId === sessionId &&
        summary.workspace &&
        (!summary.workspace.state || summary.workspace.state === 'ready')
      ) {
        const wsId = summary.workspace.workspaceId;
        if (getWorkspaceMeta(wsId)) {
          conversationChanges = buildWorkerChangesAction(wsId);
        } else {
          const openSessionGit = sessionAction(summary);
          if (openSessionGit) {
            const label = formatTargetLabel(
              wsId,
              summary.workspace.cwdRelative,
            );
            conversationChanges = {
              title: `${t('gitDiff.title')} · ${label}`,
              open: openSessionGit,
            };
          }
        }
      }
    } else {
      const fallbackWorkspace = workspaceId
        ? (() => {
            const activeRow = workspaces?.find(
              (row) =>
                row.workspaceId === workspaceId && row.state === 'active',
            );
            if (activeRow) {
              return {
                workspaceId: activeRow.workspaceId,
                cwdRelative: activeRow.defaultCwdRelative ?? '.',
              };
            }
            return getWorkspaceMeta(workspaceId)
              ? { workspaceId, cwdRelative: '.' }
              : undefined;
          })()
        : undefined;
      const activeSelection = selection ?? fallbackWorkspace;
      if (
        activeSelection &&
        (!workspaceId || activeSelection.workspaceId === workspaceId)
      ) {
        const wsId = activeSelection.workspaceId;
        if (getWorkspaceMeta(wsId)) {
          conversationChanges = buildWorkerChangesAction(wsId);
        } else {
          const scopedCwd =
            access &&
            access.scope.sessionId === undefined &&
            access.scope.workspaceId === wsId
              ? access.scope.cwdRelative
              : !discovery
                ? normalizedGitCwd(activeSelection.cwdRelative)
                : undefined;
          if (openGit && scopedCwd) {
            const label = formatTargetLabel(wsId, scopedCwd);
            conversationChanges = {
              title: `${t('gitDiff.title')} · ${label}`,
              open(trigger: HTMLButtonElement | null) {
                openGit({ workspaceId: wsId, cwdRelative: scopedCwd }, trigger);
              },
            };
          }
        }
      }
    }
  }
  return {
    openGit,
    gitDialog: dialog,
    access,
    conversationChanges,
    onGitSelection:
      interactive && sessionId === undefined ? publishSelection : undefined,
    gitWorkspace: access && !sessionId ? access.scope : undefined,
    sessionAction,
  };
}
