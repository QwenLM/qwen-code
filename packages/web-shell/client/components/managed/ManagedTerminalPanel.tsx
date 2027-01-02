/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import { usePresetId } from '../../themeContext';
import { presets } from '../../themes/presets';
import { useI18n } from '../../i18n';
import { useWebShellPortalRoot } from '../../portalRoot';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../ui/dialog';
import {
  CONTROL_FRAME_PREFIX,
  xtermTheme,
  NON_RETRYABLE_CLOSE_CODES,
  RECONNECT_INITIAL_MS,
  RECONNECT_MAX_MS,
} from '../terminal/terminal-protocol';
import { TerminalSurface } from '../terminal/terminal-surface';
import { useTerminalRuntime } from '../terminal/use-terminal-runtime';
import { managedTerminalProtocols } from './managed-terminal-protocol';
import type { ManagedAgentTerminalProvider } from './managed-agent-provider';

interface ManagedTerminalPanelProps {
  terminal: ManagedAgentTerminalProvider;
  sessionId: string;
  terminalId: string;
  clientId: string;
  onClose(): void;
  restoreFocus(): void;
  /** Render directly inside the shared right panel without a modal Dialog. */
  embedded?: boolean;
  /** True when the embedded terminal tab is currently visible. */
  active?: boolean;
  /**
   * Whether unmounting should send a `{ type: 'release' }` frame to destroy
   * the remote PTY. Defaults to `!embedded` so embedded tabs detach on
   * session/mode/panel switches and release only on explicit tab close.
   */
  releaseOnUnmount?: boolean;
  /** Registers an imperative release callback invoked on explicit tab close. */
  onRegisterRelease?: (release: (() => void) | null) => void;
}

interface ManagedTerminalSurfaceProps {
  terminal: ManagedAgentTerminalProvider;
  sessionId: string;
  terminalId: string;
  clientId: string;
  active?: boolean;
  releaseOnUnmount: boolean;
  onRegisterRelease?: (release: (() => void) | null) => void;
}

function admissionRefused(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { status?: unknown }).status;
  // 401 is a credential refresh, not a refusal: the ticket POST re-derives its
  // headers on every attempt, so an expired short-lived token admits on the
  // next try once the host refreshes — never a terminal condition (the same
  // contract isAuthFailure documents in managed-request-error.ts).
  if (status === 401) return false;
  // 400 is a malformed identity (invalid Session/terminal id) and 403 a
  // permanent role refusal (only a Workspace operator may open a terminal),
  // 404 a gone Session/terminal; all are terminal — retrying cannot fix them.
  if (status === 400 || status === 403 || status === 404) return true;
  // 409 workspace_unavailable is deliberately retryable: it also answers a
  // binding that is not READY yet (bootstrapping or being replaced), which is
  // transient. Any other 409 (e.g. session_operation_active on a closed
  // Session) is a permanent answer, not a hiccup, so it must not retry forever.
  if (status === 409) {
    return (error as { code?: unknown }).code !== 'workspace_unavailable';
  }
  return false;
}

