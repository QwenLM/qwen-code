import type { DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import { CircleAlertIcon, XIcon } from 'lucide-react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  ManagedAgentProvider,
  ManagedModelPreset,
} from './components/managed/managed-agent-provider';
import {
  createJavaManagedAgentProvider,
  type JavaManagedAgentProviderOptions,
} from './components/managed/java-managed-agent-provider';
import { ManagedAgentWebShell } from './components/LazyPages';
import { bindManagedBootProvider } from './daemon/managed-send-binding';
import type { WorkerGatewayRequester } from './components/managed/compute-nodes/worker-gateway-client';
import { LocalWorkersContext } from './components/managed/LocalWorkersPage';
import { ManagedLocalOpsCard } from './components/managed/ManagedLocalOpsCard';
import { managedModelKey } from './components/managed/use-managed-creation-model';
import {
  ManagedGatewayContext,
  ManagedGatewayDraftContext,
  ManagedLocalOpsContext,
  ManagedLocalUpdateContext,
  ManagedSettingsContext,
} from './components/managed/ManagedStandaloneSidebar';
import { DaemonAuditPanel } from './components/dialogs/DaemonAuditPanel';
import { DaemonUpdateStatusRow } from './components/dialogs/DaemonUpdateStatusRow';
import {
  MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS,
  UpdateControl,
} from './components/sidebar/UpdateControl';
import { Button } from './components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from './components/ui/popover';
import {
  ImageProxyContext,
  type ImageProxyConfig,
} from './components/messages/image-proxy-auth';
import { RootErrorFallback } from './components/RootErrorFallback';
import { ErrorBoundary } from './components/ErrorBoundary';
import { hasReloadSurvivableDaemonToken } from './config/daemon';
import { StandaloneContext } from './config/standalone';
import { FontScaleProvider } from './typography/font-scale-context';
import {
  useTranslator,
  useI18n,
  languageDirection,
  type WebShellLanguage,
} from './i18n';
import {
  BrowserAppearanceContext,
  useBrowserAppearance,
} from './themes/useBrowserAppearance';
import { paintDocument } from './themes/browser-theme';
import { useCareMode } from './care-mode';
import { Spinner } from './components/ui/spinner';
import { isDesktopShell } from './utils/externalOpen';
import { buildSessionPathname, parseSessionId } from './utils/sessionPath';
import { hasManagedAppMarker } from './utils/managed-app-marker';
import { LANGUAGE_STORAGE_KEY } from './utils/language-storage';

export { hasManagedAppMarker };

interface ManagedLocalUpdateClient {
  daemonUpdateStatus: (refresh?: boolean) => Promise<DaemonUpdateStatus>;
  prepareDaemonUpdate: (options?: {
    adoptRuntime: true;
  }) => Promise<DaemonUpdateStatus>;
  restartDaemonForUpdate: () => Promise<DaemonUpdateStatus>;
}

function createManagedLocalUpdateClient(
  request: (requestPath: string, init?: RequestInit) => Promise<Response>,
): ManagedLocalUpdateClient {
  const json = async (
    requestPath: string,
    init?: RequestInit,
  ): Promise<DaemonUpdateStatus> => {
    const response = await request(requestPath, init);
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const body = (await response.json()) as {
          error?: unknown;
          message?: unknown;
        };
        if (typeof body.error === 'string' && body.error.trim()) {
          message = body.error.trim();
        } else if (typeof body.message === 'string' && body.message.trim()) {
          message = body.message.trim();
        }
      } catch {
        // Keep the HTTP status message when the error body is not JSON.
      }
      throw new Error(message);
    }
    return (await response.json()) as DaemonUpdateStatus;
  };
  return {
    daemonUpdateStatus: (refresh = false) =>
      json(`/daemon/update${refresh ? '?refresh=true' : ''}`),
    prepareDaemonUpdate: (options) =>
      json('/daemon/update/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options ?? {}),
      }),
    restartDaemonForUpdate: () =>
      json('/daemon/update/restart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
  };
}

