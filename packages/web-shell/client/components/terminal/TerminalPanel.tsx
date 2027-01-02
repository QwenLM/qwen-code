/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { TerminalLinkActions } from './TerminalLinks';
import type { Terminal } from '@xterm/xterm';
import { Button } from '../ui/button';
import { TerminalToolbar } from './TerminalToolbar';
import { isCoarsePointerDevice } from '../../hooks/useIsTouchComposer';
import { useVisualViewportInset } from '../../hooks/useVisualViewportInset';
import { TerminalPreview, type TerminalBridge } from './TerminalAi';
import { TerminalSelection } from './TerminalSelection';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { usePresetId } from '../../themeContext';
import { presets } from '../../themes/presets';
import { getDaemonToken } from '../../config/daemon';
import { useI18n } from '../../i18n';
import { terminalResources } from '../../i18n/terminal-resources';
import { useWebShellPortalRoot } from '../../portalRoot';
import { findDaemonAvailability } from '../../daemon/availability.js';
import { useDaemonAvailabilityController } from '../../daemon/availability-context.js';
import {
  CONTROL_FRAME_PREFIX,
  PTY_CAPACITY_LIMIT_CODE,
  TERMINAL_CREATING_CLOSE_REASON,
  xtermTheme,
  NON_RETRYABLE_CLOSE_CODES,
  RECONNECT_INITIAL_MS,
  RECONNECT_MAX_MS,
  WS_AUTH_SUBPROTOCOL,
  WS_BEARER_SUBPROTOCOL_PREFIX,
} from './terminal-protocol';
import { TerminalSurface } from './terminal-surface';
import { useTerminalRuntime } from './use-terminal-runtime';

interface TerminalPanelProps {
  /** Stable id shared with the backend PTY session; reconnects reuse it. */
  terminalId: string;
  cwd?: string;
  active?: boolean;
  enabled?: boolean;
  unavailable?: boolean;
  onUnavailable?: (
    id: string,
    unavailable: boolean,
    replayedExit?: boolean,
  ) => void;
  onRestart?: (id: string) => void;
  bridge?: TerminalBridge;
  links?: TerminalLinkActions;
  focusRef?: React.Ref<() => void>;
  onLive?: (id: string) => () => void;
  onManage?: (trigger?: HTMLElement) => void;
}

const releaseCallbacks = new Map<string, () => void>();

export function releaseWebTerminal(terminalId: string): void {
  releaseCallbacks.get(terminalId)?.();
}

export function releaseDetachedWebTerminal(
  baseUrl: string,
  terminalId: string,
  cwd?: string,
): void {
  releaseTerminal(
    baseUrl,
    terminalId,
    cwd,
    findDaemonAvailability(baseUrl, getDaemonToken()),
    wsProtocols(),
  );
}

function releaseTerminal(
  baseUrl: string,
  terminalId: string,
  cwd: string | undefined,
  availability: ReturnType<typeof findDaemonAvailability>,
  protocols: string[],
): void {
  let attempts = 0;
  function connect() {
    if (availability && availability.getSnapshot() !== 'available') {
      void availability
        .waitUntilAvailable()
        .then(connect)
        .catch(() => {});
      return;
    }
    attempts += 1;
    const ws = new WebSocket(
      buildWsUrl(baseUrl, terminalId, cwd, true),
      protocols,
    );
    ws.onopen = () => {
      ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
    };
    ws.onerror = () => ws.close();
    ws.onclose = async (event) => {
      if (event.code === 4004 || attempts >= 3) return;
      if (availability) await availability.check();
      setTimeout(connect, RECONNECT_INITIAL_MS);
    };
  }
  connect();
}

