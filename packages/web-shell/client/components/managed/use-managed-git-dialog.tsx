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
import {
  sameRelativeCwd,
  useManagedGitCatalogSync,
} from './managed-git-session';
import { usePersonalWorkerCatalog } from './compute-nodes/PersonalWorkerCatalogProvider';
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

export function useManagedGitDialog({
  provider,
  workspaceId,
  sessionId,
  interactive,
  findSession,
  catalog,
  summary,
  workspaces,
}: {
  workspaces?: ManagedAgentWorkspace[];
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
  const { getWorkspaceMeta } = usePersonalWorkerCatalog();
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
  const [gitDialog, setGitDialog] = useState<{
    provider: ManagedAgentProvider;
    target: ManagedGitTarget;
    triggerRef: RefObject<HTMLButtonElement | null>;
  }>();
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
          setGitDialog({ provider, target, triggerRef: { current: trigger } });
        }
      : undefined;

  function closeGit() {
    setGitDialog(undefined);
  }

  useEffect(() => {
    if (!client) setGitDialog(undefined);
  }, [client]);

  useEffect(
    () => setGitDialog(undefined),
    [provider, workspaceId, sessionId, interactive],
  );

  const target = gitDialog?.target;
  const openId =
    gitDialog?.provider === provider && target && 'sessionId' in target
      ? target.sessionId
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
    target &&
    'sessionId' in target &&
    scope?.worktreeId &&
    scope.sessionId === target.sessionId &&
    (!access || sameGitScope(access.scope, scope))
      ? (tree ?? undefined)
      : undefined;
  const operations =
    target && 'workspaceId' in target
      ? workspaces?.find(
          (row) =>
            row.state === 'active' &&
            row.workspaceId === target.workspaceId &&
            sameRelativeCwd(row.defaultCwdRelative ?? '.', target.cwdRelative),
        )?.gitOperations
      : worktree?.gitOperations;
  const dialog =
    interactive && client && gitDialog?.provider === provider ? (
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
          inspectTree={inspectTree}
          worktree={worktree}
          gitOperations={operations}
          modalRestoreFocusRef={gitDialog.triggerRef}
          onClose={closeGit}
        />
      )
    ) : null;
  const publishSelection = useCallback((target?: Workspace) => {
    setSelection((current) =>
      current?.workspaceId === target?.workspaceId &&
      current?.cwdRelative === target?.cwdRelative
        ? current
        : target,
    );
  }, []);
  return {
    openGit,
    gitDialog: dialog,
    access,
    onGitSelection:
      discovery && interactive && sessionId === undefined
        ? publishSelection
        : undefined,
    gitWorkspace: access && !sessionId ? access.scope : undefined,
    sessionAction(session: ManagedAgentSessionSummary) {
      if (
        !openGit ||
        !session.workspace ||
        getWorkspaceMeta(session.workspace.workspaceId)
      )
        return;
      if (discovery) {
        const row = sessionScope(session);
        if (
          !row ||
          !access ||
          row.sessionId !== sessionId ||
          !sameGitScope(access.scope, row)
        )
          return;
      }
      return (trigger: HTMLButtonElement | null) =>
        openGit({ sessionId: session.sessionId }, trigger);
    },
  };
}
