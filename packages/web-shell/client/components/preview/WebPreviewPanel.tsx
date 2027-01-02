import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  CircleStopIcon,
  CrosshairIcon,
  GlobeIcon,
  MonitorIcon,
  RotateCwIcon,
  SendIcon,
  SmartphoneIcon,
  Trash2Icon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { isLocalDaemon, isLoopbackHostname } from '../../config/daemon';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { isDesktopShell } from '../../utils/externalOpen';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { WebPreviewServices } from './WebPreviewServices';
import type { PreviewSources } from './web-preview-services';
import {
  PREVIEW_BRIDGE_CHANNEL,
  appendPreviewDiagnostic,
  createPreviewBridgeSession,
  deletePreviewBridgeSession,
  formatDiagnosticsForComposer,
  formatPickedElementForComposer,
  parsePreviewBridgeMessage,
  type PreviewBridgeSession,
  type PreviewDiagnosticEvent,
} from './preview-bridge';
import {
  parseWebPreviewUrl,
  webPreviewDocument,
  type WebPreviewState,
} from './web-preview';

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
  // A proxied page can read its own inline bridge script and forge this href;
  // only a navigable URL may reach the "open externally" link.
  return /^https?:/i.test(proxyHref) ? proxyHref : '';
}

export function WebPreviewPanel({
  state,
  previewSources,
  onChange,
  onInsertContext,
}: {
  state: WebPreviewState;
  previewSources?: PreviewSources;
  onChange: (state: WebPreviewState) => void;
  onInsertContext?: (text: string) => void;
}) {
  const { t } = useI18n();
  const { baseUrl, token } = useWorkspace();
  const openExternal = useExternalLinkOpener();
  const panelId = useId();
  const desktop = isDesktopShell();
  const [address, setAddress] = useState(state.url);
  const [invalid, setInvalid] = useState(false);
  const [revision, setRevision] = useState(0);
  const [allowedDesktopHref, setAllowedDesktopHref] = useState<string>();
  const registerRequestRef = useRef(0);

  const [captureTarget, setCaptureTarget] = useState<string>();
  const [bridgeSession, setBridgeSession] = useState<PreviewBridgeSession>();
  const [readySession, setReadySession] = useState<PreviewBridgeSession>();
  const [bridgeError, setBridgeError] = useState<string>();
  const [inspecting, setInspecting] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnostics, setDiagnostics] = useState<PreviewDiagnosticEvent[]>([]);
  const [currentRouteHref, setCurrentRouteHref] = useState<string>();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const url = parseWebPreviewUrl(state.url, window.location.href, baseUrl);
  const urlHref = url?.href;
  const targetOrigin = url?.origin;
  // The proxy listens on the daemon's loopback, but the frame resolves
  // localhost on the browser's machine. Check the active workspace too.
  const loopbackSupported = Boolean(
    url &&
      isLoopbackHostname(url.hostname) &&
      (desktop || isLocalDaemon()) &&
      isLoopbackHostname(new URL(baseUrl, window.location.href).hostname),
  );
  const bridgeEnabled = loopbackSupported && captureTarget === state.url;
  const bridgeReady = !!bridgeSession && readySession === bridgeSession;
  const effectiveHref =
    bridgeEnabled && bridgeSession ? bridgeSession.proxyUrl : urlHref;
  const iframeReady =
    !desktop ||
    (effectiveHref !== undefined && allowedDesktopHref === effectiveHref);

  useEffect(() => {
    setAddress(state.url);
    setInvalid(false);
    setDiagnostics([]);
    setDiagnosticsOpen(false);
    setBridgeError(undefined);
    setCurrentRouteHref(undefined);
    setInspecting(false);
    setCaptureTarget(undefined);
  }, [state.url, baseUrl]);

  useEffect(() => {
    if (!bridgeSession || !iframeReady || bridgeReady) return;
    const timer = window.setTimeout(() => {
      setBridgeError(t('webPreview.bridgeFailed'));
      setCaptureTarget(undefined);
      setInspecting(false);
      setDiagnosticsOpen(false);
      setCurrentRouteHref(undefined);
    }, 10_000);
    return () => window.clearTimeout(timer);
  }, [bridgeSession, iframeReady, bridgeReady, t]);

  useEffect(() => {
    if (!bridgeEnabled || !urlHref) return;
    const controller = new AbortController();
    let bridgeId: string | undefined;
    const release = (id: string) => {
      void deletePreviewBridgeSession(baseUrl, token, id).catch(() => {});
    };
    setBridgeError(undefined);

    void createPreviewBridgeSession(
      baseUrl,
      token,
      urlHref,
      window.location.origin,
      controller.signal,
    )
      .then((session) => {
        if (controller.signal.aborted) return release(session.bridgeId);
        bridgeId = session.bridgeId;
        setBridgeSession(session);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setBridgeError(
          error instanceof Error ? error.message : t('webPreview.bridgeFailed'),
        );
        setCaptureTarget(undefined);
        setInspecting(false);
        setDiagnosticsOpen(false);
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
    t,
    token,
    urlHref,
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
        setCurrentRouteHref(displayUrl(parsed.payload.href));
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
        setDiagnostics((prev) => appendPreviewDiagnostic(prev, parsed.payload));
        return;
      }
      if (parsed.type === 'element-picked') {
        if (!inspecting || !bridgeReady) return;
        if (!parsed.payload.keepInspecting) {
          setInspecting(false);
        }
        onInsertContext?.(
          formatPickedElementForComposer(
            parsed.payload,
            displayUrl(parsed.payload.url),
          ),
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
    inspecting,
    onInsertContext,
  ]);

  const errorCount = diagnostics.filter(
    (item) => item.kind !== 'console-warn',
  ).length;
  const activeDisplayUrl = currentRouteHref || url?.href || '';

  return (
    <section
      className="flex h-full min-h-0 flex-col gap-3 bg-background text-foreground"
      data-web-shell-web-preview
      aria-label={t('webPreview.title')}
    >
      <form
        className="flex shrink-0 gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const next = parseWebPreviewUrl(
            address,
            window.location.href,
            baseUrl,
          );
          setInvalid(!next);
          if (!next) return;
          setAddress(next.href);
          setRevision((value) => value + 1);
          onChange({ ...state, url: next.href });
        }}
      >
        <Input
          aria-label={t('webPreview.address')}
          aria-invalid={invalid || (!!state.url && !url)}
          placeholder="http://localhost:3000"
          value={address}
          onChange={(event) => {
            setAddress(event.target.value);
            setInvalid(false);
          }}
          autoComplete="off"
          spellCheck={false}
        />
        <Button type="submit">{t('webPreview.open')}</Button>
      </form>
      {invalid || (state.url && !url) ? (
        <p role="alert" className="text-sm text-destructive">
          {t('webPreview.invalidUrl')}
        </p>
      ) : null}
      {bridgeError ? (
        <p role="alert" className="text-xs text-destructive">
          {bridgeError}
        </p>
      ) : null}
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={!url}
          title={t('webPreview.refresh')}
          aria-label={t('webPreview.refresh')}
          onClick={() => setRevision((value) => value + 1)}
        >
          <RotateCwIcon />
        </Button>
        {(['desktop', 'mobile'] as const).map((viewport) => (
          <Button
            key={viewport}
            type="button"
            variant={state.viewport === viewport ? 'secondary' : 'ghost'}
            size="icon"
            aria-pressed={state.viewport === viewport}
            title={t(`webPreview.${viewport}`)}
            aria-label={t(`webPreview.${viewport}`)}
            onClick={() => onChange({ ...state, viewport })}
          >
            {viewport === 'desktop' ? <MonitorIcon /> : <SmartphoneIcon />}
          </Button>
        ))}
        {url && (
          <>
            <Button
              type="button"
              variant={inspecting && bridgeReady ? 'secondary' : 'ghost'}
              size="sm"
              disabled={!loopbackSupported || !onInsertContext}
              aria-pressed={inspecting && bridgeReady}
              title={
                loopbackSupported
                  ? t('webPreview.inspectHint')
                  : t('webPreview.inspectLoopbackOnly')
              }
              onClick={() => {
                if (!bridgeEnabled) {
                  setCaptureTarget(state.url);
                  setInspecting(true);
                } else {
                  setInspecting((value) => !value);
                }
              }}
            >
              <CrosshairIcon />
              {t('webPreview.inspect')}
            </Button>
            {loopbackSupported && (
              <Button
                type="button"
                variant={diagnosticsOpen ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={diagnosticsOpen}
                title={t('webPreview.diagnosticsHint')}
                onClick={() => {
                  if (!bridgeEnabled) setCaptureTarget(state.url);
                  setDiagnosticsOpen((value) => !value);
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
                onClick={() => {
                  setInspecting(false);
                  setDiagnosticsOpen(false);
                  setCaptureTarget(undefined);
                  // The direct iframe is restored, so a route learned through
                  // the proxy no longer describes what is on screen.
                  setCurrentRouteHref(undefined);
                }}
              >
                <CircleStopIcon />
                {t('webPreview.stopCapture')}
              </Button>
            )}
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
      {diagnosticsOpen && bridgeReady && url ? (
        <div
          className="flex max-h-40 shrink-0 flex-col gap-1.5 overflow-hidden rounded-lg border border-border bg-muted/40 p-2 text-xs"
          data-web-shell-preview-diagnostics
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {t('webPreview.diagnostics')} ({diagnostics.length})
            </span>
            <div className="flex items-center gap-1">
              {onInsertContext && diagnostics.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    onInsertContext(
                      formatDiagnosticsForComposer(
                        diagnostics,
                        activeDisplayUrl,
                      ),
                    )
                  }
                >
                  <SendIcon />
                  {t('webPreview.sendDiagnostics')}
                </Button>
              )}
              {diagnostics.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  title={t('webPreview.clearDiagnostics')}
                  aria-label={t('webPreview.clearDiagnostics')}
                  onClick={() => setDiagnostics([])}
                >
                  <Trash2Icon />
                </Button>
              )}
            </div>
          </div>
          {diagnostics.length === 0 ? (
            <p className="text-muted-foreground">
              {t('webPreview.diagnosticsEmpty')}
            </p>
          ) : (
            <ul className="min-h-0 flex-1 space-y-1 overflow-auto font-mono text-[11px]">
              {diagnostics.map((item) => (
                <li
                  key={item.id}
                  className={
                    item.kind === 'console-warn'
                      ? 'text-muted-foreground'
                      : 'text-destructive'
                  }
                >
                  [{item.kind}] {item.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      {url ? (
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-muted">
          {iframeReady && (!bridgeEnabled || bridgeSession) && (
            <iframe
              key={
                bridgeEnabled
                  ? `bridge:${bridgeSession?.bridgeId}:${revision}`
                  : `${url.href}:${revision}`
              }
              title={t('webPreview.frame')}
              className="mx-auto block h-full border-0 bg-white"
              style={{ width: state.viewport === 'mobile' ? 390 : '100%' }}
              referrerPolicy="no-referrer"
              {...(bridgeEnabled && bridgeSession
                ? {
                    ref: iframeRef,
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
                : { srcDoc: webPreviewDocument(url, t('webPreview.page')) })}
            />
          )}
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
      {url && (
        <p className="shrink-0 text-xs text-muted-foreground">
          {inspecting && bridgeReady
            ? t('webPreview.inspectActive')
            : t('webPreview.live')}
        </p>
      )}
      <p className="shrink-0 text-xs text-muted-foreground">
        {t(url ? 'webPreview.fallback' : 'webPreview.reachable')}
      </p>
    </section>
  );
}
