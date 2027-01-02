import './styles/globals.css';
import './care-mode/care-mode.css';
import { applyCareModeAttribute, useCareMode } from './care-mode';
import shellStyles from './App.module.css';
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { BrandProvider, type WebShellBrand } from './brandContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import type { ManagedArchivedSessionsStatus } from './components/managed/ManagedArchivedSessions';
import { ManagedAcpConversation } from './components/managed/ManagedAcpConversation';
import type { ManagedAcpTransportMode } from './components/managed/managed-acp-client';
import { ManagedSessionsPage } from './components/managed/ManagedSessionsPage';
import { PersonalWorkerCatalogProvider } from './components/managed/compute-nodes/PersonalWorkerCatalogProvider';
import type { WorkerGatewayRequester } from './components/managed/compute-nodes/worker-gateway-client';
import {
  createJavaManagedAgentProvider,
  type JavaManagedAgentProviderOptions,
} from './components/managed/java-managed-agent-provider';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';
import { RootErrorFallback } from './components/RootErrorFallback';
import { WindowToastHost } from './components/ToastHost';
import { ModelHealthEnabledContext } from './ModelHealthEnabledContext';
import { isCoarsePointerDevice } from './hooks/useIsTouchComposer';
import { useVisualViewportInset } from './hooks/useVisualViewportInset';
import {
  WebShellCustomizationProvider,
  type MarkdownTableMode,
  type WebShellArtifactCustomization,
  type WebShellCustomization,
} from './customization';
import type {
  ArtifactFilter,
  TurnOutputOpenRequest,
} from './components/artifacts/TurnOutputs';
import type { WebShellArtifactsProvider } from './components/artifacts/session-artifact-contract';
import {
  I18nProvider,
  languageDirection,
  normalizeLanguage,
  type WebShellLanguage,
} from './i18n';
import { WebShellPortalRootContext } from './portalRoot';
import { FontScaleProvider } from './typography/font-scale-context';
import { FontScaleRootSync } from './typography/useFontScale';
import {
  ThemeProvider,
  WebShellThemeId,
  type WebShellTheme,
} from './themeContext';
import {
  resolvePreset,
  syncPortalPreset,
  type WebShellThemePresets,
} from './themes/presets';
import {
  ArrowKeyHistoryProvider,
  CompactModeContext,
  TodoContextsProvider,
} from './WebShellContexts';
import type {
  WebShellPlugin,
  WebShellSlotRegistry,
} from './plugins/slot-registry';
import { WebShellSlotProvider } from './plugins/WebShellSlotProvider';

const COMPACT_SHELL_BREAKPOINT = 760;

/**
 * 会话列表 portal 到宿主导航槽位所需的 props，直接从 ManagedSessionsPage 的
 * props 推导，避免在入口层维护第二份类型。
 */
type ManagedSessionsNavigationProps = Pick<
  ComponentProps<typeof ManagedSessionsPage>,
  | 'navigationTarget'
  | 'archivedNavigationTarget'
  | 'onArchivedSessionsStatusChange'
  | 'navigationActive'
  | 'navigationSearch'
>;

/**
 * 宿主插槽在 shell 容器之外，编译后的 CSS 只匹配 shell/portal 作用域，
 * 因此每个插槽都套一层带 portal 作用域标记的容器，主题变量由 shell 根同步。
 */
function HostNavigationSlot({
  target,
  slotRef,
  children,
}: {
  target: HTMLElement;
  slotRef: (element: HTMLDivElement | null) => void;
  children: ReactNode;
}) {
  return createPortal(
    // display:contents keeps the portal-scope/theme wrapper in the DOM (so the
    // scope attributes and synced variables still apply) without generating a
    // box: otherwise this wrapper becomes the host sidebar's flex item and its
    // default min-height:auto blocks the nav's overflow-y-auto from scrolling.
    <div
      ref={slotRef}
      data-web-shell-portal-root
      data-web-shell-shadcn
      style={{ display: 'contents' }}
    >
      {children}
    </div>,
    target,
  );
}

/** Change productScope with tenant/actor identity so saved selections and output caches are discarded. */

