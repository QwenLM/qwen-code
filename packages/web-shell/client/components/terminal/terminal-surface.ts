/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type { TerminalTheme } from './terminal-protocol';
import {
  TERMINAL_BASE_FONT_SIZE,
  computeTerminalFontSize,
  readElementFontScale,
  subscribeFontScaleDomApplied,
} from '../../typography/font-scale';
import { CONTROL_FRAME_PREFIX, xtermTheme } from './terminal-protocol';

type TranslateFn = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export interface TerminalSurfaceOptions {
  /**
   * The lazily loaded xterm constructors. The surface must not import them
   * statically: that would pull xterm back into the eagerly loaded chunk the
   * runtime split keeps it out of.
   */
  runtime: { Terminal: typeof Terminal; FitAddon: typeof FitAddon };
  container: HTMLElement;
  theme: TerminalTheme;
  /** Live accessor so locale switches reach notices without a remount. */
  translate(): TranslateFn;
  getSocket(): WebSocket | null;
  sendInput(data: string): void;
  /** Gates outbound input; omitted means always active. */
  isActive?(): boolean;
  /** Gates post-restore focus; falls back to isActive. */
  shouldRestoreFocus?(): boolean;
  /**
   * The Managed worker's normal post-replay close (snapshot → replay → exit →
   * 4000) nulls the socket before the deferred write callback swaps the
   * terminal; the replayed screen must still mount. The daemon requires the
   * same live socket instead.
   */
  allowRestoreAfterClose?: boolean;
  /** Called when a snapshot control frame is delivered. */
  onSnapshot?(replay: boolean, exited: boolean): void;
  onReady?(term: Terminal): void;
  onExit?(code: string): void;
  onFailure?(message: unknown): void;
  /** Called when binary output arrives without a snapshot boundary. */
  onProtocolMismatch?(): void;
  /** Live shell portal root; falls back to document.body until available. */
  portalRoot?(): HTMLElement | null;
}

interface TerminalHost {
  term: Terminal;
  fit: FitAddon;
  host: HTMLDivElement;
  tooltip: HTMLDivElement;
}

function sanitizeLinkDestination(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\s]/gu, (char) => {
    try {
      return encodeURIComponent(char);
    } catch {
      return '\uFFFD';
    }
  });
}

/**
 * The xterm rendering and interaction layer shared by the daemon terminal tab
 * and the Managed terminal dialog. It owns terminal creation, theme, fit and
 * resize, input arming, control-frame notices, and snapshot replay/restore.
 * It never opens a socket or decides reconnect/release policy — those stay in
 * each panel, which drives this surface through the options above.
 */
export class TerminalSurface {
  private readonly opts: TerminalSurfaceOptions;
  private readonly container: HTMLElement;
  private theme: TerminalTheme;
  private term: Terminal | null = null;
  private fitAddon: FitAddon | null = null;
  private input: { dispose(): void };
  private readonly resizeObserver: ResizeObserver;
  private readonly fontScaleObserver: MutationObserver | null;
  private readonly unsubscribeFontScale: () => void;
  private resizeTimeout: ReturnType<typeof setTimeout> | undefined;
  private fontSize: number;
  private noticeWritten = false;
  private awaitingSnapshot = true;
  private snapshot:
    | { replay: boolean; handlesPrimaryDa: boolean; exited: boolean }
    | undefined;
  private restoring: TerminalHost | undefined;
  private currentHost: TerminalHost | undefined;
  private disposed = false;
  private endedFlag = false;

  constructor(opts: TerminalSurfaceOptions) {
    this.opts = opts;
    this.container = opts.container;
    this.theme = opts.theme;
    this.fontSize = computeTerminalFontSize(
      readElementFontScale(this.container),
      TERMINAL_BASE_FONT_SIZE,
    );
    const created = this.createTerminal();
    this.term = created.term;
    this.fitAddon = created.fit;
    this.currentHost = created;
    this.container.replaceChildren(created.host);
    this.input = this.listen(this.term);
    this.resizeObserver = new ResizeObserver(() => {
      if (!this.fitAddon || !this.term) return;
      clearTimeout(this.resizeTimeout);
      this.resizeTimeout = setTimeout(() => {
        try {
          this.fitAddon?.fit();
          this.sendResize();
        } catch {
          // Fit can throw if the terminal was disposed.
        }
      }, 100);
    });
    this.resizeObserver.observe(this.container);
    this.fontScaleObserver = this.observeFontScaleTargets();
    this.unsubscribeFontScale = subscribeFontScaleDomApplied(() => {
      this.syncFontScale();
    });
  }

