import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  CircleStopIcon,
  CrosshairIcon,
  GlobeIcon,
  RotateCwIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { isLocalDaemon } from '../../config/daemon';
import { useI18n } from '../../i18n';
import { selectionLabels } from '../../i18n/web-preview-selection';
import {
  type AddPreviewSelection,
  MAX_SELECTION,
  previewElementTag,
  WebPreviewSelection,
} from './WebPreviewSelection';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { isDesktopShell } from '../../utils/externalOpen';
import {
  samePreviewSelection,
  type PreviewSelectionAddReason,
} from '../../utils/preview-selection-tag';
import {
  dispatchOverlayEscape,
  hasOpenOverlay,
  isImeComposingEscape,
  useOverlayLayer,
} from '../overlays/overlay-stack';
import { useWebShellPortalRoot } from '../../portalRoot';
import { hasOpenOverlaySurface, isEditableTarget } from '../../utils/dom';
import { Button } from '../ui/button';
import { WebPreviewServices } from './WebPreviewServices';
import { WebPreviewCapture } from './WebPreviewCapture';
import type { PreviewSources } from './web-preview-services';
import { PreviewAddress, PreviewHistory } from './PreviewAddress';
import { PreviewStatus } from './PreviewStatus';
import {
  PREVIEW_BRIDGE_CHANNEL,
  createPreviewBridgeSession,
  deletePreviewBridgeSession,
  isLoopbackPreviewUrl,
  parsePreviewBridgeMessage,
  type PreviewBridgeSession,
} from './preview-bridge';
import { recordDiagnostic, type DiagnosticRounds } from './preview-diagnostics';
import {
  PreviewDiagnosticsDrawer,
  type DiagnosticFilter,
  type DiagnosticRound,
} from './PreviewDiagnosticsDrawer';
import {
  parseWebPreviewUrl,
  webPreviewDocument,
  type WebPreviewState,
} from './web-preview';
import {
  useWebPreviewViewport,
  WebPreviewViewport,
} from './WebPreviewViewport';

function invokeDesktopPreviewOrigin(
  id: string,
  url: string | null,
): Promise<unknown> | undefined {
  if (typeof window === 'undefined') return undefined;
  const invoke = (
    window as {
      __TAURI__?: {
        core?: {
          invoke?: (
            command: string,
            args?: Record<string, unknown>,
          ) => Promise<unknown>;
        };
      };
    }
  ).__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return undefined;
  return invoke('set_web_preview_origin', { id, url });
}

function mapProxyHrefToTarget(
  proxyHref: string,
  proxyOrigin: string,
  targetOrigin: string,
): string {
  if (proxyHref === proxyOrigin) return `${targetOrigin}/`;
  if (proxyHref.startsWith(`${proxyOrigin}/`)) {
    return `${targetOrigin}${proxyHref.slice(proxyOrigin.length)}`;
  }
  return '';
}

const emptyHistory = { routes: [] as string[], index: -1 };

function previewEscapeTarget(event: KeyboardEvent): EventTarget | null {
  return event.composedPath?.()[0] ?? event.target;
}

function isPreviewAddressDraftTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement &&
    target.dataset.webPreviewAddress === 'true' &&
    target.dataset.webPreviewDraft === 'true'
  );
}

function panelEscapeAvailable(panel: HTMLElement | null): boolean {
  return Boolean(panel && !panel.closest('[hidden]'));
}

function panelInOpenDrawer(panel: HTMLElement): boolean {
  return (
    panel.closest('[data-slot="drawer-content"][data-state="open"]') !== null
  );
}

function recordRoute(history: typeof emptyHistory, href: string) {
  if (history.routes[history.index] === href) return history;
  const routes = [...history.routes.slice(0, history.index + 1), href].slice(
    -50,
  );
  return { routes, index: routes.length - 1 };
}

const ADD_BLOCKED_NOTICE_MS = 4000;