export interface ManagedAgentWebShellProps
  extends Omit<JavaManagedAgentProviderOptions, 'baseUrl'>,
    ManagedSessionsNavigationProps {
  managedAgentProvider?: ManagedAgentProvider;
  assetProvider?: WebShellCustomization['assetProvider'];
  enableDeploymentUpgrade?: boolean;
  /** Mount the tenant-scoped Service Status sidebar entry and dialog in embedded mode. */
  enableServiceStatus?: boolean;
  /**
   * Backend base URL for the built-in Java provider. Required unless
   * `managedAgentProvider` is supplied; a missing value fails loudly instead
   * of resolving requests against `<origin>/undefined`.
   */
  baseUrl?: string;
  /** Opt into the text and permission conversation pilot on the MA Java origin. */
  acpConversationCwd?: string;
  /** Transport mode for `ManagedAcpConversation` (`'auto'` default, `'ws'`, or `'http'`). */
  acpTransport?: ManagedAcpTransportMode;
  /** Only open the existing Session explicitly selected by the host. */
  hostSessionOnly?: boolean;
  /** Turn off Up/Down prompt recall for this shell, regardless of the browser preference. */
  disableArrowKeyHistory?: boolean;
  /** Render Markdown tables with interactive controls (`'advanced'`, default) or plain HTML (`'basic'`). */
  markdownTableMode?: MarkdownTableMode;
  sessionId?: string;
  onSessionChange?: (sessionId: string | undefined) => void;
  language?: WebShellLanguage | 'zh' | 'zh-cn' | 'ru-ru' | 'ar-sa' | 'ja-jp';
  theme?: WebShellTheme;
  themePresets?: WebShellThemePresets;
  brand?: WebShellBrand;
  filterArtifact?: ArtifactFilter;
  artifact?: WebShellArtifactCustomization;
  artifactsProvider?: WebShellArtifactsProvider;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => boolean | void;
  /** Optional Care Mode override; defaults to browser-local Care Mode preference. */
  careMode?: boolean;
  className?: string;
  style?: CSSProperties;
  /** Change after external CSS updates to refresh both navigation slots. */
  tokenSyncKey?: string | number;
  /** Opt into showing model route health indicators and on-demand health queries in model pickers. */
  showModelHealth?: boolean;
  /** Optional host callback mapping a validated W3C traceId to an http(s) URL in Trajectory details. */
  buildTraceUrl?: (traceId: string) => string | undefined;
  /** Optional same-origin requester for managed-local Personal Worker management APIs. */
  personalWorkerRequester?: WorkerGatewayRequester;
  /** Declarative UI slot plugins mounted for this Managed Web Shell instance. */
  plugins?: readonly WebShellPlugin[];
  /** Imperative UI slot registry shared with this Managed Web Shell instance. */
  slotRegistry?: WebShellSlotRegistry;
}

class MissingManagedProviderError extends Error {}

function shellErrorFallback(language: WebShellLanguage) {
  return function ShellErrorFallback(error: Error, reset: () => void) {
    return (
      <RootErrorFallback
        error={error}
        onRetry={reset}
        language={language}
        missingManagedProvider={error instanceof MissingManagedProviderError}
      />
    );
  };
}

/**
 * Managed-only 产品入口，不创建 daemon workspace/session context。
 *
 * The provider (and its `baseUrl` guard) resolves one level below this
 * boundary: an error boundary cannot catch a throw from the component that
 * renders it, and a host mounting before its config resolves would otherwise
 * get a blank container instead of the shell's own fallback.
 */
export function ManagedAgentWebShell(props: ManagedAgentWebShellProps) {
  return (
    <ErrorBoundary
      label="managed-agent-web-shell-config"
      resetKeys={[
        props.baseUrl,
        props.managedAgentProvider,
        props.acpConversationCwd !== undefined,
      ]}
      fallback={shellErrorFallback(normalizeLanguage(props.language))}
    >
      <ArrowKeyHistoryProvider disabledByHost={props.disableArrowKeyHistory}>
        <ManagedAgentWebShellRoot {...props} />
      </ArrowKeyHistoryProvider>
    </ErrorBoundary>
  );
}