function ManagedLocalUpdateSlot({
  client,
  collapsed,
  refreshTrigger,
  registerErrorClear,
}: {
  client: ManagedLocalUpdateClient;
  collapsed: boolean;
  refreshTrigger: number;
  registerErrorClear?: (clear: (() => void) | null) => void;
}) {
  const { t } = useI18n();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setErrorMessage(null);
  }, [client]);
  useEffect(() => {
    registerErrorClear?.(() => setErrorMessage(null));
    return () => registerErrorClear?.(null);
  }, [registerErrorClear]);
  const dismissError = useCallback(() => {
    const anchor =
      slotRef.current?.querySelector<HTMLElement>('[data-web-shell-update]') ??
      document.querySelector<HTMLElement>('[data-web-shell-sidebar-collapse]');
    anchor?.focus();
    setErrorMessage(null);
  }, []);
  const slotClient = useMemo<ManagedLocalUpdateClient>(
    () => ({
      daemonUpdateStatus: async (refresh) => {
        const result = await client.daemonUpdateStatus(refresh);
        if (refresh && result.state !== 'error') setErrorMessage(null);
        return result;
      },
      prepareDaemonUpdate: (options) => {
        setErrorMessage(null);
        return client.prepareDaemonUpdate(options);
      },
      restartDaemonForUpdate: () => {
        setErrorMessage(null);
        return client.restartDaemonForUpdate();
      },
    }),
    [client],
  );
  const handleError = useCallback((error: unknown, fallback: string) => {
    const message =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : fallback;
    setErrorMessage(message);
  }, []);
  return (
    <div
      ref={slotRef}
      className={
        collapsed
          ? 'flex flex-col items-center gap-1 pt-1 empty:hidden'
          : 'flex flex-col items-start gap-1 pt-2 empty:hidden'
      }
      data-managed-local-update-slot="true"
    >
      <UpdateControl
        client={slotClient}
        collapsed={collapsed}
        currentVersion=""
        onError={handleError}
        restartUnreachableCapMs={MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS}
        refreshTrigger={refreshTrigger}
      />
      {errorMessage &&
        (collapsed ? (
          <>
            <span role="alert" className="sr-only">
              {errorMessage}
            </span>
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-8 p-0 text-destructive"
                  title={errorMessage}
                  aria-label={errorMessage}
                  data-managed-local-update-error="true"
                >
                  <CircleAlertIcon size={14} aria-hidden="true" />
                </Button>
              </PopoverTrigger>
              <PopoverContent side="right" align="end" className="w-72">
                <div className="flex items-start justify-between gap-2 text-xs text-destructive">
                  <span className="min-w-0 break-words">{errorMessage}</span>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-5 shrink-0 p-0"
                    aria-label={t('common.close')}
                    title={t('common.close')}
                    onClick={dismissError}
                  >
                    <XIcon size={12} aria-hidden="true" />
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </>
        ) : (
          <div
            role="alert"
            className="flex w-full items-start justify-between gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive"
            data-managed-local-update-error="true"
          >
            <span className="min-w-0 break-words">{errorMessage}</span>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-4 shrink-0 p-0 text-destructive"
              aria-label={t('common.close')}
              title={t('common.close')}
              onClick={dismissError}
            >
              <XIcon size={12} aria-hidden="true" />
            </Button>
          </div>
        ))}
    </div>
  );
}