function ManagedTerminalSurface({
  terminal,
  sessionId,
  terminalId,
  clientId,
  active = true,
  releaseOnUnmount,
  onRegisterRelease,
}: ManagedTerminalSurfaceProps) {
  const theme = presets[usePresetId()].terminal;
  const { t } = useI18n();
  const portalRoot = useWebShellPortalRoot();
  const portalRootRef = useRef(portalRoot);
  portalRootRef.current = portalRoot;
  const runtime = useTerminalRuntime();
  const tRef = useRef(t);
  tRef.current = t;
  const releaseOnUnmountRef = useRef(releaseOnUnmount);
  releaseOnUnmountRef.current = releaseOnUnmount;
  const onRegisterReleaseRef = useRef(onRegisterRelease);
  onRegisterReleaseRef.current = onRegisterRelease;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<TerminalSurface | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    surfaceRef.current?.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => {
      try {
        surfaceRef.current?.fit();
        surfaceRef.current?.sendResize();
      } catch {
        // Container may still be hidden during layout transitions.
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !runtime || runtime === 'failed') return;

    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectDelay = RECONNECT_INITIAL_MS;
    let ticketRequest: AbortController | undefined;
    let releaseRequested = false;
    let releaseDelivered = false;
    let releaseFallbackStarted = false;
    let connectStarted = false;

    const surface = new TerminalSurface({
      runtime,
      container,
      theme,
      portalRoot: () => portalRootRef.current,
      translate: () => tRef.current,
      getSocket: () => wsRef.current,
      sendInput: (data) => {
        const ws = wsRef.current;
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(new TextEncoder().encode(data));
        }
      },
      allowRestoreAfterClose: true,
      onSnapshot: () => {
        // A delivered snapshot proves the worker is responsive; only now
        // reset the backoff. Resetting on mere socket open would let a peer
        // that accepts and immediately closes reconnect at the initial
        // interval forever.
        reconnectDelay = RECONNECT_INITIAL_MS;
      },
    });
    surfaceRef.current = surface;

    // The worker releases a PTY only on an explicit release frame (the
    // release=1 upgrade is not forwarded by the relay), so when the live
    // socket cannot carry the frame — never created, still CONNECTING, or
    // already closed — a dedicated short-lived connection must deliver it,
    // or the shell and its durable hold outlive the dialog. Mirrors the
    // daemon panel's releaseTerminal: 4004 confirms the release; any other
    // answer retries, bounded at three attempts.
    function startReleaseFallback() {
      if (releaseFallbackStarted) return;
      releaseFallbackStarted = true;
      let attempts = 0;
      const deliver = async () => {
        attempts += 1;
        let ticket: string;
        try {
          const result = await terminal.ticket(sessionId, terminalId, {
            clientId,
          });
          ticket = result.ticket;
          if (typeof ticket !== 'string' || !ticket) {
            throw new Error('Terminal ticket is missing');
          }
        } catch {
          if (attempts < 3) {
            setTimeout(() => void deliver(), RECONNECT_INITIAL_MS);
          }
          return;
        }
        const ws = new WebSocket(
          terminal.webSocketUrl(sessionId, terminalId),
          managedTerminalProtocols(ticket),
        );
        ws.onopen = () => {
          ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
        };
        ws.onerror = () => ws.close();
        ws.onclose = (event) => {
          if (event.code === 4004 || attempts >= 3) return;
          setTimeout(() => void deliver(), RECONNECT_INITIAL_MS);
        };
      };
      void deliver();
    }

    function scheduleReconnect() {
      if (disposed || surface.ended) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void connect();
      }, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
    }

    async function connect() {
      if (disposed || surface.ended) return;
      connectStarted = true;
      const ticketRequestController = new AbortController();
      ticketRequest = ticketRequestController;
      let ticket: string;
      try {
        const result = await terminal.ticket(sessionId, terminalId, {
          clientId,
          signal: ticketRequestController.signal,
        });
        ticket = result.ticket;
        if (typeof ticket !== 'string' || !ticket) {
          throw new Error('Terminal ticket is missing');
        }
      } catch (error) {
        if (disposed || ticketRequestController.signal.aborted) return;
        ticketRequest = undefined;
        if (admissionRefused(error)) {
          surface.markEnded();
          surface.writeLostNotice();
          return;
        }
        surface.writeReconnectNotice();
        scheduleReconnect();
        return;
      }
      if (disposed || ticketRequestController.signal.aborted) return;
      ticketRequest = undefined;

      const ws = new WebSocket(
        terminal.webSocketUrl(sessionId, terminalId),
        managedTerminalProtocols(ticket),
      );
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (releaseRequested) {
          // The dialog closed while this handshake was in flight; deliver
          // the release now that the socket can carry it.
          ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
          releaseDelivered = true;
          ws.close();
          return;
        }
        if (disposed) {
          ws.close();
          return;
        }
        surface.armSnapshot();
        surface.sendResize();
        surface.focus();
      };

      ws.onmessage = (event) => surface.handleMessage(event, ws);

      ws.onerror = () => {
        // Errors surface through close; reconnect is handled there.
      };

      ws.onclose = (event) => {
        if (wsRef.current === ws) wsRef.current = null;
        if (releaseRequested) {
          // A release frame already sent on a live socket is delivered by
          // the closing handshake, so the local close code (1000/1005)
          // that follows it must not start a second release connection.
          // Only when no frame was delivered does the close code decide:
          // 4004 confirms the worker released the PTY, other non-retryable
          // codes mean the terminal is already gone, and anything else
          // means the frame may not have landed — the dedicated connection
          // retries.
          if (!releaseDelivered && !NON_RETRYABLE_CLOSE_CODES.has(event.code)) {
            startReleaseFallback();
          }
          return;
        }
        if (disposed || wsRef.current !== null) return;
        if (surface.ended) return;
        surface.abortRestore();
        if (event.code === 4002) {
          surface.markEnded();
          surface.writeNotice(
            tRef.current('terminal.notice.protocolMismatch'),
            '31',
          );
          return;
        }
        if (NON_RETRYABLE_CLOSE_CODES.has(event.code)) {
          surface.markEnded();
          surface.writeLostNotice();
          return;
        }
        surface.writeReconnectNotice();
        scheduleReconnect();
      };
    }

    function performRelease() {
      if (releaseRequested || surface.ended) return;
      releaseRequested = true;
      ticketRequest?.abort();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
        releaseDelivered = true;
        ws.close();
      } else if (!ws || ws.readyState !== WebSocket.CONNECTING) {
        if (connectStarted) {
          startReleaseFallback();
        }
      }
    }

    onRegisterReleaseRef.current?.(performRelease);

    const connectFrame = requestAnimationFrame(() => {
      try {
        surface.fit();
        surface.sendResize();
      } catch {
        // The dialog may close before the panel has a measurable size.
      }
      void connect();
    });

    return () => {
      onRegisterReleaseRef.current?.(null);
      disposed = true;
      ticketRequest?.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      cancelAnimationFrame(connectFrame);
      const shouldRelease = releaseOnUnmountRef.current || releaseRequested;
      const ws = wsRef.current;
      if (surface.ended) {
        // The PTY already exited; there is nothing to release. A release
        // connection would re-create a fresh PTY under the reused terminal
        // id only to kill it again.
        ws?.close();
      } else if (!shouldRelease) {
        // Embedded tab detach (panel close, session switch, mode switch):
        // close only the client socket so the remote PTY keeps running.
        ws?.close();
      } else if (!releaseDelivered) {
        releaseRequested = true;
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
          releaseDelivered = true;
          ws.close();
        } else if (!ws || ws.readyState !== WebSocket.CONNECTING) {
          // No live socket can carry the release frame (ticket still in
          // flight, reconnect backoff, or an already-closed socket). A plain
          // close only detaches the worker's listeners, so the dedicated
          // connection must deliver the release instead — but only for a
          // terminal that actually began connecting: a StrictMode mount that
          // never connected must not release the id the surviving mount uses.
          if (connectStarted) {
            startReleaseFallback();
          }
        }
      }
      // A CONNECTING socket when releasing is deliberately left open: closing
      // it would abort the handshake, and its onopen delivers the release.
      surface.dispose();
      surfaceRef.current = null;
      wsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminal, sessionId, terminalId, clientId, runtime]);

  return (
    <>
      {runtime && runtime !== 'failed' && <style>{runtime.styles}</style>}
      <div
        ref={containerRef}
        data-managed-terminal
        data-vaul-no-drag
        className="min-h-0 flex-1 overflow-hidden rounded-md"
        style={{
          padding: '0.25rem 0.5rem',
          background: xtermTheme(theme).background,
        }}
      >
        {(!runtime || runtime === 'failed') && (
          <div role={runtime === 'failed' ? 'alert' : 'status'}>
            {t(runtime === 'failed' ? 'common.failedToLoad' : 'common.loading')}
          </div>
        )}
      </div>
    </>
  );
}

