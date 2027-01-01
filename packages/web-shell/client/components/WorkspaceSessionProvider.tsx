import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { WifiOffIcon } from 'lucide-react';
import {
  DaemonSessionProvider,
  useWorkspace,
  useWorkspaceActions,
  type DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  isStandaloneSessionNotFoundError,
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonStandaloneSessionLookup,
  type DaemonStandaloneSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { App, type WebShellProps } from '../App';
import {
  WebShellNavigationBoundary,
  useWebShellNavigation,
  type WebShellUrlNavigationOptions,
} from '../navigation';
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../constants/sessions';
import { unmarkSessionCatalogArchived } from '../session-catalog/session-catalog-store';
import {
  languageDirection,
  normalizeLanguage,
  useTranslator,
  type WebShellLanguage,
} from '../i18n';
import { WebShellThemeId, type WebShellTheme } from '../themeContext';
import { Spinner } from './ui/spinner';
import { WorkspaceUnavailableState } from './WorkspaceUnavailableState';
import { useDaemonAvailabilityController } from '../daemon/availability-context.js';
import {
  hasManagedLocalTarget,
  managedSelectionFromRoute,
} from './managed/managed-session-storage';
import type { SessionAdapter } from '../daemon/session/session-adapter.js';

function surfaceTheme(theme: WebShellTheme | undefined): WebShellTheme {
  return theme ?? WebShellThemeId.Dark;
}

function surfaceLanguage(
  language: WebShellProps['language'],
): WebShellLanguage {
  return normalizeLanguage(language);
}

function withChrome(
  props: WebShellProps,
  theme: WebShellTheme | undefined,
  language: WebShellLanguage | undefined,
): WebShellProps {
  return {
    ...props,
    theme: props.theme ?? theme,
    language: props.language ?? language,
  };
}

interface WorkspaceSessionProviderProps {
  viewHidden?: boolean;
  urlNavigation?: WebShellUrlNavigationOptions;
  sessionId?: string;
  workspaceId?: string;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
  sessionAdapter?: SessionAdapter;
  lockWorkspaceCwd?: string;
  clientId?: string;
  restartSseOnPrompt?: boolean;
  historyPageSize?: number;
  chromeTheme?: WebShellTheme;
  chromeLanguage?: WebShellLanguage;
  webShellProps: WebShellProps;
}

export function WorkspaceSessionProvider(props: WorkspaceSessionProviderProps) {
  if (!props.urlNavigation)
    return <ResolvedWorkspaceSessionProvider {...props} />;
  return (
    <WebShellNavigationBoundary
      options={props.urlNavigation}
      externalTarget={{
        sessionId: props.sessionId,
        workspaceId: props.workspaceId,
        workspaceCwd: props.workspaceCwd,
        sessionContext: props.sessionContext,
      }}
      onSessionIdChange={props.webShellProps.onSessionIdChange}
    >
      {(target, onSessionIdChange) => (
        <ResolvedWorkspaceSessionProvider
          {...props}
          sessionId={target.sessionId}
          workspaceId={target.workspaceId}
          workspaceCwd={target.workspaceCwd}
          sessionContext={target.sessionContext}
          webShellProps={{ ...props.webShellProps, onSessionIdChange }}
        />
      )}
    </WebShellNavigationBoundary>
  );
}

function ResolvedWorkspaceSessionProvider(
  props: WorkspaceSessionProviderProps,
) {
  const {
    sessionId,
    workspaceId,
    workspaceCwd,
    sessionContext,
    lockWorkspaceCwd,
    chromeTheme,
    chromeLanguage,
    webShellProps: appProps,
  } = props;
  const webShellProps = withChrome(appProps, chromeTheme, chromeLanguage);
  const onSessionIdChange = appProps.onSessionIdChange;
  const attachedStandaloneSessionIdRef = useRef<string | undefined>(undefined);
  // Keep an initially-needed standalone gate mounted so later context switches
  // preserve the provider and App subtree it resolved.
  const standaloneGateActiveRef = useRef(sessionContext?.kind === 'standalone');
  const handleSessionIdChange = useCallback<
    NonNullable<WebShellProps['onSessionIdChange']>
  >(
    (nextSessionId, nextWorkspaceId, nextWorkspaceCwd, nextSessionContext) => {
      attachedStandaloneSessionIdRef.current =
        nextSessionContext?.kind === 'standalone' ? nextSessionId : undefined;
      if (nextSessionContext) {
        onSessionIdChange?.(
          nextSessionId,
          nextWorkspaceId,
          nextWorkspaceCwd,
          nextSessionContext,
        );
      } else {
        onSessionIdChange?.(nextSessionId, nextWorkspaceId, nextWorkspaceCwd);
      }
    },
    [onSessionIdChange],
  );
  if (
    sessionContext?.kind !== 'standalone' ||
    (attachedStandaloneSessionIdRef.current !== undefined &&
      attachedStandaloneSessionIdRef.current !== sessionId)
  ) {
    attachedStandaloneSessionIdRef.current = undefined;
  }
  if (
    sessionContext?.kind === 'standalone' &&
    attachedStandaloneSessionIdRef.current !== sessionId
  ) {
    standaloneGateActiveRef.current = true;
  }
  const resolvedLanguage = surfaceLanguage(webShellProps.language);
  const t = useTranslator(resolvedLanguage);
  const contextConflictsWithWorkspace =
    sessionContext?.kind !== undefined &&
    sessionContext.kind !== 'workspace' &&
    Boolean(lockWorkspaceCwd || workspaceCwd || workspaceId);

  if (contextConflictsWithWorkspace) {
    return (
      <WorkspaceUnavailableState
        title={t('session.loadFailed')}
        description={t('session.contextConflict')}
        theme={surfaceTheme(webShellProps.theme)}
        language={resolvedLanguage}
        icon={<WifiOffIcon />}
      />
    );
  }

  const routedProps = {
    ...props,
    webShellProps: {
      ...appProps,
      onSessionIdChange: onSessionIdChange ? handleSessionIdChange : undefined,
    },
  };

  if (standaloneGateActiveRef.current) {
    return (
      <StandaloneSessionGate
        {...routedProps}
        attachedSessionId={attachedStandaloneSessionIdRef.current}
      />
    );
  }

  return <WorkspaceSessionProviderWorkspace {...routedProps} />;
}

function WorkspaceSessionProviderWorkspace({
  viewHidden,
  sessionId,
  workspaceId,
  workspaceCwd,
  sessionContext,
  sessionAdapter,
  lockWorkspaceCwd,
  clientId,
  restartSseOnPrompt,
  historyPageSize = WEB_SHELL_HISTORY_PAGE_SIZE,
  chromeTheme,
  chromeLanguage,
  webShellProps: appProps,
}: WorkspaceSessionProviderProps) {
  const navigation = useWebShellNavigation();
  const webShellProps = withChrome(appProps, chromeTheme, chromeLanguage);
  const workspace = useWorkspace();
  const availability = useDaemonAvailabilityController();
  const workspaceActions = useWorkspaceActions();
  const [usePrimaryNewSession, setUsePrimaryNewSession] = useState(false);
  const [registeredWorkspace, setRegisteredWorkspace] = useState<{
    requestedCwd: string;
    workspace: DaemonWorkspaceCapability;
  }>();
  const [registrationErrorCwd, setRegistrationErrorCwd] = useState<string>();
  const registrationRef = useRef<
    | {
        cwd: string;
        promise: Promise<DaemonWorkspaceCapability>;
      }
    | undefined
  >(undefined);
  useEffect(
    () => setUsePrimaryNewSession(false),
    [sessionContext, sessionId, lockWorkspaceCwd, workspaceCwd, workspaceId],
  );
  const effectiveSessionId = usePrimaryNewSession ? undefined : sessionId;
  const effectiveWorkspaceCwd = usePrimaryNewSession
    ? undefined
    : (lockWorkspaceCwd ??
      workspaceCwd ??
      (sessionContext?.kind === 'workspace' ? sessionContext.cwd : undefined));
  const effectiveWorkspaceId = effectiveWorkspaceCwd ? undefined : workspaceId;
  const pathWorkspace = useMemo(() => {
    const listedWorkspace = workspace.capabilities?.workspaces?.find(
      (entry) => entry.cwd === effectiveWorkspaceCwd,
    );
    if (listedWorkspace) return listedWorkspace;
    if (
      effectiveWorkspaceCwd &&
      effectiveWorkspaceCwd === workspace.capabilities?.workspaceCwd
    ) {
      return {
        id: 'primary',
        cwd: effectiveWorkspaceCwd,
        primary: true,
        trusted: true,
      };
    }
    return undefined;
  }, [
    effectiveWorkspaceCwd,
    workspace.capabilities?.workspaceCwd,
    workspace.capabilities?.workspaces,
  ]);
  const registeredLockedWorkspace =
    lockWorkspaceCwd && registeredWorkspace?.requestedCwd === lockWorkspaceCwd
      ? registeredWorkspace.workspace
      : undefined;
  const targetWorkspace = effectiveWorkspaceCwd
    ? (pathWorkspace ?? registeredLockedWorkspace)
    : workspace.capabilities?.workspaces?.find(
        (entry) => entry.id === effectiveWorkspaceId,
      );
  const resolvedLanguage = surfaceLanguage(webShellProps.language);
  const resolvedDir = languageDirection(resolvedLanguage);
  const t = useTranslator(resolvedLanguage);

  useEffect(() => {
    if (!lockWorkspaceCwd || !workspace.capabilities || pathWorkspace) return;
    if (registeredWorkspace?.requestedCwd === lockWorkspaceCwd) return;
    if (registrationErrorCwd === lockWorkspaceCwd) return;

    if (registrationRef.current?.cwd !== lockWorkspaceCwd) {
      registrationRef.current = {
        cwd: lockWorkspaceCwd,
        promise: workspaceActions
          .addWorkspace(lockWorkspaceCwd, { persist: true })
          .then((result) => {
            if (result.persisted !== true) {
              throw new Error('Workspace registration was not persisted');
            }
            return result;
          }),
      };
    }

    let cancelled = false;
    void registrationRef.current.promise
      .then(async (result) => {
        if (cancelled) return;
        setRegisteredWorkspace({
          requestedCwd: lockWorkspaceCwd,
          workspace: result,
        });
        setRegistrationErrorCwd(undefined);
        try {
          await workspace.refreshCapabilities?.();
        } catch {
          // Registration succeeded; a later capabilities refresh can reconcile.
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRegistrationErrorCwd(lockWorkspaceCwd);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    pathWorkspace,
    registeredWorkspace,
    registrationErrorCwd,
    workspace,
    workspace.capabilities,
    workspace.refreshCapabilities,
    workspaceActions,
    lockWorkspaceCwd,
  ]);

  // Managed 的工作区/会话由 managedAgentProvider 经宿主 HTTP provider 提供，不存在 daemon workspace/capabilities；
  // 但这些门禁不能被「宿主注入了 provider」整体关掉——本组件在 App 之上，普通本地会话分支同样经过这里。
  // 因此按 App 的同一份选择规则判定当前渲染的是不是 managed 视图（managed=1，或在默认为 managed home 的
  // 页面且 URL 未写 managed=0）；本地会话目标（chat 页 + 会话 id）永远保留 daemon 门禁。
  const managedProvided =
    appProps.managedAgentProvider !== undefined &&
    managedSelectionFromRoute(
      navigation?.route,
      hasManagedLocalTarget({
        sessionId,
        workspaceId,
        workspaceCwd,
        sessionContext,
      }),
    ).open;
  // Keep an unscoped session mounted when a later refresh fails.
  if (
    !managedProvided &&
    (effectiveWorkspaceCwd ||
      effectiveWorkspaceId ||
      (effectiveSessionId && !workspace.capabilities)) &&
    workspace.status === 'error'
  ) {
    return (
      <WorkspaceUnavailableState
        title={t('workspace.loadFailed')}
        description={
          workspace.error?.message
            ? `${t('workspace.loadFailedDescription')} (${workspace.error.message})`
            : t('workspace.loadFailedDescription')
        }
        actionLabel={t('common.retry')}
        theme={surfaceTheme(webShellProps.theme)}
        language={resolvedLanguage}
        icon={<WifiOffIcon />}
        onAction={() => {
          if (availability && availability.getSnapshot() !== 'available') {
            void availability.check(true);
          } else {
            void workspace.refreshCapabilities?.().catch(() => {});
          }
        }}
      />
    );
  }
  if (
    !managedProvided &&
    (effectiveSessionId || effectiveWorkspaceCwd || effectiveWorkspaceId) &&
    !workspace.capabilities
  ) {
    return (
      <div
        data-web-shell-root
        data-web-shell-chrome
        data-web-shell-shadcn
        lang={resolvedLanguage}
        dir={resolvedDir}
        className={`flex min-h-32 w-full items-center justify-center gap-2 text-sm text-muted-foreground ${surfaceTheme(webShellProps.theme) === 'dark' ? 'dark' : ''}`}
        role="status"
        aria-live="polite"
      >
        <Spinner />
        <span>{t('common.loading')}</span>
      </div>
    );
  }
  if (
    !managedProvided &&
    lockWorkspaceCwd &&
    registrationErrorCwd === lockWorkspaceCwd
  ) {
    return (
      <WorkspaceUnavailableState
        title={t('workspace.loadFailed')}
        description={t('workspace.loadFailedDescription')}
        actionLabel={t('common.retry')}
        theme={surfaceTheme(webShellProps.theme)}
        language={resolvedLanguage}
        icon={<WifiOffIcon />}
        onAction={() => {
          registrationRef.current = undefined;
          setRegistrationErrorCwd(undefined);
        }}
      />
    );
  }
  if (!managedProvided && lockWorkspaceCwd && !targetWorkspace) {
    return (
      <div
        data-web-shell-root
        data-web-shell-chrome
        data-web-shell-shadcn
        lang={resolvedLanguage}
        dir={resolvedDir}
        className={`flex min-h-32 w-full items-center justify-center gap-2 text-sm text-muted-foreground ${surfaceTheme(webShellProps.theme) === 'dark' ? 'dark' : ''}`}
        role="status"
        aria-live="polite"
      >
        <Spinner />
        <span>{t('common.loading')}</span>
      </div>
    );
  }
  // Managed 的工作区由 managedAgentProvider 经宿主 HTTP provider 提供（session.workspace 已 ready），
  // 不存在 daemon targetWorkspace；沿用此门禁会把可用会话误报成「工作区不存在」。
  if (
    !managedProvided &&
    (effectiveWorkspaceCwd || effectiveWorkspaceId) &&
    !targetWorkspace
  ) {
    return (
      <WorkspaceUnavailableState
        title={t('workspace.notFound')}
        description={t('workspace.notFoundDescription')}
        actionLabel={t(
          sessionAdapter?.supportsWorkspace ? 'common.retry' : 'session.new',
        )}
        theme={surfaceTheme(webShellProps.theme)}
        language={resolvedLanguage}
        onAction={() => {
          if (sessionAdapter?.supportsWorkspace) {
            void workspace.refreshCapabilities?.().catch(() => {});
            return;
          }
          navigation?.beginSessionNavigation();
          setUsePrimaryNewSession(true);
          webShellProps.onSessionIdChange?.(undefined, undefined);
        }}
      />
    );
  }

  return (
    <DaemonSessionProvider
      key="main-session"
      sessionId={effectiveSessionId}
      sessionSourceType={webShellProps.sessionSourceType}
      sessionContext={
        usePrimaryNewSession
          ? undefined
          : (sessionContext ??
            (targetWorkspace
              ? { kind: 'workspace', cwd: targetWorkspace.cwd }
              : undefined))
      }
      sessionAdapter={
        !usePrimaryNewSession &&
        (sessionContext?.kind === 'standalone' ||
          (sessionAdapter?.supportsWorkspace &&
            targetWorkspace &&
            (!sessionContext || sessionContext.kind === 'workspace')))
          ? sessionAdapter
          : undefined
      }
      workspaceCwd={
        sessionContext?.kind === 'workspace' || !sessionContext
          ? targetWorkspace?.cwd
          : undefined
      }
      clientId={clientId}
      historyPageSize={historyPageSize}
      subagentTranscriptMode="summary"
      prefetchGitBranch={false}
      prefetchSkills={false}
      maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
      suppressOwnUserEcho
      restartEventStreamOnPrompt={restartSseOnPrompt}
    >
      {!viewHidden && (
        <App
          {...appProps}
          historyPageSize={historyPageSize}
          restartSseOnPrompt={restartSseOnPrompt}
          initialSelectedWorkspaceCwd={
            !lockWorkspaceCwd && targetWorkspace
              ? targetWorkspace.cwd
              : undefined
          }
          lockedWorkspaceCwd={
            lockWorkspaceCwd ? targetWorkspace?.cwd : undefined
          }
          lockedWorkspaceCapability={
            lockWorkspaceCwd ? targetWorkspace : undefined
          }
        />
      )}
    </DaemonSessionProvider>
  );
}

const STANDALONE_LOOKUP_DELAYS_MS = [250, 500, 1000, 2000, 4000, 4000];

type StandaloneResolution =
  | { status: 'loading' }
  | { status: 'ready' }
  | { status: 'archived'; lookup: DaemonStandaloneSessionSummary }
  | { status: 'not-found' }
  | { status: 'still-creating' }
  | { status: 'error'; error: Error };

function StandaloneSessionGate({
  sessionId,
  sessionContext,
  sessionAdapter,
  attachedSessionId,
  chromeTheme,
  chromeLanguage,
  webShellProps: appProps,
  ...workspaceProviderProps
}: WorkspaceSessionProviderProps & {
  attachedSessionId?: string;
}) {
  const navigation = useWebShellNavigation();
  const webShellProps = withChrome(appProps, chromeTheme, chromeLanguage);
  const workspace = useWorkspace();
  const availability = useDaemonAvailabilityController();
  const [attempt, setAttempt] = useState(0);
  const [resolution, setResolution] = useState<StandaloneResolution>(() =>
    sessionId ? { status: 'loading' } : { status: 'ready' },
  );
  const [resolutionSessionId, setResolutionSessionId] = useState(sessionId);
  const resolutionGenerationRef = useRef(0);
  const resolvedLanguage = surfaceLanguage(webShellProps.language);
  const resolvedDir = languageDirection(resolvedLanguage);
  const t = useTranslator(resolvedLanguage);

  const standaloneSupported =
    workspace.capabilities?.features?.includes(
      STANDALONE_SESSIONS_CAPABILITY,
    ) === true;

  // Same selection rule as the render below: a managed view never resolves a
  // daemon standalone session, even on a daemon that advertises the
  // capability — otherwise the discarded resolution still issues lookup
  // ladders in the background.
  const managedProvided =
    appProps.managedAgentProvider !== undefined &&
    managedSelectionFromRoute(
      navigation?.route,
      hasManagedLocalTarget({
        ...workspaceProviderProps,
        sessionId,
        sessionContext,
      }),
    ).open;

  const hasSessionAdapter = sessionAdapter !== undefined;
  useEffect(() => {
    if (
      sessionContext?.kind !== 'standalone' ||
      !standaloneSupported ||
      managedProvided ||
      hasSessionAdapter
    )
      return;
    const generation = resolutionGenerationRef.current + 1;
    resolutionGenerationRef.current = generation;
    setResolutionSessionId(sessionId);
    const resolveSession = async () => {
      if (!sessionId) {
        if (resolutionGenerationRef.current === generation) {
          setResolution({ status: 'ready' });
        }
        return;
      }

      if (attachedSessionId === sessionId) {
        if (resolutionGenerationRef.current === generation) {
          setResolution({ status: 'ready' });
        }
        return;
      }

      if (resolutionGenerationRef.current === generation) {
        setResolution({ status: 'loading' });
      }
      for (let index = 0; ; index += 1) {
        let lookup: DaemonStandaloneSessionLookup;
        try {
          lookup = await workspace.client.getStandaloneSession(sessionId);
        } catch (error) {
          if (resolutionGenerationRef.current !== generation) return;
          if (isStandaloneSessionNotFoundError(error)) {
            setResolution({ status: 'not-found' });
            return;
          }
          setResolution({
            status: 'error',
            error: error instanceof Error ? error : new Error(String(error)),
          });
          return;
        }

        if (resolutionGenerationRef.current !== generation) return;

        if (!('state' in lookup)) {
          setResolution(
            lookup.isArchived
              ? { status: 'archived', lookup }
              : { status: 'ready' },
          );
          return;
        }
        const delay = STANDALONE_LOOKUP_DELAYS_MS[index];
        if (delay === undefined) {
          setResolution({ status: 'still-creating' });
          return;
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, delay));
        if (resolutionGenerationRef.current !== generation) return;
      }
    };
    void resolveSession();
    return () => {
      if (resolutionGenerationRef.current === generation) {
        resolutionGenerationRef.current += 1;
      }
    };
  }, [
    attempt,
    attachedSessionId,
    sessionId,
    sessionContext?.kind,
    standaloneSupported,
    managedProvided,
    hasSessionAdapter,
    workspace.client,
  ]);

  const routedProps: WorkspaceSessionProviderProps = {
    ...workspaceProviderProps,
    sessionId,
    sessionContext,
    sessionAdapter,
    chromeTheme,
    chromeLanguage,
    webShellProps: appProps,
  };
  if (sessionContext?.kind !== 'standalone') {
    return <WorkspaceSessionProviderWorkspace {...routedProps} />;
  }

  const capabilities = workspace.capabilities;
  // 与 workspace 分支同口径：只有 managed 视图才豁免 daemon 门禁，本地会话目标始终保留。
  if (!managedProvided && workspace.status === 'error') {
    return (
      <WorkspaceUnavailableState
        title={t('session.loadFailed')}
        description={t('session.capabilitiesFailed')}
        actionLabel={t('common.retry')}
        theme={surfaceTheme(webShellProps.theme)}
        language={resolvedLanguage}
        icon={<WifiOffIcon />}
        onAction={() => {
          if (availability && availability.getSnapshot() !== 'available') {
            void availability.check(true);
          } else {
            void workspace.refreshCapabilities?.().catch(() => {});
          }
        }}
      />
    );
  }
  if (!managedProvided && !capabilities) {
    return (
      <div
        data-web-shell-root
        data-web-shell-chrome
        data-web-shell-shadcn
        lang={resolvedLanguage}
        dir={resolvedDir}
        className={`flex min-h-32 w-full items-center justify-center gap-2 text-sm text-muted-foreground ${surfaceTheme(webShellProps.theme) === 'dark' ? 'dark' : ''}`}
        role="status"
        aria-live="polite"
      >
        <Spinner />
        <span>{t('common.loading')}</span>
      </div>
    );
  }
  if (!managedProvided && !hasSessionAdapter && !standaloneSupported) {
    return (
      <WorkspaceUnavailableState
        title={t('session.standaloneUnavailable')}
        description={t('session.standaloneUpgradeRequired')}
        theme={surfaceTheme(webShellProps.theme)}
        language={resolvedLanguage}
        icon={<WifiOffIcon />}
      />
    );
  }
  // A managed view carrying a standalone context (a bookmarked
  // `?context=standalone&managed=1` on a host that does not mount
  // ManagedStandaloneApp, or the managed→standalone transition window) never
  // resolves a daemon standalone session: the resolver effect above carries
  // the same `managedProvided` guard, so no lookup ladder runs even on a
  // daemon that advertises the capability. Return before the resolution
  // states so the view renders the managed page instead of stranding on
  // "Resolving session…".
  if (managedProvided) {
    return <WorkspaceSessionProviderWorkspace {...routedProps} />;
  }
  if (sessionAdapter || attachedSessionId === sessionId) {
    return <WorkspaceSessionProviderWorkspace {...routedProps} />;
  }
  if (resolutionSessionId !== sessionId || resolution.status === 'loading') {
    return (
      <div
        data-web-shell-root
        data-web-shell-chrome
        data-web-shell-shadcn
        lang={resolvedLanguage}
        dir={resolvedDir}
        className={`flex min-h-32 w-full items-center justify-center gap-2 text-sm text-muted-foreground ${surfaceTheme(webShellProps.theme) === 'dark' ? 'dark' : ''}`}
        role="status"
        aria-live="polite"
      >
        <Spinner />
        <span>{t('session.resolving')}</span>
      </div>
    );
  }
  if (resolution.status === 'not-found') {
    return (
      <WorkspaceUnavailableState
        title={t('session.notFound')}
        description={t('session.notFoundDescription')}
        actionLabel={
          webShellProps.onSessionIdChange ? t('session.new') : undefined
        }
        theme={surfaceTheme(webShellProps.theme)}
        language={resolvedLanguage}
        icon={<WifiOffIcon />}
        onAction={
          webShellProps.onSessionIdChange
            ? () => {
                navigation?.beginSessionNavigation();
                webShellProps.onSessionIdChange?.(
                  undefined,
                  undefined,
                  undefined,
                  { kind: 'standalone' },
                );
              }
            : undefined
        }
      />
    );
  }
  if (resolution.status === 'error' || resolution.status === 'still-creating') {
    return (
      <WorkspaceUnavailableState
        title={t('session.loadFailed')}
        description={
          resolution.status === 'still-creating'
            ? t('session.stillCreating')
            : resolution.error.message
        }
        actionLabel={t('common.retry')}
        theme={surfaceTheme(webShellProps.theme)}
        language={resolvedLanguage}
        icon={<WifiOffIcon />}
        onAction={() => setAttempt((current) => current + 1)}
      />
    );
  }
  if (resolution.status === 'archived') {
    return (
      <WorkspaceUnavailableState
        title={t('session.archived')}
        description={t('session.archivedDescription')}
        actionLabel={t('session.unarchive')}
        theme={surfaceTheme(webShellProps.theme)}
        language={resolvedLanguage}
        onAction={() => {
          const requestedSessionId = sessionId!;
          const normalizedSessionId = requestedSessionId.toLowerCase();
          const generation = resolutionGenerationRef.current;
          void workspace.client
            .unarchiveStandaloneSessions([requestedSessionId])
            .then((result) => {
              if (resolutionGenerationRef.current !== generation) return;
              if (
                result.unarchived.includes(normalizedSessionId) ||
                result.alreadyActive.includes(normalizedSessionId)
              ) {
                unmarkSessionCatalogArchived(workspace.client, [
                  normalizedSessionId,
                ]);
                setResolution({ status: 'ready' });
                return;
              }
              if (result.notFound?.includes(normalizedSessionId)) {
                setResolution({ status: 'not-found' });
                return;
              }
              const failure = result.errors.find(
                (entry) => entry.sessionId === normalizedSessionId,
              );
              throw new Error(failure?.message ?? t('session.unarchiveFailed'));
            })
            .catch((error: unknown) => {
              if (resolutionGenerationRef.current !== generation) return;
              setResolution({
                status: 'error',
                error:
                  error instanceof Error ? error : new Error(String(error)),
              });
            });
        }}
      />
    );
  }

  return <WorkspaceSessionProviderWorkspace {...routedProps} />;
}