export function ManagedStandaloneApp({
  daemonToken,
  language = 'en',
  children,
}: {
  daemonToken?: string;
  language?: WebShellLanguage;
  children: (
    provider: ManagedAgentProvider,
    enableDeploymentUpgrade: boolean,
  ) => ReactNode;
}) {
  const [attempt, setAttempt] = useState(0);
  const [updateRefreshTrigger, setUpdateRefreshTrigger] = useState(0);
  const clearUpdateSlotErrorRef = useRef<() => void>(() => {});
  const registerErrorClear = useCallback((clear: (() => void) | null) => {
    clearUpdateSlotErrorRef.current = clear ?? (() => {});
  }, []);
  const [state, setState] = useState<{
    provider?: ManagedAgentProvider;
    gatewayOptions?: JavaManagedAgentProviderOptions;
    localOpsAvailable?: boolean;
    localUpdateAvailable?: boolean;
    enableDeploymentUpgrade?: boolean;
    error?: Error;
  }>({});
  const localOpsRequest = useCallback(
    (requestPath: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (daemonToken && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${daemonToken}`);
      }
      return fetch(`${window.location.origin}${requestPath}`, {
        ...init,
        headers,
        cache: 'no-store',
        redirect: 'error',
      });
    },
    [daemonToken],
  );
  const localUpdateClient = useMemo(
    () => createManagedLocalUpdateClient(localOpsRequest),
    [localOpsRequest],
  );
  const localOpsUpdateClient = useMemo(
    () => ({
      daemonUpdateStatus: async (refresh?: boolean) => {
        const result = await localUpdateClient.daemonUpdateStatus(refresh);
        if (refresh) {
          if (result.state !== 'error') {
            clearUpdateSlotErrorRef.current();
          }
          setUpdateRefreshTrigger((value) => value + 1);
        }
        return result;
      },
      prepareDaemonUpdate: async (options?: { adoptRuntime: true }) => {
        const result = await localUpdateClient.prepareDaemonUpdate(options);
        clearUpdateSlotErrorRef.current();
        setUpdateRefreshTrigger((value) => value + 1);
        return result;
      },
    }),
    [localUpdateClient],
  );
  const localUpdateEnabled =
    state.localUpdateAvailable === true && !isDesktopShell();
  const renderLocalOps = useCallback(
    () => (
      <>
        <ManagedLocalOpsCard
          request={localOpsRequest}
          standalone
          updateSlot={
            localUpdateEnabled ? (
              <DaemonUpdateStatusRow client={localOpsUpdateClient} />
            ) : undefined
          }
        />
        <DaemonAuditPanel
          baseUrl={window.location.origin}
          request={localOpsRequest}
        />
      </>
    ),
    [localOpsRequest, localOpsUpdateClient, localUpdateEnabled],
  );
  const renderLocalUpdate = useCallback(
    ({ collapsed }: { collapsed: boolean }) => (
      <ManagedLocalUpdateSlot
        client={localUpdateClient}
        collapsed={collapsed}
        refreshTrigger={updateRefreshTrigger}
        registerErrorClear={registerErrorClear}
      />
    ),
    [localUpdateClient, updateRefreshTrigger, registerErrorClear],
  );
  const gatewayImageProxyConfig = useMemo<ImageProxyConfig>(
    () => ({
      baseUrl: window.location.origin,
      token: daemonToken,
    }),
    [daemonToken],
  );
  useEffect(() => {
    const controller = new AbortController();
    setState({});
    void fetch(`${window.location.origin}/managed/boot`, {
      headers: daemonToken ? { Authorization: `Bearer ${daemonToken}` } : {},
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok)
          throw new Error('Managed application is unavailable.');
        const boot: unknown = await response.json();
        if (
          typeof boot !== 'object' ||
          boot === null ||
          !('mode' in boot) ||
          boot.mode !== 'managed' ||
          !('productScope' in boot) ||
          typeof boot.productScope !== 'string' ||
          !boot.productScope.trim() ||
          !('agentId' in boot) ||
          typeof boot.agentId !== 'string' ||
          !boot.agentId.trim() ||
          !('enableWorkspaceBinding' in boot) ||
          boot.enableWorkspaceBinding !== true ||
          ('managedOnly' in boot && typeof boot.managedOnly !== 'boolean') ||
          ('localOpsAvailable' in boot &&
            typeof boot.localOpsAvailable !== 'boolean') ||
          ('localTelemetryAvailable' in boot &&
            typeof boot.localTelemetryAvailable !== 'boolean') ||
          ('localUpdateAvailable' in boot &&
            typeof boot.localUpdateAvailable !== 'boolean')
        ) {
          throw new Error('Managed application returned invalid boot options.');
        }
        const rawPresets = 'modelPresets' in boot ? boot.modelPresets : [];
        if (
          !Array.isArray(rawPresets) ||
          rawPresets.some(
            (item: unknown) =>
              typeof item !== 'object' ||
              item === null ||
              !('agentId' in item) ||
              typeof item.agentId !== 'string' ||
              !item.agentId.trim() ||
              ('modelId' in item &&
                (typeof item.modelId !== 'string' || !item.modelId.trim())) ||
              !('label' in item) ||
              typeof item.label !== 'string' ||
              !item.label.trim(),
          ) ||
          new Set((rawPresets as ManagedModelPreset[]).map(managedModelKey))
            .size !== rawPresets.length
        ) {
          throw new Error(
            'Managed application returned invalid model presets.',
          );
        }
        const modelPresets = rawPresets as ManagedModelPreset[];
        if (!controller.signal.aborted) {
          const options: JavaManagedAgentProviderOptions = {
            baseUrl: window.location.origin,
            productScope: boot.productScope,
            agentId: boot.agentId,
            enableWorkspaceBinding: true,
            discoverWorkspaceGit: true,
            ...('localTelemetryAvailable' in boot &&
            boot.localTelemetryAvailable === true
              ? { enableLocalTelemetry: true }
              : {}),
            modelPresets,
            getHeaders: (): HeadersInit =>
              daemonToken ? { Authorization: `Bearer ${daemonToken}` } : {},
          };
          const url = new URL(window.location.href);
          if (url.searchParams.get('managed') === '1') {
            // Managed restoration must not restore a stale Local route or history target.
            if (parseSessionId(url.pathname) !== undefined) {
              url.pathname = buildSessionPathname(url.pathname, undefined);
            }
            url.searchParams.delete('workspace');
            url.searchParams.delete('context');
            window.history.replaceState(null, '', url);
          }
          const provider =
            'managedOnly' in boot && boot.managedOnly
              ? undefined
              : createJavaManagedAgentProvider(options);
          if (provider && 'managedSubSessionBinding' in boot) {
            bindManagedBootProvider(provider, boot.managedSubSessionBinding);
          }
          setState({
            enableDeploymentUpgrade:
              'enableDeploymentUpgrade' in boot &&
              boot.enableDeploymentUpgrade === true,
            localOpsAvailable:
              'localOpsAvailable' in boot && boot.localOpsAvailable === true,
            localUpdateAvailable:
              'localUpdateAvailable' in boot &&
              boot.localUpdateAvailable === true,
            ...(provider ? { provider } : { gatewayOptions: options }),
          });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      });
    return () => controller.abort();
  }, [daemonToken, attempt]);

  if (state.error) {
    return (
      <RootErrorFallback
        error={state.error}
        language={language}
        onRetry={() => setAttempt((value) => value + 1)}
      />
    );
  }
  if (state.gatewayOptions) {
    return (
      <FontScaleProvider standalone>
        {/* ManagedAgentWebShell mounts its own provider; without this marker
            standalone resolves false and a stored `system` preference would
            silently stay at 100%. */}
        <StandaloneContext.Provider value>
          <ManagedGatewayContext.Provider value>
            <ManagedLocalOpsContext.Provider
              value={state.localOpsAvailable ? renderLocalOps : undefined}
            >
              <ManagedLocalUpdateContext.Provider
                value={localUpdateEnabled ? renderLocalUpdate : undefined}
              >
                <ImageProxyContext.Provider value={gatewayImageProxyConfig}>
                  <LocalWorkersContext.Provider
                    value={
                      state.localOpsAvailable ? localOpsRequest : undefined
                    }
                  >
                    <ManagedGatewaySurface
                      options={state.gatewayOptions}
                      enableDeploymentUpgrade={state.enableDeploymentUpgrade}
                      language={language}
                      canReload={
                        !daemonToken || hasReloadSurvivableDaemonToken()
                      }
                      personalWorkerRequester={
                        state.localOpsAvailable ? localOpsRequest : undefined
                      }
                    />
                  </LocalWorkersContext.Provider>
                </ImageProxyContext.Provider>
              </ManagedLocalUpdateContext.Provider>
            </ManagedLocalOpsContext.Provider>
          </ManagedGatewayContext.Provider>
        </StandaloneContext.Provider>
      </FontScaleProvider>
    );
  }
  if (!state.provider) {
    return (
      <div
        role="status"
        style={{ padding: '2rem' }}
        lang={language}
        dir={language === 'ar' ? 'rtl' : 'ltr'}
      >
        {language === 'zh-TW'
          ? '正在連線…'
          : language === 'zh-CN'
            ? '正在连接…'
            : language === 'ru'
              ? 'Подключение…'
              : language === 'ar'
                ? 'جارٍ الاتصال…'
                : language === 'ja'
                  ? '接続中…'
                  : 'Connecting…'}
      </div>
    );
  }
  return (
    <FontScaleProvider standalone>
      <LocalWorkersContext.Provider
        value={state.localOpsAvailable ? localOpsRequest : undefined}
      >
        {children(state.provider, state.enableDeploymentUpgrade === true)}
      </LocalWorkersContext.Provider>
    </FontScaleProvider>
  );
}

function gatewaySelection() {
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get('managedSession') || undefined;
  return {
    sessionId,
    workspaceId: sessionId
      ? undefined
      : params.get('managedDraftWorkspace') || undefined,
  };
}

function ManagedGatewaySurface({
  options,
  enableDeploymentUpgrade,
  language,
  canReload,
  personalWorkerRequester,
}: {
  options: JavaManagedAgentProviderOptions;
  enableDeploymentUpgrade?: boolean;
  language: WebShellLanguage;
  canReload: boolean;
  personalWorkerRequester?: WorkerGatewayRequester;
}) {
  const [selection, setSelection] = useState(gatewaySelection);
  const [ManagedSettingsComponent, setManagedSettingsComponent] = useState(() =>
    lazy(() => import('./components/managed/ManagedStandaloneSettings')),
  );
  const provider = useMemo(
    () => createJavaManagedAgentProvider(options),
    [options],
  );
  const browser = useBrowserAppearance();
  useEffect(() => {
    const url = new URL(window.location.href);
    const before = url.search;
    url.searchParams.delete('theme');
    url.searchParams.delete('language');
    url.searchParams.delete('lang');
    if (url.search !== before) {
      window.history.replaceState(window.history.state, '', url);
    }
  }, []);
  const { enabled: careMode } = useCareMode();
  const [chosenLanguage, setChosenLanguage] = useState<WebShellLanguage>();
  const activeLanguage = chosenLanguage ?? language;
  const t = useTranslator(activeLanguage);
  const guardedWorkspaceRef = useRef<string | null>(null);
  const requestDraft = useCallback((workspaceId?: string) => {
    const retained = guardedWorkspaceRef.current;
    if (!retained) return false;
    // A history traversal changes location before popstate. Keep reload on
    // the current workspace until the directory switch is accepted.
    const url = new URL(window.location.href);
    if (url.searchParams.get('managedDraftWorkspace') !== retained) {
      url.searchParams.set('managedDraftWorkspace', retained);
      window.history.replaceState(window.history.state, '', url);
    }
    setSelection({
      sessionId: undefined,
      workspaceId: workspaceId ?? retained,
    });
    return true;
  }, []);
  useLayoutEffect(() => {
    paintDocument(browser.theme, browser.appearance, careMode);
  }, [browser.theme, browser.appearance, careMode]);
  useEffect(() => {
    document.documentElement.lang = activeLanguage;
    document.documentElement.dir = languageDirection(activeLanguage);
  }, [activeLanguage]);
  useEffect(() => {
    const restore = () => {
      const next = gatewaySelection();
      if (!next.sessionId && requestDraft(next.workspaceId)) return;
      setSelection(next);
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [requestDraft]);
  const navigate = useCallback((sessionId?: string, workspaceId?: string) => {
    // Keep cancels an in-memory request even when the URL is unchanged.
    setSelection({ sessionId, workspaceId });
    const url = new URL(window.location.href);
    const params = url.searchParams;
    const untargeted =
      !params.has('managedSession') && !params.has('managedDraftWorkspace');
    params.set('managed', '1');
    if (sessionId) params.set('managedSession', sessionId);
    else params.delete('managedSession');
    if (workspaceId) params.set('managedDraftWorkspace', workspaceId);
    else params.delete('managedDraftWorkspace');
    if (url.href === window.location.href) return;
    if (workspaceId && untargeted) window.history.replaceState(null, '', url);
    else window.history.pushState(null, '', url);
  }, []);
  const draft = useMemo(
    () => ({
      workspaceId: selection.workspaceId,
      guardedWorkspaceRef,
      selectWorkspace: (id: string) => {
        if (!requestDraft(id)) navigate(undefined, id);
      },
      confirmWorkspace: (id: string) => navigate(undefined, id),
    }),
    [selection.workspaceId, requestDraft, navigate],
  );
  return (
    <ManagedGatewayDraftContext.Provider value={draft}>
      <BrowserAppearanceContext.Provider value={browser}>
        <ManagedSettingsContext.Provider
          value={
            <ErrorBoundary
              label="managed-settings"
              fallback={(_error, reset) => (
                <div role="alert" className="space-y-2 p-4 text-sm">
                  <p>
                    {t(
                      canReload
                        ? 'managed.settingsLoadFailed'
                        : 'managed.settingsLoadFailedRetry',
                    )}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      if (!canReload) {
                        setManagedSettingsComponent(() =>
                          lazy(
                            () =>
                              import(
                                './components/managed/ManagedStandaloneSettings'
                              ),
                          ),
                        );
                        reset();
                        return;
                      }
                      const url = new URL(window.location.href);
                      if (browser.mode && browser.mode !== 'system')
                        url.searchParams.set('theme', browser.theme);
                      url.searchParams.set('language', activeLanguage);
                      window.history.replaceState(
                        window.history.state,
                        '',
                        url,
                      );
                      window.location.reload();
                    }}
                  >
                    {canReload ? t('managed.refresh') : t('common.retry')}
                  </Button>
                </div>
              )}
            >
              <Suspense fallback={<Spinner className="m-4" />}>
                <ManagedSettingsComponent
                  provider={provider}
                  onLanguageChange={(next) => {
                    setChosenLanguage(next);
                    try {
                      window.localStorage.setItem(LANGUAGE_STORAGE_KEY, next);
                    } catch {
                      // The active page still uses the chosen language without storage.
                    }
                  }}
                />
              </Suspense>
            </ErrorBoundary>
          }
        >
          <ManagedAgentWebShell
            {...options}
            managedAgentProvider={provider}
            theme={browser.theme}
            themePresets={browser.appearance}
            enableDeploymentUpgrade={enableDeploymentUpgrade}
            language={activeLanguage}
            personalWorkerRequester={personalWorkerRequester}
            sessionId={selection.sessionId}
            onSessionChange={navigate}
            style={{ height: '100dvh' }}
          />
        </ManagedSettingsContext.Provider>
      </BrowserAppearanceContext.Provider>
    </ManagedGatewayDraftContext.Provider>
  );
}