export function ManagedTerminalPanel({
  terminal,
  sessionId,
  terminalId,
  clientId,
  onClose,
  restoreFocus,
  embedded = false,
  active = true,
  releaseOnUnmount,
  onRegisterRelease,
}: ManagedTerminalPanelProps) {
  const { t } = useI18n();
  const shouldReleaseOnUnmount = releaseOnUnmount ?? !embedded;
  if (embedded) {
    return (
      <div className="flex h-full min-h-0 flex-col p-2">
        <ManagedTerminalSurface
          terminal={terminal}
          sessionId={sessionId}
          terminalId={terminalId}
          clientId={clientId}
          active={active}
          releaseOnUnmount={shouldReleaseOnUnmount}
          onRegisterRelease={onRegisterRelease}
        />
      </div>
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="flex h-[85vh] max-w-5xl flex-col sm:max-w-5xl"
        // Escape belongs to the terminal application (e.g. leaving Vim insert
        // mode); Radix would otherwise dismiss the dialog and release the PTY.
        // Close stays available through the explicit dialog close control.
        onEscapeKeyDown={(event) => {
          event.preventDefault();
        }}
        // A click on the modal backdrop (or any outside interaction) must not
        // dismiss the dialog either: that would unmount the surface and release
        // the running PTY, the same outcome the Escape guard prevents.
        onPointerDownOutside={(event) => {
          event.preventDefault();
        }}
        onInteractOutside={(event) => {
          event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('terminal.title')}</DialogTitle>
        </DialogHeader>
        <ManagedTerminalSurface
          terminal={terminal}
          sessionId={sessionId}
          terminalId={terminalId}
          clientId={clientId}
          active={active}
          releaseOnUnmount={shouldReleaseOnUnmount}
          onRegisterRelease={onRegisterRelease}
        />
      </DialogContent>
    </Dialog>
  );
}
