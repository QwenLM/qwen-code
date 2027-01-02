// Load resets before any component can import CSS modules.
import './styles/globals.css';
import React from 'react';
import { ServerIcon } from 'lucide-react';
import {
  LocalWorkersContext,
  LocalWorkersPage,
  workerLabels,
} from './components/managed/LocalWorkersPage';
import { isDesktopShell } from './utils/externalOpen';
import { restoreDesktopUiPreferences } from './config/desktop-ui-preferences';
import { scheduleServiceWorkerRegistration } from './pwa-registration.js';
import { PromptLinkContext, StandaloneContext } from './config/standalone';
import {
  listenForPromptLinks,
  type ParsedPromptLink,
  takePromptLink,
} from './utils/prompt-link';
import {
  ALL_CHAT_HEADER_ITEMS,
  type WebShellChatHeaderItem,
} from './customization';
import { WorkspaceHostsEnabled } from './config/workspace-hosts';
import { isKnownDaemonTarget } from './config/daemon';
import { isRemoteConnectionKnown } from './config/remote-connections';
import { exchangePairingCode } from './config/pairing';
import ReactDOM from 'react-dom/client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DaemonWorkspaceProvider } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  DaemonTargetProvider,
  useDaemonTarget,
  useFanoutUrlSync,
} from './config/daemon-target';
import { BrowserTurnNotifications } from './browser-turn-notifications';
import { ErrorBoundary } from './components/ErrorBoundary';
import { createJavaManagedAgentProvider } from './components/managed/java-managed-agent-provider';
import { managedDevelopmentOptions } from './components/managed/managed-development-options';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';
import { StandaloneAuth } from './components/StandaloneAuth';
import {
  hasManagedAppMarker,
  ManagedStandaloneApp,
} from './ManagedStandaloneApp';
import { RootErrorFallback } from './components/RootErrorFallback';
import { WorkspaceSessionProvider } from './components/WorkspaceSessionProvider';
import {
  ImageProxyContext,
  type ImageProxyConfig,
} from './components/messages/image-proxy-auth';
import {
  getDaemonBaseUrl,
  getDaemonToken,
  getTeamSetupToken,
  hasReloadSurvivableDaemonToken,
  persistTeamSetupToken,
  readTokenFromLocation,
  removeDaemonTokenFromUrl,
  waitForDaemonTokenMessage,
} from './config/daemon';
import {
  browserLanguage,
  languageDirection,
  loadLanguage,
  normalizeLanguage,
  type WebShellLanguage,
} from './i18n';
import { useCareMode } from './care-mode/useCareMode';
import {
  BrowserAppearanceContext,
  useBrowserAppearance,
} from './themes/useBrowserAppearance';
import {
  paintDocument,
  readMode,
  resolveMode,
  readAppearance,
} from './themes/browser-theme';
import { DEFAULT_BRAND_NAME, type WebShellResolvedBrand } from './brandContext';
import { inferStandaloneBasePath } from './utils/sessionPath';
import {
  DEFAULT_PRIMARY_NAV_ITEMS,
  resolveDefaultFooterItems,
} from './components/sidebar/WebShellSidebar';

import 'katex/dist/katex.min.css';
import './styles/standalone.css';

const MANAGED_APP = hasManagedAppMarker();
const DAEMON_BASE_URL = MANAGED_APP ? '' : getDaemonBaseUrl();
const REQUESTED_DAEMON_TARGET =
  (!MANAGED_APP && new URLSearchParams(window.location.search).get('daemon')) ||
  '';
const INVALID_DAEMON_TARGET =
  Boolean(REQUESTED_DAEMON_TARGET) && !DAEMON_BASE_URL;
// A `?daemon=` link can name any origin; one this browser has never connected
// to is shown for confirmation instead of being probed on load.
const UNCONFIRMED_DAEMON_TARGET =
  Boolean(DAEMON_BASE_URL) &&
  !isKnownDaemonTarget(DAEMON_BASE_URL) &&
  !isRemoteConnectionKnown(DAEMON_BASE_URL);

const STANDALONE_COMPOSER_TOOLBAR_ADDITIONS = ['addMenu', 'plan'] as const;

const LANGUAGE_STORAGE_KEY = 'qwen-code-web-shell-language';
const BRAND_STORAGE_KEY = 'qwen-code-web-shell-brand';
const MACOS_TITLEBAR_CLASS = 'qwen-code-macos-titlebar';