  get terminal(): Terminal | null {
    return this.term;
  }

  /** True once the PTY exited or the protocol mismatched; panels also mark it. */
  get ended(): boolean {
    return this.endedFlag;
  }

  markEnded(): void {
    this.endedFlag = true;
  }

  private observeFontScaleTargets(): MutationObserver | null {
    if (typeof MutationObserver === 'undefined') return null;
    const observer = new MutationObserver(() => {
      this.syncFontScale();
    });
    const targets = new Set<HTMLElement>([this.container]);
    const shellRoot = this.container.closest<HTMLElement>(
      '[data-web-shell-root], [data-web-shell-portal-root]',
    );
    if (shellRoot) targets.add(shellRoot);
    for (const target of targets) {
      observer.observe(target, {
        attributes: true,
        attributeFilter: ['style', 'data-web-shell-font-scale'],
      });
    }
    return observer;
  }

  /** Re-reads `--web-shell-font-scale` and resizes xterm when font size changes. */
  syncFontScale(): void {
    if (this.disposed) return;
    const nextFontSize = computeTerminalFontSize(
      readElementFontScale(this.container),
      TERMINAL_BASE_FONT_SIZE,
    );
    if (nextFontSize === this.fontSize) return;
    this.fontSize = nextFontSize;
    if (this.restoring) {
      this.restoring.term.options.fontSize = nextFontSize;
    }
    if (!this.term) return;
    this.term.options.fontSize = nextFontSize;
    try {
      this.fitAddon?.fit();
      this.sendResize();
    } catch {
      // Fit can throw if the terminal is detached or disposed.
    }
  }