function ManagedAgentWebShellRoot(props: ManagedAgentWebShellProps) {
  const {
    sessionId,
    managedAgentProvider,
    hostSessionOnly = false,
    onSessionChange,
    language,
    theme = WebShellThemeId.Dark,
    themePresets,
    brand = {},
    filterArtifact,
    artifact,
    artifactsProvider,
    onRightPanelOpen,
    className,
    style,
    baseUrl,
    acpConversationCwd,
    acpTransport = 'auto',
    credentials,
    fetch: fetchImpl,
    getHeaders,
    agentId,
    productScope,
    enableWorkspaceBinding,
    enableWorkspaceGit,
    discoverWorkspaceGit,
    enableTurnTimings,
    enableLocalTelemetry,
    modelPresets,
    saveArtifact,
    navigationTarget,
    archivedNavigationTarget,
    onArchivedSessionsStatusChange,
    navigationActive,
    navigationSearch,
    markdownTableMode = 'advanced',
  } = props;
  const resolvedLanguage = normalizeLanguage(language);
  // Function props may be inline closures: route them through a ref so the
  // provider (and its caches, fetches and SSE) is rebuilt only when a real
  // connection input changes, not on every parent render. Assigned in a
  // layout effect: a render React discards (a suspended or interrupted
  // transition) must not repoint the committed tree's callbacks, and a
  // passive effect would come too late — the layout phase of a commit
  // finishes before any passive effect, so a child effect of that same
  // commit still reads the fresh callbacks.
  const archivedStatusRef = useRef(onArchivedSessionsStatusChange);
  const stableArchivedCallbackRef = useRef(onArchivedSessionsStatusChange);
  const lastArchivedStatusRef = useRef<
    ManagedArchivedSessionsStatus | undefined
  >(undefined);
  const handleArchivedStatusChange = useRef<
    NonNullable<
      ManagedSessionsNavigationProps['onArchivedSessionsStatusChange']
    >
  >((status) => {
    lastArchivedStatusRef.current = status;
    archivedStatusRef.current?.(status);
  });
  const callbacksRef = useRef({ fetchImpl, getHeaders, saveArtifact });
  const hasFetch = fetchImpl !== undefined;
  const hasGetHeaders = getHeaders !== undefined;
  const hasSaveArtifact = saveArtifact !== undefined;
  const provider = useMemo(() => {
    if (managedAgentProvider) return managedAgentProvider;
    // `''` is a supported same-origin base (`new URL('', origin)` resolves to
    // the page origin), so only a missing prop is a configuration error. A
    // plain-JS host can hand over `null` for an unresolved config value, which
    // would otherwise resolve every request against `<origin>/null`.
    if (baseUrl == null)
      throw new MissingManagedProviderError(
        'ManagedAgentWebShell requires `baseUrl` when no `managedAgentProvider` is supplied.',
      );
    return createJavaManagedAgentProvider({
      baseUrl,
      credentials,
      fetch: !hasFetch
        ? undefined
        : (...args) => (callbacksRef.current.fetchImpl ?? fetch)(...args),
      getHeaders: !hasGetHeaders
        ? undefined
        : () => callbacksRef.current.getHeaders?.() ?? {},
      agentId,
      productScope,
      enableWorkspaceBinding,
      enableWorkspaceGit,
      discoverWorkspaceGit,
      enableTurnTimings,
      enableLocalTelemetry,
      modelPresets,
      saveArtifact: !hasSaveArtifact
        ? undefined
        : (artifact, options) =>
            callbacksRef.current.saveArtifact?.(artifact, options) ??
            Promise.resolve(),
    });
  }, [
    managedAgentProvider,
    baseUrl,
    credentials,
    agentId,
    productScope,
    enableWorkspaceBinding,
    enableWorkspaceGit,
    discoverWorkspaceGit,
    enableTurnTimings,
    enableLocalTelemetry,
    modelPresets,
    hasFetch,
    hasGetHeaders,
    hasSaveArtifact,
  ]);
  useLayoutEffect(() => {
    lastArchivedStatusRef.current = undefined;
  }, [provider.storageKey]);
  useLayoutEffect(() => {
    callbacksRef.current = { fetchImpl, getHeaders, saveArtifact };
    const previous = archivedStatusRef.current;
    const changed = previous !== onArchivedSessionsStatusChange;
    // The child's reporting effect keys on the forwarded identity, which is
    // frozen, so a swapped handler would never see the already-current
    // status. Re-emit it — but only when the replaced callback was stable
    // (the initial one, or one that survived an unchanged commit). Inline
    // closures change identity every render and never qualify, so this
    // cannot rebuild the unbounded render loop the frozen identity prevents.
    if (
      changed &&
      previous !== undefined &&
      previous === stableArchivedCallbackRef.current &&
      onArchivedSessionsStatusChange &&
      lastArchivedStatusRef.current
    ) {
      onArchivedSessionsStatusChange(lastArchivedStatusRef.current);
    }
    if (!changed) stableArchivedCallbackRef.current = previous;
    archivedStatusRef.current = onArchivedSessionsStatusChange;
  });
  const [selection, setSelection] = useState(() => ({
    storageKey: provider.storageKey,
    hostSessionOnly,
    externalSessionId: sessionId,
    selectedSessionId: sessionId,
  }));
  // With both sessionId and onSessionChange the host owns the selection:
  // onSelectSession suppresses the internal write, but the echoed value
  // still passes through the same state machine — otherwise a host can never
  // return to "no selection" and a scope switch forwards the carried-over id.
  const controlled =
    hostSessionOnly ||
    (sessionId !== undefined && onSessionChange !== undefined);
  let selectedSessionId: string | undefined;
  if (
    selection.storageKey !== provider.storageKey ||
    selection.hostSessionOnly !== hostSessionOnly ||
    selection.externalSessionId !== sessionId
  ) {
    // Adjust during render (React's adjusting-state-when-props-change
    // pattern): an external switch is visible on this commit — an effect
    // would paint one stale frame first. Only an id carried over from the
    // previous identity is dropped, never an explicit new selection.
    selectedSessionId =
      selection.storageKey !== provider.storageKey &&
      sessionId === selection.externalSessionId
        ? undefined
        : sessionId;
    setSelection({
      storageKey: provider.storageKey,
      hostSessionOnly,
      externalSessionId: sessionId,
      selectedSessionId,
    });
  } else {
    selectedSessionId = selection.selectedSessionId;
  }
  const [portalRoot, setPortalRoot] = useState<HTMLDivElement | null>(null);
  const presetId = resolvePreset(theme, themePresets?.[theme]);
  const { enabled: effectiveCareMode } = useCareMode({
    override: props.careMode,
  });
  const shellRootRef = useRef<HTMLDivElement | null>(null);
  const [compactShell, setCompactShell] = useState(
    () =>
      typeof window !== 'undefined' &&
      window.innerWidth <= COMPACT_SHELL_BREAKPOINT,
  );
  const isCoarsePointer = useRef(isCoarsePointerDevice()).current;
  // Stable, or React detaches the inline callback with null in every commit's
  // mutation phase and `syncSlot` below sees no root.
  const setShellRoot = useCallback((element: HTMLDivElement | null) => {
    shellRootRef.current = element;
    setPortalRoot(element);
  }, []);
  useLayoutEffect(() => {
    const root = shellRootRef.current;
    if (!root) return;
    const syncCompact = () => {
      const width = root.getBoundingClientRect().width || window.innerWidth;
      setCompactShell(width <= COMPACT_SHELL_BREAKPOINT);
    };
    syncCompact();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', syncCompact);
      return () => window.removeEventListener('resize', syncCompact);
    }
    const observer = new ResizeObserver(syncCompact);
    observer.observe(root);
    return () => observer.disconnect();
  }, [portalRoot]);
  useVisualViewportInset(
    shellRootRef,
    Boolean(portalRoot) && (compactShell || isCoarsePointer),
  );
  // A wrapper can mount in a commit where none of the sync effect's deps
  // changed (the provider arrives later, hostSessionOnly flips, the provider
  // identity remounts the page), so the ref callback themes the element it
  // just saw instead of relying on the effect to notice the mount.
  const slotTokenNames = useMemo(
    () => new WeakMap<HTMLElement, Set<string>>(),
    [],
  );
  const syncSlot = useCallback(
    (slot: HTMLElement) => {
      const root = shellRootRef.current;
      if (!root) return;
      const computed = getComputedStyle(root);
      applyCareModeAttribute([slot], effectiveCareMode);
      syncPortalPreset(slot, presetId, effectiveCareMode);
      slot.lang = resolvedLanguage;
      slot.dir = languageDirection(resolvedLanguage);
      const fontScalePref = root.getAttribute('data-web-shell-font-scale');
      if (fontScalePref) {
        slot.setAttribute('data-web-shell-font-scale', fontScalePref);
      }
      const applied = slotTokenNames.get(slot) ?? new Set<string>();
      const current = new Set<string>();
      for (let index = 0; index < computed.length; index += 1) {
        const name = computed[index];
        if (!name.startsWith('--')) continue;
        current.add(name);
        slot.style.setProperty(name, computed.getPropertyValue(name));
      }
      // A token the root no longer defines must not stay pinned here: an
      // inline declaration on our own wrapper outranks the host's cascade,
      // so a withdrawn host token would otherwise outlive its source.
      for (const name of applied)
        if (!current.has(name)) slot.style.removeProperty(name);
      slotTokenNames.set(slot, current);
    },
    [effectiveCareMode, resolvedLanguage, slotTokenNames, presetId],
  );
  const registerHostSlot = useCallback(
    (element: HTMLDivElement | null) => {
      if (element) syncSlot(element);
    },
    [syncSlot],
  );
  // Our own wrappers are the only nodes carrying the portal-scope marker, so
  // the host slot's own chrome is never themed and a wrapper that outlives a
  // detach is picked up again instead of being dropped from a registry.
  const syncHostSlots = useCallback(() => {
    for (const target of [navigationTarget, archivedNavigationTarget]) {
      if (!target) continue;
      for (const slot of target.querySelectorAll<HTMLElement>(
        '[data-web-shell-portal-root]',
      ))
        syncSlot(slot);
    }
  }, [syncSlot, navigationTarget, archivedNavigationTarget]);
  useLayoutEffect(syncHostSlots, [
    syncHostSlots,
    style,
    // A host that re-themes by swapping a class changes what
    // getComputedStyle(root) reports without touching `style`.
    className,
    portalRoot,
    props.tokenSyncKey,
  ]);
  const customizationValue = useMemo<WebShellCustomization>(
    () => ({
      markdownTableMode,
      assetProvider:
        acpConversationCwd === undefined ? props.assetProvider : undefined,
      ...(filterArtifact ? { filterArtifact } : {}),
      ...(artifact ? { artifact } : {}),
      ...(artifactsProvider ? { artifactsProvider } : {}),
      ...(onRightPanelOpen ? { hostOwnsArtifactPreview: true } : {}),
    }),
    [
      acpConversationCwd,
      props.assetProvider,
      artifact,
      artifactsProvider,
      filterArtifact,
      markdownTableMode,
      onRightPanelOpen,
    ],
  );
  const emptyMap = useMemo(() => new Map(), []);
  if (acpConversationCwd !== undefined && baseUrl == null) {
    throw new Error(
      'Managed ACP conversation requires a Java Managed Agent baseUrl.',
    );
  }

  const selectSession = (next: string | undefined) => {
    // A host without an echo channel still owns new selections, but a clear
    // (delete/archive of the current session) must not evaporate with it.
    if (!controlled || (next === undefined && onSessionChange === undefined)) {
      setSelection((current) => ({ ...current, selectedSessionId: next }));
    }
    onSessionChange?.(next);
  };

  return (
    <ErrorBoundary
      label="managed-agent-web-shell-root"
      resetKeys={[provider.storageKey, selectedSessionId]}
      fallback={shellErrorFallback(resolvedLanguage)}
    >
      <ThemeProvider
        value={theme}
        themePresets={themePresets}
        careMode={effectiveCareMode}
      >
        <BrandProvider value={brand}>
          <I18nProvider language={resolvedLanguage}>
            <WebShellSlotProvider
              plugins={props.plugins}
              registry={props.slotRegistry}
            >
              <WebShellPortalRootContext.Provider value={portalRoot}>
                <WebShellCustomizationProvider value={customizationValue}>
                  <TodoContextsProvider timeline={emptyMap} details={emptyMap}>
                    <CompactModeContext.Provider value={false}>
                      <ModelHealthEnabledContext.Provider
                        value={props.showModelHealth === true}
                      >
                        <FontScaleProvider careModeEnabled={props.careMode}>
                          <div
                            ref={setShellRoot}
                            className={`${shellStyles.app} ${shellStyles.managedHome} ${theme === WebShellThemeId.Dark ? `${shellStyles.themeDark} dark` : shellStyles.themeLight} ${className ?? ''}`}
                            style={{ colorScheme: theme, ...style }}
                            data-web-shell-preset={presetId}
                            data-web-shell-custom-colors={
                              (!effectiveCareMode &&
                                presetId !== resolvePreset(theme)) ||
                              undefined
                            }
                            data-web-shell-root
                            data-web-shell-shadcn
                            data-compact-sidebar={compactShell ? '' : undefined}
                            data-web-shell-care-mode={
                              effectiveCareMode ? 'true' : undefined
                            }
                            lang={resolvedLanguage}
                            dir={languageDirection(resolvedLanguage)}
                          >
                            {acpConversationCwd !== undefined &&
                            baseUrl !== undefined ? (
                              <ManagedAcpConversation
                                key={provider.storageKey}
                                baseUrl={baseUrl}
                                cwd={acpConversationCwd}
                                transport={acpTransport}
                                credentials={credentials}
                                fetch={fetchImpl}
                                getHeaders={getHeaders}
                                sessionId={selectedSessionId}
                                hostSessionOnly={hostSessionOnly}
                                onSessionChange={selectSession}
                              />
                            ) : (
                              <PersonalWorkerCatalogProvider
                                enabled={Boolean(props.personalWorkerRequester)}
                                request={props.personalWorkerRequester}
                                scopeKey={provider.storageKey}
                                managedProviderStorageKey={provider.storageKey}
                              >
                                <ManagedSessionsPage
                                  key={provider.storageKey}
                                  renderNavigation={
                                    navigationTarget
                                      ? (navigation) => (
                                          <HostNavigationSlot
                                            target={navigationTarget}
                                            slotRef={registerHostSlot}
                                          >
                                            {navigation}
                                          </HostNavigationSlot>
                                        )
                                      : undefined
                                  }
                                  renderArchivedNavigation={(archived) =>
                                    archivedNavigationTarget ? (
                                      <HostNavigationSlot
                                        target={archivedNavigationTarget}
                                        slotRef={registerHostSlot}
                                      >
                                        {archived}
                                      </HostNavigationSlot>
                                    ) : null
                                  }
                                  sessionId={selectedSessionId}
                                  onSelectSession={selectSession}
                                  hostSessionOnly={hostSessionOnly}
                                  managedAgentProvider={provider}
                                  enableDeploymentUpgrade={
                                    props.enableDeploymentUpgrade
                                  }
                                  enableServiceStatus={
                                    props.enableServiceStatus
                                  }
                                  navigationTarget={navigationTarget}
                                  archivedNavigationTarget={
                                    archivedNavigationTarget
                                  }
                                  onArchivedSessionsStatusChange={
                                    onArchivedSessionsStatusChange
                                      ? handleArchivedStatusChange.current
                                      : undefined
                                  }
                                  navigationActive={navigationActive}
                                  navigationSearch={navigationSearch}
                                  onRightPanelOpen={onRightPanelOpen}
                                  buildTraceUrl={props.buildTraceUrl}
                                />
                              </PersonalWorkerCatalogProvider>
                            )}
                            {/* The managed-only shell has no App toast state; host
                          the window toast channel here so nested controls'
                          requestToast notices are not silently dropped. The
                          scope keeps co-mounted shells from showing each
                          other's notices. */}
                            <WindowToastHost scope={portalRoot} />
                          </div>
                          <FontScaleRootSync
                            rootRef={shellRootRef}
                            portalRoot={portalRoot}
                            onSync={syncHostSlots}
                          />
                        </FontScaleProvider>
                      </ModelHealthEnabledContext.Provider>
                    </CompactModeContext.Provider>
                  </TodoContextsProvider>
                </WebShellCustomizationProvider>
              </WebShellPortalRootContext.Provider>
            </WebShellSlotProvider>
          </I18nProvider>
        </BrandProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