/**
 * Cached for index.html's pre-paint script so a renamed deployment does not
 * flash the built-in title on every load. Mirrors the browser theme preference.
 */
interface StoredBrand {
  title?: string;
  logo?: string;
}

function webShellDocumentTitle(name?: string): string {
  // Truthiness, not `??`: an empty name means the built-in one, matching
  // useBrandName(), so the tab can never become " Web chat".
  return `${name || DEFAULT_BRAND_NAME} Web chat`;
}

/**
 * Compose the browser tab title: the active session name leads when there is
 * one, followed by the brand title; an untitled or absent session keeps the
 * brand title alone.
 */
function webShellTabTitle(
  brandName: string | undefined,
  sessionName: string | undefined,
): string {
  const brandTitle = webShellDocumentTitle(brandName);
  const session = sessionName?.replace(/\s+/g, ' ').trim();
  return session ? `${session} — ${brandTitle}` : brandTitle;
}

const DEFAULT_DOCUMENT_TITLE = webShellDocumentTitle(undefined);

function storeBrand(brand: WebShellResolvedBrand): void {
  try {
    const title = webShellDocumentTitle(brand.name);
    if (title === DEFAULT_DOCUMENT_TITLE && !brand.logoDataUri) {
      window.localStorage.removeItem(BRAND_STORAGE_KEY);
      return;
    }
    const stored: StoredBrand = { title };
    if (brand.logoDataUri) stored.logo = brand.logoDataUri;
    window.localStorage.setItem(BRAND_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Ignore storage failures in private browsing or locked-down browsers.
  }
}

/**
 * Apply the resolved brand's logo to the favicon and cache the brand for the
 * pre-paint script. The document title is composed by `updateDocumentTitle`
 * from the brand name and the active session name.
 *
 * Only the standalone entry does this: an embedded shell must not hijack its
 * host page's title or favicon. A removed logo cannot be undone here, because
 * the built-in favicon lives in index.html and is not recoverable once
 * overwritten — clearing the cache instead lets the next load restore it.
 */
function applyBrandToDocument(brand: WebShellResolvedBrand): void {
  if (brand.logoDataUri) {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (link) link.href = brand.logoDataUri;
  }
  storeBrand(brand);
}

function hasMacOSOverlayTitlebar(): boolean {
  return (
    (window as Window & { __QWEN_CODE_MACOS_TITLEBAR__?: boolean })
      .__QWEN_CODE_MACOS_TITLEBAR__ === true
  );
}

function readStoredLanguage(): WebShellLanguage | undefined {
  try {
    const raw = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return raw ? normalizeLanguage(raw) : undefined;
  } catch {
    return undefined;
  }
}

function storeLanguage(language: WebShellLanguage): boolean {
  try {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
    return true;
  } catch {
    return false;
  }
}

/**
 * Only an explicit `?language=`/`?lang=` or stored choice counts. Without one,
 * App falls through to the daemon's effective `general.language` setting.
 */
function getInitialLanguage(): WebShellLanguage | undefined {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('language') ?? params.get('lang');
  if (raw) return normalizeLanguage(raw);
  return readStoredLanguage();
}

function getDevelopmentManagedAgentProvider():
  | ManagedAgentProvider
  | undefined {
  if (!import.meta.env.DEV) return undefined;
  const params = new URLSearchParams(window.location.search);
  if (params.get('managedProvider') !== 'java') return undefined;
  return createJavaManagedAgentProvider({
    baseUrl: window.location.origin,
    ...managedDevelopmentOptions(params, {
      VITE_MANAGED_AGENT_ACTOR_ID: import.meta.env[
        'VITE_MANAGED_AGENT_ACTOR_ID'
      ],
      VITE_MANAGED_AGENT_MODEL_PRESETS: import.meta.env[
        'VITE_MANAGED_AGENT_MODEL_PRESETS'
      ],
      VITE_MANAGED_AGENT_WORKSPACE_BINDING: import.meta.env[
        'VITE_MANAGED_AGENT_WORKSPACE_BINDING'
      ],
    }),
  });
}

/**
 * Interactive provider bound to the focused host (#13727): key-remount on a
 * focused-host switch. Cheaper alternatives leak the old host's session
 * context into the new one (a stale workspace cwd renders "workspace not
 * found"); only a remount clears the whole connection surface today.
 * Smooth in-context swapping is multi-provider phase 2 — the controller
 * already rewrites `?daemon=` in place, so this shows a short connecting
 * transition instead of a document flash. The boot token only applies to
 * the boot origin; any other host must authenticate through its own
 * per-origin token.
 */
function FocusedDaemonWorkspaceProvider({
  bootToken,
  children,
}: {
  bootToken?: string;
  children: React.ReactNode;
}) {
  useFanoutUrlSync();
  const { activeOrigin, activeToken } = useDaemonTarget();
  const bootOrigin = DAEMON_BASE_URL || window.location.origin;
  const pageOrigin = window.location.origin;
  const pageOriginToken =
    getDaemonToken(pageOrigin) ??
    (bootOrigin === pageOrigin ? bootToken : undefined);
  const pageImageProxy = useMemo<ImageProxyConfig>(
    () => ({
      baseUrl: pageOrigin,
      token: pageOriginToken,
    }),
    [pageOrigin, pageOriginToken],
  );
  return (
    <ImageProxyContext.Provider value={pageImageProxy}>
      <DaemonWorkspaceProvider
        clientType={isDesktopShell() ? 'desktop' : 'web'}
        key={activeOrigin}
        baseUrl={activeOrigin}
        token={
          activeToken ?? (activeOrigin === bootOrigin ? bootToken : undefined)
        }
      >
        {children}
      </DaemonWorkspaceProvider>
    </ImageProxyContext.Provider>
  );
}

export function StandaloneApp({
  daemonToken,
  managedAgentProvider: providedManagedAgentProvider,
  enableDeploymentUpgrade,
  canForkLocalToManaged,
  initialLanguage,
}: {
  enableDeploymentUpgrade?: boolean;
  canForkLocalToManaged?: boolean;
  daemonToken?: string;
  managedAgentProvider?: ManagedAgentProvider;
  initialLanguage?: WebShellLanguage;
}) {
  const macosOverlayTitlebar = hasMacOSOverlayTitlebar();
  const defaultFooterItems = useMemo(() => resolveDefaultFooterItems(), []);
  const browser = useBrowserAppearance();
  const { enabled: careMode } = useCareMode();
  const { theme, appearance, chooseMode: handleThemeChange } = browser;
  const [language, setLanguage] = useState<WebShellLanguage | undefined>(
    () => initialLanguage ?? getInitialLanguage(),
  );
  const [documentLanguage, setDocumentLanguage] = useState<WebShellLanguage>(
    () => language ?? browserLanguage(),
  );
  const workersAvailable = Boolean(React.useContext(LocalWorkersContext));
  const workerItems = useMemo(
    () =>
      workersAvailable
        ? [
            {
              id: 'local-workers',
              label: workerLabels(documentLanguage).title,
              icon: <ServerIcon aria-hidden="true" />,
              renderContent: ({ close }: { close: () => void }) => (
                <LocalWorkersPage close={close} />
              ),
            },
          ]
        : undefined,
    [documentLanguage, workersAvailable],
  );
  const [navigationBasePath] = useState(() =>
    inferStandaloneBasePath(window.location.pathname),
  );
  const [developmentManagedAgentProvider] = useState(() =>
    providedManagedAgentProvider
      ? undefined
      : getDevelopmentManagedAgentProvider(),
  );
  const managedAgentProvider =
    providedManagedAgentProvider ?? developmentManagedAgentProvider;
  // One-shot ?theme=/?language=/?lang= params are consumed by the useState
  // initializers above; strip them once mounted so a bookmarked URL cannot
  // keep overriding stored preferences on later loads. (The reload retry
  // re-adds the live values, which the next boot consumes and strips again.)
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
  // Keep the <html> theme class and <meta name="theme-color"> in sync with
  // the effective theme so mobile status bars / overscroll backgrounds stay
  // consistent when the user toggles or when ?theme= lands via URL.
  React.useLayoutEffect(() => {
    paintDocument(theme, appearance, careMode);
  }, [theme, appearance, careMode]);
  useEffect(() => {
    const root = document.documentElement;
    root.lang = documentLanguage;
    root.dir = languageDirection(documentLanguage);
  }, [documentLanguage]);

  const handleLanguageChange = useCallback((nextLanguage: WebShellLanguage) => {
    setLanguage(nextLanguage);
    setDocumentLanguage(nextLanguage);
    storeLanguage(nextLanguage);
  }, []);
  const handleLanguageResolved = useCallback(
    (nextLanguage: WebShellLanguage) => {
      setDocumentLanguage(nextLanguage);
    },
    [],
  );
  // The tab title has two live inputs: the daemon-resolved brand name and the
  // active session name, the latter gated by the `ui.showStatusInTitle`
  // setting. Refs keep the latest values so either callback can recompose the
  // title without re-creating handlers or reading stale state.
  const documentTitleRef = useRef<{
    brandName?: string;
    sessionName?: string;
    showStatusInTitle: boolean;
  }>({ showStatusInTitle: true });
  const updateDocumentTitle = useCallback(() => {
    const { brandName, sessionName, showStatusInTitle } =
      documentTitleRef.current;
    document.title = webShellTabTitle(
      brandName,
      showStatusInTitle ? sessionName : undefined,
    );
  }, []);
  const handleBrandResolved = useCallback(
    (brand: WebShellResolvedBrand) => {
      documentTitleRef.current.brandName = brand.name;
      applyBrandToDocument(brand);
      updateDocumentTitle();
    },
    [updateDocumentTitle],
  );
  const handleSessionInfoChange = useCallback(
    (session: { sessionName?: string; showStatusInTitle?: boolean }) => {
      documentTitleRef.current.sessionName = session.sessionName;
      if (session.showStatusInTitle !== undefined) {
        documentTitleRef.current.showStatusInTitle = session.showStatusInTitle;
      }
      updateDocumentTitle();
    },
    [updateDocumentTitle],
  );

  return (
    <ErrorBoundary
      label="web-shell-root"
      fallback={(error, reset) => {
        // A reload rebuilds the module graph — the only recovery for a crash
        // rooted in page-level module state (e.g. a duplicated context module
        // in dev). Reload is only safe when it cannot strand a credential:
        // either no token was resolved at boot (tokenless trusted loopback —
        // nothing to strand; reads the prop, never getDaemonToken(), whose
        // in-memory cache always reports a token after boot), or a token
        // survives in the URL or per-tab storage. Otherwise fall back to an
        // in-place reset, which keeps the in-memory token.
        const canReload = !daemonToken || hasReloadSurvivableDaemonToken();
        return (
          <RootErrorFallback
            error={error}
            onRetry={() => {
              if (!canReload) {
                reset();
                return;
              }
              // Session switches strip the one-shot theme/language params
              // from the URL; carry the live values so the reloaded page
              // comes back as the user had it. Only the entry's own opinion
              // is carried — a settings-derived value is left out so the
              // reloaded page keeps following settings.json.
              const url = new URL(window.location.href);
              if (browser.mode && browser.mode !== 'system')
                url.searchParams.set('theme', theme);
              if (language !== undefined)
                url.searchParams.set('language', language);
              window.history.replaceState(window.history.state, '', url);
              window.location.reload();
            }}
            retryMode={canReload ? 'reload' : 'reset'}
            language={documentLanguage}
          />
        );
      }}
    >
      {macosOverlayTitlebar && (
        <div
          className="qwen-code-macos-titlebar-drag-region"
          data-tauri-drag-region=""
          aria-hidden="true"
        />
      )}
      <BrowserTurnNotifications
        language={documentLanguage}
        options={{ defaultEnabled: true }}
      >
        <BrowserAppearanceContext.Provider value={browser}>
          {/* prettier-ignore */}
          <StandaloneContext.Provider value={true}>
          <WorkspaceHostsEnabled.Provider value={true}>
            <DaemonTargetProvider>
              <FocusedDaemonWorkspaceProvider bootToken={daemonToken}>
                <WorkspaceSessionProvider
                  urlNavigation={{ basePath: navigationBasePath }}
                  chromeTheme={theme}
                  chromeLanguage={documentLanguage}
                  webShellProps={{
                    theme,
                    themePresets: appearance,
                    onThemePresetChange: browser.choosePreset,
                    onThemeChange: handleThemeChange,
                    language,
                    onLanguageChange: handleLanguageChange,
                    onLanguageResolved: handleLanguageResolved,
                    onBrandResolved: handleBrandResolved,
                    onSessionInfoChange: handleSessionInfoChange,
                    managedAgentProvider,
                    enableDeploymentUpgrade,
                    canForkLocalToManaged,
                    sidebar: {
                      enabled: true,
                      showLive: true,
                      // Built from the sidebar's own defaults so a new entry
                      // (e.g. Agents) cannot silently drop out of the standalone
                      // shell.
                      primaryNav: {
                        items: DEFAULT_PRIMARY_NAV_ITEMS,
                        customItems: workerItems,
                      },
                      footer: {
                        items: defaultFooterItems,
                      },
                    },
                    showToolCalls: true,
                    className: macosOverlayTitlebar
                      ? MACOS_TITLEBAR_CLASS
                      : undefined,
                    header: {
                      showMobileAccess: true,
                      // Built from the tsc-checked exhaustive record so a new
                      // union member cannot be silently unreachable here.
                      items: Object.keys(
                        ALL_CHAT_HEADER_ITEMS,
                      ) as WebShellChatHeaderItem[],
                    },
                    rightPanel: {
                      // Every WebShellRightPanelItem, so a newly added entry
                      // is not silently unreachable in the standalone shell
                      // (main.test.tsx pins the completeness of this list).
                      items: [
                        'files',
                        'review',
                        'sideTask',
                        'terminal',
                        'webPreview',
                        'trajectory',
                        'changeOverview',
                      ],
                    },
                    environmentPanel: {
                      items: [
                        'environment',
                        'sources',
                        'subagents',
                        'subSessions',
                        'backgroundTasks',
                        'scheduledTasks',
                        'attachments',
                        'artifacts',
                      ],
                    },
                    compactThinking: true,
                    markdownTableMode: 'advanced',
                    composerToolbarAdditionalActions:
                      STANDALONE_COMPOSER_TOOLBAR_ADDITIONS,
                  }}
                />
              </FocusedDaemonWorkspaceProvider>
            </DaemonTargetProvider>
          </WorkspaceHostsEnabled.Provider>
        </StandaloneContext.Provider>
        </BrowserAppearanceContext.Provider>
      </BrowserTurnNotifications>
    </ErrorBoundary>
  );
}

export function resolvePromptLinkBoot(
  takeLink: () => ParsedPromptLink | undefined,
  {
    managedApp,
    requestedDaemonTarget,
  }: {
    managedApp: boolean;
    requestedDaemonTarget: string;
  },
): {
  initialPromptLink?: ParsedPromptLink;
  promptLinksEnabled: boolean;
} {
  const promptLinksEnabled = !managedApp && !requestedDaemonTarget;
  const promptLink = managedApp ? undefined : takeLink();
  return {
    initialPromptLink: promptLinksEnabled ? promptLink : undefined,
    promptLinksEnabled,
  };
}

export function LocalStandaloneApp({
  token,
  initialPromptLink,
  promptLinksEnabled,
  initialLanguage,
}: {
  token?: string;
  initialPromptLink?: ParsedPromptLink;
  promptLinksEnabled: boolean;
  initialLanguage?: WebShellLanguage;
}) {
  const [link, setLink] = useState(initialPromptLink);
  useEffect(
    () =>
      listenForPromptLinks(
        (nextLink) => setLink(nextLink),
        () => promptLinksEnabled,
      ),
    [promptLinksEnabled],
  );
  const pendingLink = useMemo(
    () => (link ? { link, dismiss: () => setLink(undefined) } : null),
    [link],
  );
  return (
    <PromptLinkContext.Provider value={pendingLink}>
      <StandaloneApp daemonToken={token} initialLanguage={initialLanguage} />
    </PromptLinkContext.Provider>
  );
}

async function main() {
  if (MANAGED_APP) {
    const url = new URL(window.location.href);
    url.searchParams.delete('daemon');
    url.searchParams.delete('fanout');
    window.history.replaceState(window.history.state, '', url);
  }
  const baseUrl = DAEMON_BASE_URL || window.location.origin;
  const promptLinkBoot = resolvePromptLinkBoot(takePromptLink, {
    managedApp: MANAGED_APP,
    requestedDaemonTarget: REQUESTED_DAEMON_TARGET,
  });
  const team =
    MANAGED_APP &&
    Boolean(
      document.querySelector('meta[name="qwen-local-team"][content="true"]'),
    );
  const setupToken = team ? readTokenFromLocation() : undefined;
  const storedToken =
    INVALID_DAEMON_TARGET || team ? undefined : getDaemonToken(baseUrl);
  if (INVALID_DAEMON_TARGET) {
    // Keep a fragment token for recovery, but never leave a server-visible
    // query token in the address bar or history.
    const url = new URL(window.location.href);
    if (url.searchParams.has('token')) {
      url.searchParams.delete('token');
      window.history.replaceState(window.history.state, '', url);
    }
  } else {
    removeDaemonTokenFromUrl();
  }
  // The native bootstrap may declare the WebView unsupported. Scrub a URL
  // token first, but leave its update message in place instead of mounting
  // React or waiting for the daemon-token handshake.
  if (
    document.documentElement.hasAttribute('data-web-shell-unsupported-browser')
  )
    return;
  if (team && setupToken) persistTeamSetupToken(setupToken);
  if (!MANAGED_APP && isDesktopShell()) await restoreDesktopUiPreferences();
  let explicitLanguage = getInitialLanguage();
  const bootLanguage = explicitLanguage ?? browserLanguage();
  const localeReady = loadLanguage(bootLanguage);
  const pairing = MANAGED_APP
    ? undefined
    : await exchangePairingCode(INVALID_DAEMON_TARGET ? '' : baseUrl);
  const daemonToken =
    pairing?.token ??
    storedToken ??
    (!team && !INVALID_DAEMON_TARGET && baseUrl === window.location.origin
      ? await waitForDaemonTokenMessage()
      : undefined);
  if (localeReady) await localeReady;

  const container = document.getElementById('root');
  // Boot can outlast the watchdog's grace period (a slow daemon, a token
  // handshake that only completes after a restart settles), in which case
  // index.html's fallback panel is already in #root. React appends to the
  // container rather than replacing it, so drop the panel here — otherwise
  // the recovered app renders below a full-viewport "failed to load" screen.
  container?.querySelector('[data-boot-fallback]')?.remove();

  const root = ReactDOM.createRoot(container!);
  function managedShell(token: string | undefined, language: WebShellLanguage) {
    return (
      <ManagedStandaloneApp daemonToken={token} language={language}>
        {(managedAgentProvider, enableDeploymentUpgrade) => (
          <StandaloneApp
            enableDeploymentUpgrade={enableDeploymentUpgrade}
            canForkLocalToManaged
            daemonToken={token}
            managedAgentProvider={managedAgentProvider}
            initialLanguage={explicitLanguage}
          />
        )}
      </ManagedStandaloneApp>
    );
  }
  if (team) {
    const bootstrapToken = setupToken ?? getTeamSetupToken();
    const { TeamGate } = await import('./components/team/TeamGate');
    root.render(
      <TeamGate language={bootLanguage} bootstrapToken={bootstrapToken}>
        {(token) => managedShell(token, bootLanguage)}
      </TeamGate>,
    );
    return;
  }
  function renderGate(language: WebShellLanguage) {
    root.render(
      <React.StrictMode>
        <StandaloneAuth
          baseUrl={baseUrl}
          initialToken={daemonToken}
          pairingFailed={Boolean(pairing?.failed)}
          language={language}
          onLanguageChange={(next) => {
            explicitLanguage = next;
            void loadLanguage(next);
            const stored = storeLanguage(next);
            const url = new URL(window.location.href);
            url.searchParams.delete('language');
            url.searchParams.delete('lang');
            // Only the standalone daemon uses OAuth, which reloads this URL
            // before StandaloneApp consumes the one-shot language override.
            if (!stored && !MANAGED_APP) url.searchParams.set('language', next);
            window.history.replaceState(window.history.state, '', url);
            renderGate(next);
          }}
          initialAddress={REQUESTED_DAEMON_TARGET || baseUrl}
          theme={resolveMode(readMode())}
          appearance={readAppearance()}
          invalidTarget={INVALID_DAEMON_TARGET}
          unconfirmedTarget={UNCONFIRMED_DAEMON_TARGET}
        >
          {(token) =>
            MANAGED_APP ? (
              managedShell(token, language)
            ) : (
              <LocalStandaloneApp
                token={token}
                initialPromptLink={promptLinkBoot.initialPromptLink}
                promptLinksEnabled={promptLinkBoot.promptLinksEnabled}
                initialLanguage={explicitLanguage}
              />
            )
          }
        </StandaloneAuth>
      </React.StrictMode>,
    );
  }
  renderGate(bootLanguage);
}

void main();

// Deferred to `load` so registration does not compete with the initial module
// graph. The helper also guards secure-context and service-worker support.
scheduleServiceWorkerRegistration({ production: import.meta.env.PROD });