  private createTerminal(handlesPrimaryDa = false): TerminalHost {
    const { Terminal, FitAddon } = this.opts.runtime;
    const tooltip = document.createElement('div');
    tooltip.setAttribute('data-terminal-link-preview', '');
    tooltip.setAttribute('role', 'tooltip');
    tooltip.setAttribute('aria-live', 'polite');
    tooltip.setAttribute('dir', 'ltr');
    tooltip.hidden = true;
    Object.assign(tooltip.style, {
      position: 'fixed',
      zIndex: 'calc(var(--web-shell-dialog-backdrop-z-index, 50) + 10)',
      pointerEvents: 'none',
      maxWidth: 'min(28rem, calc(100vw - 1rem))',
      maxHeight: 'min(12rem, calc(100vh - 2rem))',
      overflow: 'hidden',
      padding: '0.25rem 0.5rem',
      borderRadius: 'var(--radius, 0.25rem)',
      border: '1px solid var(--border, rgba(128, 128, 128, 0.4))',
      background: 'var(--popover, #1f1f1f)',
      color: 'var(--popover-foreground, #f5f5f5)',
      fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      fontSize: 'var(--web-shell-text-xs, 12px)',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
      boxShadow: '0 2px 8px rgba(0, 0, 0, 0.3)',
    });
    const hideTooltip = () => {
      tooltip.hidden = true;
    };
    const showTooltip = (event: MouseEvent, text: string) => {
      if (!text) {
        hideTooltip();
        return;
      }
      const mount = this.opts.portalRoot?.() ?? document.body;
      if (tooltip.parentElement !== mount) mount.append(tooltip);
      tooltip.textContent = sanitizeLinkDestination(text);
      tooltip.hidden = false;
      tooltip.style.left = '0px';
      tooltip.style.top = '0px';
      const rect = tooltip.getBoundingClientRect();
      const margin = 4;
      const maxLeft = Math.max(
        margin,
        (window.innerWidth || 0) - rect.width - margin,
      );
      const maxTop = Math.max(
        margin,
        (window.innerHeight || 0) - rect.height - margin,
      );
      tooltip.style.left = `${Math.min(Math.max(margin, event.clientX + 12), maxLeft)}px`;
      tooltip.style.top = `${Math.min(Math.max(margin, event.clientY + 12), maxTop)}px`;
    };
    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontSize: this.fontSize,
      fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      theme: this.term?.options.theme ?? xtermTheme(this.theme),
      // OSC 8 can hide a different destination behind the selected text.
      linkHandler: {
        activate(event, text) {
          showTooltip(event, text);
        },
        hover(event, text) {
          showTooltip(event, text);
        },
        leave: hideTooltip,
      },
    });
    const fit = new FitAddon();
    const host = document.createElement('div');
    host.style.height = '100%';
    term.loadAddon(fit);
    term.parser.registerCsiHandler({ final: 'c' }, () => handlesPrimaryDa);
    term.open(host);
    (this.opts.portalRoot?.() ?? document.body).append(tooltip);
    return { term, fit, host, tooltip };
  }

  private listen(term: Terminal) {
    return term.onData((data) => {
      if (this.disposed) return;
      if (this.opts.onReady) {
        if (this.ended || this.awaitingSnapshot) return;
        // Only the detached, fresh successor can answer startup queries.
        if (this.restoring?.term === term) {
          this.opts.sendInput(data);
          return;
        }
        if (this.restoring || term !== this.term) return;
      }
      if (this.opts.isActive?.() ?? true) this.opts.sendInput(data);
    });
  }

  setTheme(theme: TerminalTheme): void {
    this.theme = theme;
    if (this.term) this.term.options.theme = xtermTheme(theme);
  }

  fit(): void {
    this.fitAddon?.fit();
  }

  refresh(): void {
    this.term?.refresh(0, this.term.rows - 1);
  }

  focus(): void {
    this.term?.focus();
  }

  blur(): void {
    this.term?.blur();
  }

  sendResize(): void {
    const ws = this.opts.getSocket();
    if (ws?.readyState !== WebSocket.OPEN || !this.term) return;
    ws.send(
      CONTROL_FRAME_PREFIX +
        JSON.stringify({
          type: 'resize',
          cols: this.term.cols,
          rows: this.term.rows,
        }),
    );
  }

  /** Re-arm the snapshot boundary and notice latch on a fresh connection. */
  armSnapshot(): void {
    this.awaitingSnapshot = true;
    this.snapshot = undefined;
    if (!this.opts.onReady) this.noticeWritten = false;
  }

  writeNotice(message: string, color: '31' | '33'): void {
    this.term?.writeln(`\r\n\x1b[${color}m[${message}]\x1b[0m`);
  }

  writeReconnectNotice(): void {
    if (this.noticeWritten) return;
    this.writeNotice(
      this.opts.translate()('terminal.notice.reconnecting'),
      '33',
    );
    this.noticeWritten = true;
  }

  writeLostNotice(): void {
    // The lost notice is the terminal state: it must replace a stale
    // "reconnecting" notice, not be swallowed by the shared latch. It goes
    // to the restoring terminal when one is pending so the post-replay
    // swap keeps it on screen instead of leaving it on the disposed one.
    (this.restoring?.term ?? this.term)?.writeln(
      `\r\n\x1b[31m[${this.opts.translate()('terminal.notice.lost')}]\x1b[0m`,
    );
    this.noticeWritten = true;
  }

  /** Dispose a pending replay successor, e.g. on an unexpected close. */
  abortRestore(): void {
    this.restoring?.term.dispose();
    this.restoring?.tooltip.remove();
    this.restoring = undefined;
  }

  handleMessage(event: MessageEvent, ws: WebSocket): void {
    if (this.disposed || this.opts.getSocket() !== ws) return;
    if (typeof event.data === 'string') {
      this.writeMessage(event.data);
      return;
    }
    const text = new TextDecoder().decode(event.data as ArrayBuffer);
    if (this.snapshot) {
      this.restoreSnapshot(text, ws);
    } else if (this.awaitingSnapshot) {
      this.markEnded();
      this.opts.onProtocolMismatch?.();
      ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
      this.term?.writeln(
        `\r\n${this.opts.translate()('terminal.notice.protocolMismatch')}`,
      );
      ws.close(4002, 'Terminal protocol mismatch');
    } else {
      (this.restoring?.term ?? this.term)?.write(text);
    }
  }

  private writeMessage(text: string): void {
    if (!text.startsWith(CONTROL_FRAME_PREFIX) || !this.handleControl(text)) {
      this.term?.write(text);
    }
  }

  private handleControl(raw: string): boolean {
    const t = this.opts.translate();
    try {
      const ctrl = JSON.parse(raw.slice(CONTROL_FRAME_PREFIX.length)) as {
        type?: unknown;
        exitCode?: unknown;
        message?: unknown;
        replay?: unknown;
        handlesPrimaryDa?: unknown;
        exited?: unknown;
      };
      if (
        ctrl.type === 'snapshot' &&
        this.awaitingSnapshot &&
        !this.snapshot &&
        typeof ctrl.replay === 'boolean' &&
        typeof ctrl.handlesPrimaryDa === 'boolean'
      ) {
        const exited = ctrl.exited === true;
        this.snapshot = {
          replay: ctrl.replay,
          handlesPrimaryDa: ctrl.handlesPrimaryDa,
          exited,
        };
        this.opts.onSnapshot?.(ctrl.replay, exited);
        return true;
      } else if (ctrl.type === 'exit') {
        this.markEnded();
        const exitCode =
          typeof ctrl.exitCode === 'number' ? String(ctrl.exitCode) : '?';
        this.opts.onExit?.(exitCode);
        (this.restoring?.term ?? this.term)?.writeln(
          `\r\n\x1b[33m[${t('terminal.notice.exited', { exitCode })}]\x1b[0m`,
        );
        return true;
      } else if (ctrl.type === 'error') {
        this.opts.onFailure?.(ctrl.message);
        const message =
          typeof ctrl.message === 'string'
            ? ctrl.message
            : t('terminal.notice.unknownError');
        (this.restoring?.term ?? this.term)?.writeln(
          `\r\n\x1b[31m[${t('terminal.notice.error', { message })}]\x1b[0m`,
        );
        return true;
      }
    } catch {
      // Preserve malformed NUL-prefixed PTY output below.
    }
    return false;
  }

  private restoreSnapshot(text: string, ws: WebSocket): void {
    const snapshot = this.snapshot!;
    const current = this.term!;
    const next = this.createTerminal(snapshot.handlesPrimaryDa);
    const replay = snapshot.replay;
    this.snapshot = undefined;
    this.awaitingSnapshot = false;
    this.restoring = next;
    next.term.resize(current.cols, current.rows);
    // A new PTY's buffered output has never been answered. Reconnect history has.
    const liveInput = replay ? undefined : this.listen(next.term);
    next.term.write(text, () => {
      // A null socket means no successor replaced this one: the close that
      // produced it may be the worker's normal post-replay close (snapshot
      // → replay → exit → 4000), whose replayed screen and exit notice must
      // still reach the container. Only a different live socket rejects.
      const socket = this.opts.getSocket();
      const socketCurrent =
        socket === ws || (this.opts.allowRestoreAfterClose && socket === null);
      if (this.disposed || !socketCurrent || this.restoring !== next) {
        liveInput?.dispose();
        return;
      }
      next.term.options.theme = current.options.theme;
      this.input.dispose();
      this.term = next.term;
      this.fitAddon = next.fit;
      this.input = liveInput ?? this.listen(next.term);
      this.restoring = undefined;
      this.currentHost?.tooltip.remove();
      this.currentHost = next;
      this.container.replaceChildren(next.host);
      current.dispose();
      next.fit.fit();
      this.sendResize();
      if (this.opts.onReady) this.noticeWritten = false;
      this.opts.onReady?.(next.term);
      if (this.opts.shouldRestoreFocus?.() ?? this.opts.isActive?.() ?? true)
        next.term.focus();
    });
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.resizeTimeout);
    this.resizeObserver.disconnect();
    this.fontScaleObserver?.disconnect();
    this.unsubscribeFontScale();
    this.input.dispose();
    this.restoring?.term.dispose();
    this.restoring?.tooltip.remove();
    this.term?.dispose();
    this.currentHost?.tooltip.remove();
    this.currentHost = undefined;
    this.container.replaceChildren();
    this.term = null;
    this.fitAddon = null;
  }
}