export function WebPreviewPanel({
  active = true,
  state,
  previewSources,
  onChange,
  onInsertContext,
  onInsertDraftContext,
  onAddSelection,
  selectionScope,
}: {
  active?: boolean;
  onAddSelection?: AddPreviewSelection;
  state: WebPreviewState;
  previewSources?: PreviewSources;
  onChange: (state: WebPreviewState) => void;
  onInsertContext?: (text: string) => void;
  onInsertDraftContext?: (text: string) => void;
  selectionScope?: string;
}) {
  const { t, language } = useI18n();
  const [selection, setSelection] = useState<
    Array<ReturnType<typeof previewElementTag>>
  >([]);
  const [request, setRequest] = useState('');
  const [addBlock, setAddBlock] = useState<{
    reason: PreviewSelectionAddReason;
    attempt: number;
  } | null>(null);
  const full = selection.length >= MAX_SELECTION;
  const { baseUrl, token } = useWorkspace();
  const openExternal = useExternalLinkOpener();
  const panelId = useId();
  const desktop = isDesktopShell();
  const [history, setHistory] = useState(emptyHistory);
  const [replayHref, setReplayHref] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [allowedDesktopHref, setAllowedDesktopHref] = useState<string>();
  const registerRequestRef = useRef(0);

  const targetKey = JSON.stringify([baseUrl, state.url]);
  const [captureTarget, setCaptureTarget] = useState<string>();
  const [bridgeSession, setBridgeSession] = useState<PreviewBridgeSession>();
  const [readySession, setReadySession] = useState<PreviewBridgeSession>();
  const [bridgeFailed, setBridgeFailed] = useState(false);
  const [directLoaded, setDirectLoaded] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnostics, setDiagnostics] = useState<DiagnosticRounds>({
    current: [],
  });
  const [diagnosticRound, setDiagnosticRound] =
    useState<DiagnosticRound>('current');
  const [diagnosticFilter, setDiagnosticFilter] =
    useState<DiagnosticFilter>('all');
  const currentRouteHref = history.routes[history.index];
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const inspectButtonRef = useRef<HTMLButtonElement | null>(null);
  const consoleButtonRef = useRef<HTMLButtonElement | null>(null);
  const focusInspectAfterRemoveRef = useRef(false);
  const url = parseWebPreviewUrl(state.url, window.location.href, baseUrl);
  const layout = useWebPreviewViewport(state.viewport, !!url);
  const urlHref = url?.href;
  const targetOrigin = url?.origin;
  // The proxy listens on the daemon's loopback, but the frame resolves
  // localhost on the browser's machine. Check the active workspace too.
  const loopbackSupported = Boolean(
    url &&
      isLoopbackPreviewUrl(url) &&
      (desktop || isLocalDaemon()) &&
      isLoopbackPreviewUrl(new URL(baseUrl, window.location.href)),
  );
  const bridgeEnabled = loopbackSupported && captureTarget === targetKey;
  const bridgeReady =
    bridgeEnabled && !!bridgeSession && readySession === bridgeSession;
  const bridgeHref = replayHref ?? urlHref;

  const [captureMode, setCaptureMode] = useState<'inspect' | 'console'>(
    'console',
  );
  function startCapture(mode: 'inspect' | 'console') {
    setCaptureMode(mode);
    setInspecting(mode === 'inspect');
    setDiagnosticsOpen(mode === 'console');
    setBridgeFailed(false);
    setDirectLoaded(false);
    if (currentRouteHref) {
      setReplayHref(currentRouteHref);
    }
    setCaptureTarget(targetKey);
  }

  const stopCapture = useCallback((failed: boolean) => {
    setBridgeFailed(failed);
    setCaptureTarget(undefined);
    setInspecting(false);
    setDiagnosticsOpen(false);
    setDiagnostics({ current: [] });
    if (!failed) {
      setHistory(emptyHistory);
      setReplayHref(undefined);
    }
  }, []);

  function reload(index: number) {
    setDirectLoaded(false);
    if (bridgeEnabled) {
      const route = history.routes[index];
      if (route !== undefined) {
        setHistory({ ...history, index });
        setReplayHref(route);
        if (route !== currentRouteHref) {
          setDiagnostics({ current: [] });
          setDiagnosticRound('current');
          setDiagnosticFilter('all');
        }
      }
      setBridgeSession(undefined);
      setReadySession(undefined);
    } else {
      setBridgeFailed(false);
    }
    setRevision((value) => value + 1);
  }
  const effectiveHref =
    bridgeEnabled && bridgeSession ? bridgeSession.proxyUrl : urlHref;
  const iframeReady =
    (!bridgeEnabled || !!bridgeSession) &&
    (!desktop ||
      (effectiveHref !== undefined && allowedDesktopHref === effectiveHref));

  useEffect(() => {
    setDiagnostics(({ current }) =>
      bridgeEnabled && current.length
        ? { current: [], previous: current }
        : { current: [] },
    );
    setDiagnosticRound('current');
    setDiagnosticFilter('all');
  }, [revision, bridgeEnabled]);

  useEffect(() => {
    setDiagnostics({ current: [] });
    setDiagnosticRound('current');
    setDiagnosticFilter('all');
    setDirectLoaded(false);
    stopCapture(false);
  }, [state.url, baseUrl, stopCapture]);

  useEffect(() => {
    if (!bridgeEnabled || bridgeReady) return;
    const timer = window.setTimeout(() => stopCapture(true), 10_000);
    return () => window.clearTimeout(timer);
  }, [bridgeEnabled, bridgeSession, bridgeReady, revision, stopCapture]);

  useEffect(() => {
    if (!bridgeEnabled || !bridgeHref) return;
    const controller = new AbortController();
    let bridgeId: string | undefined;
    const release = (id: string) => {
      void deletePreviewBridgeSession(baseUrl, token, id).catch(() => {});
    };

    void createPreviewBridgeSession(
      baseUrl,
      token,
      bridgeHref,
      window.location.origin,
      controller.signal,
    )
      .then((session) => {
        if (controller.signal.aborted) return release(session.bridgeId);
        bridgeId = session.bridgeId;
        setBridgeSession(session);
      })
      .catch(() => {
        if (!controller.signal.aborted) stopCapture(true);
      });

    return () => {
      controller.abort();
      if (bridgeId) release(bridgeId);
      setBridgeSession(undefined);
      setReadySession(undefined);
    };
  }, [
    baseUrl,
    bridgeEnabled,
    // Refresh must mint a new session: the daemon evicts idle bridges, and a
    // session whose proxy is already gone would otherwise be reloaded as-is.
    revision,
    stopCapture,
    token,
    bridgeHref,
  ]);

  useEffect(() => {
    if (!desktop) {
      setAllowedDesktopHref(undefined);
      return;
    }
    const request = ++registerRequestRef.current;
    // Readiness granted by a superseded registration must not survive it, or
    // switching back to an earlier URL mounts before that URL re-registers.
    setAllowedDesktopHref(undefined);
    if (!effectiveHref) {
      void invokeDesktopPreviewOrigin(panelId, null)?.catch(() => {});
      return;
    }
    const pending = invokeDesktopPreviewOrigin(panelId, effectiveHref);
    if (!pending) {
      setAllowedDesktopHref(effectiveHref);
      return;
    }
    void pending
      .catch(() => {})
      .finally(() => {
        if (registerRequestRef.current === request) {
          setAllowedDesktopHref(effectiveHref);
        }
      });
  }, [desktop, effectiveHref, panelId]);

  useEffect(() => {
    if (!desktop) return undefined;
    return () => {
      registerRequestRef.current += 1;
      void invokeDesktopPreviewOrigin(panelId, null)?.catch(() => {});
    };
  }, [desktop, panelId]);

  const postInspectState = useCallback(
    (session: PreviewBridgeSession, enabled: boolean) => {
      iframeRef.current?.contentWindow?.postMessage(
        {
          channel: PREVIEW_BRIDGE_CHANNEL,
          nonce: session.nonce,
          type: 'set-inspect-mode',
          payload: { enabled },
        },
        session.proxyOrigin,
      );
    },
    [],
  );

  useEffect(() => {
    if (!bridgeSession) return;
    postInspectState(bridgeSession, inspecting);
  }, [bridgeSession, inspecting, postInspectState]);

  // The frame's own Escape handler only fires while the frame holds focus, and
  // focus leaves it on every pick and on a toolbar click, so the host cancels
  // here too; the effect above re-syncs the frame. This listens on window
  // bubble so closer Escape consumers run first, and defers editable targets a
  // macrotask for delayed keyboard-scope listeners.
  const panelRef = useRef<HTMLElement | null>(null);
  const portalRoot = useWebShellPortalRoot();
  const [panelVisible, setPanelVisible] = useState(true);
  const canPanelHandleEscape = useCallback(
    (event: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!panelEscapeAvailable(panel)) return false;
      if (hasOpenOverlay('popup') || hasOpenOverlay('modal')) return false;
      const target = previewEscapeTarget(event);
      if (isPreviewAddressDraftTarget(target)) return false;
      if (hasOpenOverlaySurface(portalRoot, target, panel)) return false;
      if (isEditableTarget(target) && !panelInOpenDrawer(panel!)) return false;
      return true;
    },
    [portalRoot],
  );

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return undefined;
    const updateVisibility = () => setPanelVisible(!panel.closest('[hidden]'));
    updateVisibility();
    if (typeof MutationObserver === 'undefined') return undefined;
    const observer = new MutationObserver(updateVisibility);
    let current: Element | null = panel;
    while (current) {
      observer.observe(current, {
        attributes: true,
        attributeFilter: ['hidden'],
      });
      current = current.parentElement;
    }
    return () => observer.disconnect();
  }, []);

  useOverlayLayer({
    band: 'drawer',
    active: inspecting && panelVisible,
    canHandleEscape: canPanelHandleEscape,
    onEscape: () => setInspecting(false),
  });

  useEffect(() => {
    if (!inspecting) return undefined;
    let disposed = false;
    const cancelTimers = new Set<number>();
    const onKeyDown = (event: KeyboardEvent) => {
      const panel = panelRef.current;
      const target = previewEscapeTarget(event);
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        isImeComposingEscape(event) ||
        isPreviewAddressDraftTarget(target) ||
        !panelEscapeAvailable(panel)
      ) {
        return;
      }
      if (hasOpenOverlaySurface(portalRoot, target, panel)) return;
      const cancelInspect = () => {
        if (disposed || event.defaultPrevented) return;
        event.preventDefault();
        setInspecting(false);
      };
      if (isEditableTarget(target) && !panelInOpenDrawer(panel!)) {
        const timer = window.setTimeout(() => {
          cancelTimers.delete(timer);
          cancelInspect();
        }, 0);
        cancelTimers.add(timer);
        return;
      }
      if (hasOpenOverlay()) {
        if (dispatchOverlayEscape(event)) return;
        if (!canPanelHandleEscape(event)) return;
      }
      cancelInspect();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      disposed = true;
      for (const timer of cancelTimers) window.clearTimeout(timer);
      cancelTimers.clear();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [inspecting, portalRoot, canPanelHandleEscape]);

  useEffect(() => {
    if (!bridgeSession || !targetOrigin) return;
    const displayUrl = (href: string) =>
      mapProxyHrefToTarget(href, bridgeSession.proxyOrigin, targetOrigin);
    const onMessage = (event: MessageEvent) => {
      const parsed = parsePreviewBridgeMessage(
        event,
        bridgeSession.proxyOrigin,
        bridgeSession.nonce,
        iframeRef.current?.contentWindow ?? null,
      );
      if (!parsed) return;
      if (
        parsed.type === 'bridge-ready' ||
        parsed.type === 'navigation-changed'
      ) {
        if (parsed.type === 'navigation-changed' && !bridgeReady) return;
        const route = parseWebPreviewUrl(
          displayUrl(parsed.payload.href),
          window.location.href,
          baseUrl,
        );
        if (route?.origin !== targetOrigin) return;
        setHistory((previous) => recordRoute(previous, route.href));
        if (parsed.type === 'bridge-ready') {
          setReadySession(bridgeSession);
          postInspectState(bridgeSession, inspecting);
        }
        return;
      }
      if (parsed.type === 'inspect-mode-changed') {
        setInspecting(parsed.payload.enabled);
        return;
      }
      if (parsed.type === 'diagnostic-event') {
        setDiagnostics((prev) =>
          recordDiagnostic(prev, parsed.payload, bridgeSession.proxyOrigin),
        );
        return;
      }
      if (parsed.type === 'element-picked') {
        if (!inspecting || !bridgeReady || !onAddSelection || full) return;
        if (!parsed.payload.keepInspecting) setInspecting(false);
        const tag = previewElementTag(
          parsed.payload,
          displayUrl(parsed.payload.url),
        );
        setSelection((items) => {
          const existing = items.findIndex((item) =>
            samePreviewSelection(item, tag),
          );
          if (existing >= 0) {
            return items.map((item, index) =>
              index === existing ? { ...tag, id: item.id } : item,
            );
          }
          return items.length < MAX_SELECTION ? [...items, tag] : items;
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [
    bridgeSession,
    bridgeReady,
    postInspectState,
    targetOrigin,
    baseUrl,
    inspecting,
    onAddSelection,
    full,
  ]);

  useEffect(() => {
    setSelection([]);
    setRequest('');
    setAddBlock(null);
  }, [bridgeSession]);

  useEffect(() => {
    setSelection([]);
    setRequest('');
    setAddBlock(null);
    setInspecting(false);
    focusInspectAfterRemoveRef.current = false;
  }, [selectionScope]);

  useEffect(() => {
    if (!addBlock) return undefined;
    const timer = window.setTimeout(
      () => setAddBlock(null),
      ADD_BLOCKED_NOTICE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [addBlock]);

  useEffect(() => {
    if (selection.length > 0 || !focusInspectAfterRemoveRef.current) return;
    focusInspectAfterRemoveRef.current = false;
    const inspectButton = inspectButtonRef.current;
    if (inspectButton && !inspectButton.disabled) inspectButton.focus();
    else consoleButtonRef.current?.focus();
  }, [selection.length]);

  useEffect(() => {
    if (full || !onAddSelection) setInspecting(false);
    if (!onAddSelection) setAddBlock(null);
  }, [full, onAddSelection]);

  const errorCount = diagnostics.current.reduce(
    (sum, item) => (item.kind === 'console-warn' ? sum : sum + item.count),
    0,
  );
  const activeDisplayUrl = (bridgeEnabled && currentRouteHref) || urlHref || '';
  const selectionError = addBlock
    ? addBlock.reason === 'draft-full'
      ? t('webPreview.draftFull')
      : addBlock.reason === 'command'
        ? t('webPreview.commandBlocked')
        : t('webPreview.addBlocked')
    : !onAddSelection
      ? t('webPreview.addBlocked')
      : undefined;

  return (
    <section
      ref={panelRef}
      className="flex h-full min-h-0 flex-col gap-3 bg-background text-foreground"
      data-web-shell-web-preview
      aria-label={t('webPreview.title')}
    >
      <PreviewAddress
        entry={state.url}
        href={activeDisplayUrl}
        baseUrl={baseUrl}
        onOpen={(href) => {
          if (href === activeDisplayUrl) {
            reload(history.index);
            return;
          }
          setDirectLoaded(false);
          setBridgeFailed(false);
          setDiagnostics({ current: [] });
          setHistory(emptyHistory);
          setReplayHref(undefined);
          setBridgeSession(undefined);
          setRevision((value) => value + 1);
          onChange({ ...state, url: href });
        }}
      />
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        {bridgeEnabled && history.routes.length > 1 && (
          <PreviewHistory
            index={history.index}
            count={history.routes.length}
            onGo={reload}
          />
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={!url}
          title={t('webPreview.refresh')}
          aria-label={t('webPreview.refresh')}
          onClick={() => reload(history.index)}
        >
          <RotateCwIcon />
        </Button>
        <WebPreviewViewport
          fixed={layout.fixed}
          label={layout.label}
          onChange={(viewport) => onChange({ ...state, viewport })}
        />
        {url && (
          <>
            <Button
              ref={inspectButtonRef}
              type="button"
              variant={inspecting && bridgeReady ? 'secondary' : 'ghost'}
              size="sm"
              disabled={!loopbackSupported || !onAddSelection || full}
              aria-pressed={inspecting && bridgeReady}
              title={
                loopbackSupported
                  ? inspecting
                    ? selectionLabels[language].hint
                    : t('webPreview.inspectHint')
                  : t('webPreview.inspectLoopbackOnly')
              }
              onClick={() => {
                if (!bridgeEnabled) {
                  startCapture('inspect');
                } else {
                  setCaptureMode('inspect');
                  setInspecting((value) => !value);
                }
              }}
            >
              <CrosshairIcon />
              {t('webPreview.inspect')}
            </Button>
            {loopbackSupported && (
              <Button
                ref={consoleButtonRef}
                type="button"
                variant={diagnosticsOpen ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={diagnosticsOpen}
                title={t('webPreview.diagnosticsHint')}
                onClick={() => {
                  if (!bridgeEnabled) startCapture('console');
                  else {
                    setCaptureMode('console');
                    setDiagnosticsOpen((value) => !value);
                  }
                }}
              >
                <AlertTriangleIcon />
                {t('webPreview.diagnostics')}
                {errorCount > 0 ? (
                  <span className="ms-1 rounded-full bg-destructive px-1.5 text-[10px] font-medium text-destructive-foreground">
                    {errorCount}
                  </span>
                ) : null}
              </Button>
            )}
            {bridgeEnabled && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                title={t('webPreview.stopCaptureHint')}
                onClick={() => stopCapture(false)}
              >
                <CircleStopIcon />
                {t('webPreview.stopCapture')}
              </Button>
            )}
            <WebPreviewCapture
              key={JSON.stringify([
                targetKey,
                activeDisplayUrl,
                selectionScope,
                bridgeEnabled,
              ])}
              active={active && iframeReady}
              frame={iframeRef}
              viewport={layout.ref}
              geometry={JSON.stringify([layout.label, layout.style])}
              revision={revision}
            />
            <Button asChild variant="ghost" size="sm" className="ms-auto">
              <a
                href={activeDisplayUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openExternal(event, activeDisplayUrl)}
              >
                <ArrowUpRightIcon />
                {t('webPreview.external')}
              </a>
            </Button>
          </>
        )}
      </div>
      {url && (
        <PreviewStatus
          key={`${targetKey}:${revision}:${bridgeEnabled}`}
          loading={!bridgeEnabled && !directLoaded}
          capturing={bridgeEnabled}
          ready={bridgeReady}
          local={loopbackSupported}
          onRetry={
            bridgeFailed &&
            loopbackSupported &&
            (captureMode === 'console' || onAddSelection || onInsertContext)
              ? () =>
                  startCapture(
                    captureMode === 'inspect' && !onAddSelection
                      ? 'console'
                      : captureMode,
                  )
              : undefined
          }
        />
      )}
      {diagnosticsOpen && bridgeReady && url ? (
        <PreviewDiagnosticsDrawer
          key={`${bridgeSession.bridgeId}:${revision}`}
          frame={iframeRef}
          session={bridgeSession}
          rounds={diagnostics}
          round={diagnosticRound}
          filter={diagnosticFilter}
          onRoundChange={setDiagnosticRound}
          onFilterChange={setDiagnosticFilter}
          onClear={() => {
            setDiagnostics({ current: [] });
            setDiagnosticRound('current');
            setDiagnosticFilter('all');
          }}
          onInsertContext={onInsertDraftContext ?? onInsertContext}
        />
      ) : null}
      {url ? (
        <div
          ref={layout.ref}
          className="min-h-60 min-w-0 flex-1 overflow-auto rounded-lg border border-border bg-muted"
          dir="ltr"
        >
          <div
            className="mx-auto h-full overflow-clip"
            style={layout.footprint}
          >
            {iframeReady && (
              <iframe
                key={
                  bridgeEnabled
                    ? `bridge:${bridgeSession?.bridgeId}:${revision}`
                    : `${url.href}:${revision}`
                }
                ref={iframeRef}
                title={t('webPreview.frame')}
                className="block h-full origin-top-left border-0 bg-white"
                style={layout.style}
                referrerPolicy="no-referrer"
                {...(bridgeEnabled && bridgeSession
                  ? {
                      inert: !bridgeReady,
                      onLoad: () => {
                        // A new document can reuse the frame without the injected script.
                        setReadySession(undefined);
                        iframeRef.current?.contentWindow?.postMessage(
                          {
                            channel: PREVIEW_BRIDGE_CHANNEL,
                            nonce: bridgeSession.nonce,
                            type: 'check-ready',
                          },
                          bridgeSession.proxyOrigin,
                        );
                      },
                      sandbox: 'allow-scripts allow-same-origin allow-forms',
                      src: bridgeSession.proxyUrl,
                    }
                  : {
                      srcDoc: webPreviewDocument(url, t('webPreview.page')),
                      onLoad: () => setDirectLoaded(true),
                    })}
              />
            )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-3 overflow-y-auto rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          <GlobeIcon className="size-8 shrink-0" />
          <WebPreviewServices
            sources={state.url ? undefined : previewSources}
            baseUrl={baseUrl}
            onOpen={(url) => onChange({ ...state, url })}
          />
        </div>
      )}
      {selection.length > 0 && bridgeEnabled && (
        <WebPreviewSelection
          items={selection}
          request={request}
          onRequestChange={(value) => {
            setRequest(value);
            setAddBlock(null);
          }}
          onRemove={(id) => {
            setAddBlock(null);
            const next = selection.filter((item) => item.id !== id);
            if (next.length === 0 && selection.length > 0) {
              focusInspectAfterRemoveRef.current = true;
            }
            setSelection(next);
          }}
          error={selectionError}
          errorKey={addBlock?.attempt}
          onAdd={
            onAddSelection &&
            ((requestText) => {
              const result = onAddSelection(selection, requestText);
              if (result !== true) {
                const reason: PreviewSelectionAddReason =
                  typeof result === 'string' ? result : 'unavailable';
                setAddBlock((current) => ({
                  reason,
                  attempt: (current?.attempt ?? 0) + 1,
                }));
                return;
              }
              setAddBlock(null);
              setInspecting(false);
              setSelection([]);
              setRequest('');
              focusInspectAfterRemoveRef.current = false;
            })
          }
        />
      )}
      {url && (
        <p className="shrink-0 text-xs text-muted-foreground">
          {inspecting && bridgeReady
            ? selectionLabels[language].hint
            : t('webPreview.live')}
        </p>
      )}
      <p className="shrink-0 text-xs text-muted-foreground">
        {t(
          !url
            ? 'webPreview.reachable'
            : bridgeReady
              ? 'webPreview.currentAddress'
              : 'webPreview.entryAddress',
        )}
      </p>
    </section>
  );
}
