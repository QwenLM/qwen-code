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
import { PreviewDiagnosticsDrawer } from './PreviewDiagnosticsDrawer';
import {
  parseWebPreviewUrl,
  webPreviewDocument,
  type WebPreviewState,
} from './web-preview';
import {
  useWebPreviewViewport,
  WebPreviewViewport,
} from './WebPreviewViewport';
import { PreviewVersion } from './PreviewVersion';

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

function recordRoute(history: typeof emptyHistory, href: string) {
  if (history.routes[history.index] === href) return history;
  const routes = [...history.routes.slice(0, history.index + 1), href].slice(
    -50,
  );
  return { routes, index: routes.length - 1 };
}

export function WebPreviewPanel({
  active = true,
  state,
  previewSources,
  onChange,
  onInsertContext,
  onAddSelection,
}: {
  active?: boolean;
  onAddSelection?: AddPreviewSelection;
  state: WebPreviewState;
  previewSources?: PreviewSources;
  onChange: (state: WebPreviewState) => void;
  onInsertContext?: (text: string) => void;
}) {
  const { t, language } = useI18n();
  const [selection, setSelection] = useState<
    Array<ReturnType<typeof previewElementTag>>
  >([]);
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
  const currentRouteHref = history.routes[history.index];
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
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
    setCaptureTarget(targetKey);
  }

  const stopCapture = useCallback((failed: boolean) => {
    setBridgeFailed(failed);
    setCaptureTarget(undefined);
    setInspecting(false);
    setDiagnosticsOpen(false);
    setHistory(emptyHistory);
    setReplayHref(undefined);
  }, []);

  function reload(index: number) {
    setDirectLoaded(false);
    if (bridgeEnabled) {
      if (bridgeReady) {
        setHistory({ ...history, index });
        setReplayHref(history.routes[index]);
      }
      setBridgeSession(undefined);
      setReadySession(undefined);
    }
    setRevision((value) => value + 1);
  }
  const effectiveHref =
    bridgeEnabled && bridgeSession ? bridgeSession.proxyUrl : urlHref;
  const iframeReady =
    !desktop ||
    (effectiveHref !== undefined && allowedDesktopHref === effectiveHref);

  useEffect(() => {
    setDiagnostics(({ current }) =>
      bridgeEnabled && current.length
        ? { current: [], previous: current }
        : { current: [] },
    );
  }, [revision, bridgeEnabled]);

  useEffect(() => {
    setDiagnostics({ current: [] });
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
  // here too; the effect above re-syncs the frame.
  useEffect(() => {
    if (!inspecting) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setInspecting(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [inspecting]);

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
        setSelection((items) =>
          items.length < MAX_SELECTION ? [...items, tag] : items,
        );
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
  }, [bridgeSession]);

  useEffect(() => {
    if (full || !onAddSelection) setInspecting(false);
  }, [full, onAddSelection]);

  const errorCount = diagnostics.current.reduce(
    (sum, item) => (item.kind === 'console-warn' ? sum : sum + item.count),
    0,
  );
  const activeDisplayUrl = (bridgeReady && currentRouteHref) || urlHref || '';

  return (
    <section
      className="@container flex h-full min-h-0 flex-col gap-1.5 overflow-y-auto bg-background text-foreground"
      data-web-shell-web-preview
      aria-label={t('webPreview.title')}
    >
      <PreviewAddress
        key={targetKey}
        entry={state.url}
        href={activeDisplayUrl}
        baseUrl={baseUrl}
        onOpen={(href) => {
          setDirectLoaded(false);
          setBridgeFailed(false);
          setHistory(emptyHistory);
          setReplayHref(undefined);
          setBridgeSession(undefined);
          setRevision((value) => value + 1);
          onChange({ ...state, url: href });
        }}
      />
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        {bridgeReady && (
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
              type="button"
              variant={inspecting && bridgeReady ? 'secondary' : 'ghost'}
              size="sm"
              disabled={!loopbackSupported || !onAddSelection || full}
              aria-pressed={inspecting && bridgeReady}
              title={
                loopbackSupported
                  ? selectionLabels[language].hint
                  : t('webPreview.inspectLoopbackOnly')
              }
              onClick={() => {
                if (!bridgeEnabled) {
                  startCapture('inspect');
                } else {
                  setInspecting((value) => !value);
                }
              }}
            >
              <CrosshairIcon />
              <span className="sr-only @[640px]:not-sr-only">
                {t('webPreview.inspect')}
              </span>
            </Button>
            {loopbackSupported && (
              <Button
                type="button"
                variant={diagnosticsOpen ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={diagnosticsOpen}
                title={t('webPreview.diagnosticsHint')}
                onClick={() => {
                  if (!bridgeEnabled) startCapture('console');
                  else setDiagnosticsOpen((value) => !value);
                }}
              >
                <AlertTriangleIcon />
                <span className="sr-only @[640px]:not-sr-only">
                  {t('webPreview.diagnostics')}
                </span>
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
                <span className="sr-only @[640px]:not-sr-only">
                  {t('webPreview.stopCapture')}
                </span>
              </Button>
            )}
            {iframeReady && (!bridgeEnabled || bridgeSession) && (
              <WebPreviewCapture
                active={active}
                key={`${targetKey}:${revision}:${bridgeEnabled}`}
                frame={iframeRef}
              />
            )}
            <Button asChild variant="ghost" size="sm" className="ms-auto">
              <a
                title={t('webPreview.external')}
                href={activeDisplayUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openExternal(event, activeDisplayUrl)}
              >
                <ArrowUpRightIcon />
                <span className="sr-only @[640px]:not-sr-only">
                  {t('webPreview.external')}
                </span>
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
            (captureMode === 'console' || onAddSelection)
              ? () => startCapture(captureMode)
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
          onClear={() => setDiagnostics({ current: [] })}
          onInsertContext={onInsertContext}
        />
      ) : null}
      {url && <PreviewVersion />}
      {url ? (
        <div
          ref={layout.ref}
          className="min-h-0 min-w-0 flex-1 overflow-auto rounded-lg border border-border bg-muted"
          dir="ltr"
        >
          <div
            className="mx-auto h-full overflow-clip"
            style={layout.footprint}
          >
            {iframeReady && (!bridgeEnabled || bridgeSession) && (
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
          onRemove={(id) =>
            setSelection((items) => items.filter((item) => item.id !== id))
          }
          onAdd={
            onAddSelection &&
            ((request) => {
              if (!onAddSelection(selection, request)) return;
              setInspecting(false);
              setSelection([]);
            })
          }
        />
      )}
      {(!url || (inspecting && bridgeReady)) && (
        <p className="shrink-0 text-xs text-muted-foreground">
          {url ? selectionLabels[language].hint : t('webPreview.reachable')}
        </p>
      )}
    </section>
  );
}