// Browsers cannot set Authorization on a WebSocket. The daemon decodes this
// bearer subprotocol during the upgrade; keep the prefix in sync with it
// (see packages/serve/src/acp-http/index.ts).
function bearerSubprotocol(token: string): string {
  const bytes = new TextEncoder().encode(token);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${WS_BEARER_SUBPROTOCOL_PREFIX}${b64}`;
}

function wsProtocols(): string[] {
  const token = getDaemonToken();
  return token ? [WS_AUTH_SUBPROTOCOL, bearerSubprotocol(token)] : [];
}

function buildWsUrl(
  baseUrl: string,
  terminalId: string,
  cwd: string | undefined,
  release = false,
): string {
  const base = new URL(baseUrl);
  const url = new URL(
    'terminal',
    `${base.origin}${base.pathname.replace(/\/?$/, '/')}`,
  );
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('terminalId', terminalId);
  url.searchParams.set('replay', '1');
  if (cwd) url.searchParams.set('cwd', cwd);
  if (release) url.searchParams.set('release', '1');
  return url.toString();
}

export function TerminalPanel({
  terminalId,
  cwd,
  active = true,
  enabled = true,
  unavailable = false,
  onUnavailable,
  onRestart,
  bridge,
  links,
  focusRef,
  onLive,
  onManage,
}: TerminalPanelProps) {
  const [capacity, setCapacity] = useState<'limit' | 'busy'>();
  const [status, setStatus] = useState<
    | 'connecting'
    | 'restoring'
    | 'connected'
    | 'reconnecting'
    | 'failed'
    | 'exited'
  >('connecting');
  const [exitCode, setExitCode] = useState('?');
  const [checkingAvailability, setCheckingAvailability] = useState(false);
  const [term, setTerm] = useState<Terminal | null>(null);
  const [overlayCopiedSignal, setOverlayCopiedSignal] = useState(0);
  const theme = presets[usePresetId()].terminal;
  const { baseUrl } = useWorkspace();
  const { t, language } = useI18n();
  const portalRoot = useWebShellPortalRoot();
  const portalRootRef = useRef(portalRoot);
  portalRootRef.current = portalRoot;
  const availability = useDaemonAvailabilityController();
  const runtime = useTerminalRuntime(enabled);
  const [touch] = useState(isCoarsePointerDevice);
  const panelRef = useRef<HTMLDivElement | null>(null);
  useVisualViewportInset(panelRef, touch && active);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const overlayPresentRef = useRef(false);
  const surfaceRef = useRef<TerminalSurface | null>(null);
  useImperativeHandle(
    focusRef,
    () => () => {
      if (touch || !active) return;
      const overlay = overlayRef.current;
      if (overlay?.firstElementChild) {
        const target =
          overlay.querySelector<HTMLElement>('textarea') ??
          overlay.querySelector<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled])',
          ) ??
          overlay.querySelector<HTMLElement>(
            '[tabindex]:not([tabindex="-1"])',
          ) ??
          (overlay.firstElementChild as HTMLElement | null);
        target?.focus();
        return;
      }
      surfaceRef.current?.focus();
    },
    [touch, active],
  );
  const overlayOwnsFocus = () =>
    typeof document !== 'undefined' &&
    (overlayRef.current?.contains(document.activeElement) ?? false);
  const wsRef = useRef<WebSocket | null>(null);
  const retryRef = useRef<(() => void) | null>(null);
  const unavailableRef = useRef(onUnavailable);
  unavailableRef.current = onUnavailable;
  const liveRef = useRef(onLive);
  liveRef.current = onLive;
  const unavailableSeenRef = useRef(unavailable);
  if (unavailable) unavailableSeenRef.current = true;
  const activeRef = useRef(active);
  activeRef.current = active;
  // The mount effect does not re-run on a language switch, so hand the surface
  // a live translator rather than the effect-captured one (R1-1).
  const tRef = useRef(t);
  tRef.current = t;

  // Follow web-shell theme switches without rebuilding the terminal or
  // dropping the WebSocket connection.
  useEffect(() => {
    surfaceRef.current?.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (!runtime || runtime === 'failed' || unavailableSeenRef.current) {
      const release = () =>
        releaseDetachedWebTerminal(baseUrl, terminalId, cwd);
      releaseCallbacks.set(terminalId, release);
      return () => {
        if (releaseCallbacks.get(terminalId) === release) {
          releaseCallbacks.delete(terminalId);
        }
      };
    }
    const container = containerRef.current;
    if (!container) return;
    setCheckingAvailability(false);

    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectDelay = RECONNECT_INITIAL_MS;
    let connectionAttempt = 0;
    let releaseRequested = false;
    let releaseFallbackStarted = false;

    let inputPaused = false;
    let exitedAtSnapshot = false;
    let unregisterLive: (() => void) | undefined;
    const markUnavailable = (replayedExit = false) => {
      unavailableSeenRef.current = true;
      surface.markEnded();
      if (replayedExit) unavailableRef.current?.(terminalId, true, true);
      else unavailableRef.current?.(terminalId, true);
    };
    const surface = new TerminalSurface({
      runtime,
      container,
      theme,
      portalRoot: () => portalRootRef.current,
      translate: () => tRef.current,
      getSocket: () => wsRef.current,
      sendInput: (data) => {
        const ws = wsRef.current;
        if (!inputPaused && ws?.readyState === WebSocket.OPEN) {
          ws.send(new TextEncoder().encode(data));
        }
      },
      isActive: () => activeRef.current,
      shouldRestoreFocus: () =>
        activeRef.current && !overlayOwnsFocus() && !touch,
      onSnapshot: (_replay, exited) => {
        exitedAtSnapshot = exited;
        if (!exited) unregisterLive = liveRef.current?.(terminalId);
      },
      onReady: (next) => {
        reconnectDelay = RECONNECT_INITIAL_MS;
        setTerm(next);
        if (
          !inputPaused &&
          !surface.ended &&
          wsRef.current?.readyState === WebSocket.OPEN
        )
          setStatus('connected');
      },
      onExit: (code) => {
        markUnavailable(exitedAtSnapshot);
        setExitCode(code);
        setStatus('exited');
      },
      onFailure: (message) => {
        setCapacity(
          typeof message === 'string' &&
            message.includes(PTY_CAPACITY_LIMIT_CODE)
            ? 'limit'
            : undefined,
        );
        // The close code, not the error frame, determines whether to retry.
        inputPaused = true;
        setStatus('failed');
      },
      onProtocolMismatch: () => {
        markUnavailable();
        setStatus('failed');
        // The mismatch branch already released this PTY; keep release()
        // from opening a second, release-only socket.
        releaseRequested = true;
      },
    });
    surfaceRef.current = surface;
    setTerm(surface.terminal);
    setStatus('connecting');

    const initialTerm = surface.terminal;
    requestAnimationFrame(() => {
      try {
        surface.fit();
        surface.sendResize();
      } catch {
        requestAnimationFrame(() => {
          if (surface.terminal !== initialTerm) return;
          try {
            surface.fit();
            surface.sendResize();
          } catch {
            // The panel may have been removed before the retry.
          }
        });
      }
    });

    const protocols = wsProtocols();

    function startReleaseFallback() {
      if (releaseFallbackStarted) return;
      releaseFallbackStarted = true;
      releaseTerminal(baseUrl, terminalId, cwd, availability, protocols);
    }

    const resumeController = new AbortController();
    let waitingForDaemon = false;
    function connect() {
      if (disposed || releaseRequested || wsRef.current) return;
      if (availability && availability.getSnapshot() !== 'available') {
        if (waitingForDaemon) return;
        waitingForDaemon = true;
        setStatus('reconnecting');
        surface.writeReconnectNotice();
        void availability
          .waitUntilAvailable(resumeController.signal)
          .then(() => {
            waitingForDaemon = false;
            if (!disposed && !releaseRequested) connect();
          })
          .catch(() => {});
        return;
      }
      const ws = new WebSocket(
        buildWsUrl(baseUrl, terminalId, cwd, false),
        protocols.length > 0 ? protocols : undefined,
      );
      const attempt = ++connectionAttempt;
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      let awaitingFirstFrame = false;
      ws.onopen = () => {
        if (releaseRequested) {
          ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
          ws.close();
          return;
        }
        if (disposed) {
          ws.close();
          return;
        }
        if (wsRef.current !== ws) return;
        awaitingFirstFrame = true;
        inputPaused = false;
        setStatus('restoring');
        surface.armSnapshot();
        surface.sendResize();
      };

      ws.onmessage = (event) => {
        if (disposed || wsRef.current !== ws) return;
        if (awaitingFirstFrame) {
          awaitingFirstFrame = false;
          setCapacity(undefined);
        }
        surface.handleMessage(event, ws);
      };

      ws.onerror = () => {
        // Errors surface through close; reconnect is handled there.
      };

      ws.onclose = async (event) => {
        if (releaseRequested) {
          if (!NON_RETRYABLE_CLOSE_CODES.has(event.code))
            startReleaseFallback();
          return;
        }
        if (disposed || wsRef.current !== ws) return;
        unregisterLive?.();
        unregisterLive = undefined;
        if (surface.ended) return;
        // WebKit can expose a pre-snapshot 1013 as an abnormal close (1006).
        if (
          awaitingFirstFrame &&
          (event.code === 1006 ||
            (event.code === 1013 &&
              (!event.reason ||
                event.reason === TERMINAL_CREATING_CLOSE_REASON)))
        )
          setCapacity('busy');
        if (NON_RETRYABLE_CLOSE_CODES.has(event.code)) {
          markUnavailable();
          setStatus('failed');
          return;
        }
        wsRef.current = null;
        setStatus('reconnecting');
        surface.abortRestore();
        surface.writeReconnectNotice();
        if (availability) await availability.check();
        if (disposed || releaseRequested || attempt !== connectionAttempt)
          return;
        if (availability && availability.getSnapshot() !== 'available') {
          reconnectDelay = RECONNECT_INITIAL_MS;
          connect();
          return;
        }
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          connect();
        }, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
      };
    }

    const reconnectNow = () => {
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      reconnectDelay = RECONNECT_INITIAL_MS;
      const pending = wsRef.current;
      if (pending) {
        wsRef.current = null;
        pending.close();
      }
      connect();
    };
    let checkingProbe = false;
    retryRef.current = () => {
      if (availability && availability.getSnapshot() !== 'available') {
        if (checkingProbe) return;
        checkingProbe = true;
        setCheckingAvailability(true);
        void Promise.resolve(availability.check(true))
          .catch(() => {})
          .finally(() => {
            checkingProbe = false;
            if (!disposed) setCheckingAvailability(false);
          });
        return;
      }
      reconnectNow();
    };
    const handleOnline = () => {
      if (reconnectTimer !== undefined) reconnectNow();
    };
    const hasWindowOnline =
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function';
    if (hasWindowOnline) window.addEventListener('online', handleOnline);

    const unsubscribeAvailability = availability?.subscribe(() => {
      if (availability.getSnapshot() !== 'available') wsRef.current?.close();
    });
    const connectFrame = requestAnimationFrame(() => connect());

    const release = () => {
      if (releaseRequested) return;
      releaseRequested = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
        ws.close();
      } else if (!ws || ws.readyState !== WebSocket.CONNECTING) {
        startReleaseFallback();
      }
    };
    releaseCallbacks.set(terminalId, release);

    if (activeRef.current && !touch && !overlayOwnsFocus()) surface.focus();

    return () => {
      disposed = true;
      unregisterLive?.();
      resumeController.abort();
      if (hasWindowOnline) window.removeEventListener('online', handleOnline);
      unsubscribeAvailability?.();
      if (releaseCallbacks.get(terminalId) === release) {
        releaseCallbacks.delete(terminalId);
      }
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      cancelAnimationFrame(connectFrame);
      setTerm(null);
      surface.dispose();
      if (
        !releaseRequested ||
        wsRef.current?.readyState !== WebSocket.CONNECTING
      ) {
        wsRef.current?.close();
      }
      surfaceRef.current = null;
      wsRef.current = null;
      retryRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, runtime, availability, terminalId, cwd, baseUrl]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (active) {
      try {
        surface?.fit();
        surface?.refresh();
        surface?.sendResize();
      } catch {
        // The panel may be changing visibility while it unmounts.
      }
      if (!touch && !overlayOwnsFocus()) surface?.focus();
    } else {
      surface?.blur();
    }
  }, [active, touch]);

  useEffect(() => {
    const present = !!overlayRef.current?.firstElementChild;
    const wasPresent = overlayPresentRef.current;
    overlayPresentRef.current = present;
    if (
      wasPresent &&
      !present &&
      !touch &&
      activeRef.current &&
      typeof document !== 'undefined' &&
      (document.activeElement === document.body ||
        document.activeElement === null)
    ) {
      surfaceRef.current?.focus();
    }
  }, [active, bridge, bridge?.command, term, links, touch]);

  return (
    <div
      ref={panelRef}
      data-web-terminal
      data-vaul-no-drag
      style={{
        paddingBottom: touch
          ? 'var(--web-shell-visual-viewport-inset-bottom, 0px)'
          : undefined,
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        background: xtermTheme(theme).background,
      }}
    >
      {runtime && runtime !== 'failed' && <style>{runtime.styles}</style>}
      {runtime && runtime !== 'failed' && term && (
        <TerminalToolbar
          term={term}
          touch={touch}
          SearchAddon={runtime.SearchAddon}
          cwd={cwd}
          active={active}
          status={status}
          scopeRef={panelRef}
          onOverlayCopied={() => setOverlayCopiedSignal((value) => value + 1)}
        >
          <span role="status" data-terminal-status={status}>
            {status === 'exited'
              ? t('terminal.notice.exited', { exitCode })
              : t(`terminal.surface.${status}`)}
          </span>
          {!unavailableSeenRef.current &&
            (status === 'failed' || status === 'reconnecting') && (
              <Button
                size="xs"
                variant="outline"
                className={touch ? 'h-[44px] min-w-[44px]' : undefined}
                disabled={checkingAvailability}
                onClick={() => {
                  setCapacity((current) =>
                    current === 'busy' ? current : undefined,
                  );
                  retryRef.current?.();
                }}
              >
                {t('common.retry')}
              </Button>
            )}
        </TerminalToolbar>
      )}
      {active &&
        capacity &&
        (capacity === 'limit'
          ? status === 'failed'
          : status === 'connecting' ||
            status === 'reconnecting' ||
            status === 'restoring') && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 bg-muted p-2 text-sm text-foreground"
          >
            <span className="flex-[1_1_12rem]">
              {terminalResources[language][capacity]}
            </span>
            {onManage && (
              <Button
                size="sm"
                variant="outline"
                className={touch ? 'h-[44px] min-w-[44px]' : undefined}
                onClick={(event) => onManage(event.currentTarget)}
              >
                {terminalResources[language].manage}
              </Button>
            )}
          </div>
        )}
      {runtime === 'failed' && (
        <Button
          size="xs"
          className={touch ? 'h-[44px] min-w-[44px]' : undefined}
          onClick={() => window.location.reload()}
        >
          {t('common.retry')}
        </Button>
      )}
      {unavailableSeenRef.current && onRestart && (
        <div className="flex items-center gap-1 border-b border-border bg-background px-2 py-1 text-xs text-foreground">
          <Button
            size="xs"
            className={touch ? 'h-[44px] min-w-[44px]' : undefined}
            aria-label={t('terminal.surface.restart')}
            onClick={() => onRestart(terminalId)}
          >
            {t('terminal.surface.restart')}
          </Button>
        </div>
      )}
      <div
        data-terminal-viewport
        data-vaul-no-drag=""
        style={{
          flex: 1,
          position: 'relative',
          overflow: 'hidden',
          padding: '0.25rem 0.5rem',
        }}
      >
        <div
          ref={containerRef}
          data-terminal-container
          style={{ height: '100%' }}
        >
          {unavailableSeenRef.current &&
          !surfaceRef.current &&
          runtime !== 'failed' ? (
            <div role="status">{t('terminal.notice.lost')}</div>
          ) : (
            enabled &&
            (!runtime || runtime === 'failed') && (
              <div role={runtime === 'failed' ? 'alert' : 'status'}>
                {t(
                  runtime === 'failed'
                    ? 'common.failedToLoad'
                    : 'common.loading',
                )}
              </div>
            )
          )}
        </div>
        {active && (bridge || links) && (
          <div
            ref={overlayRef}
            data-terminal-ai
            onFocusCapture={() => {
              overlayPresentRef.current = true;
            }}
          >
            {bridge?.command !== undefined ? (
              <TerminalPreview
                key={bridge.revision ?? bridge.command}
                bridge={bridge}
                term={status === 'connected' ? term : null}
                focusTerminal={() => surfaceRef.current?.focus()}
                fill={(text) => {
                  const ws = wsRef.current;
                  const surface = surfaceRef.current;
                  if (
                    !term ||
                    !surface ||
                    surface.ended ||
                    surface.terminal !== term ||
                    ws?.readyState !== WebSocket.OPEN
                  )
                    return false;
                  ws.send(new TextEncoder().encode(text));
                  surface.focus();
                  return true;
                }}
              />
            ) : (
              term && (
                <TerminalSelection
                  term={term}
                  composer={bridge?.composer}
                  copiedSignal={overlayCopiedSignal}
                  links={links}
                />
              )
            )}
          </div>
        )}
      </div>
    </div>
  );
}
