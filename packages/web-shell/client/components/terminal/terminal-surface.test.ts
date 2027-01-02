// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebShellThemeId } from '../../themeContext';
import { applyFontScaleToElement } from '../../typography/font-scale';
import { TerminalSurface } from './terminal-surface';

class FakeResizeObserver {
  observe = vi.fn();
  disconnect = vi.fn();
  unobserve = vi.fn();
}

type FakeLinkHandler = {
  activate: (event: MouseEvent, text: string, range?: unknown) => void;
  hover?: (event: MouseEvent, text: string, range?: unknown) => void;
  leave?: (event: MouseEvent, text: string, range?: unknown) => void;
};

describe('TerminalSurface font-scale synchronization', () => {
  let rootEl: HTMLDivElement;
  let container: HTMLDivElement;
  let fitCalls: number;
  let createdTerminals: Array<{
    options: {
      fontSize: number;
      theme?: unknown;
      linkHandler?: FakeLinkHandler | null;
    };
    cols: number;
    rows: number;
    dispose: ReturnType<typeof vi.fn>;
  }>;
  let sentFrames: string[];
  let pendingWriteCallbacks: Array<() => void>;
  let recordedObservers: Array<{
    disconnect: ReturnType<typeof vi.fn>;
  }>;
  let currentSocket: WebSocket;
  let surface: TerminalSurface | undefined;

  beforeEach(() => {
    const NativeMutationObserver = globalThis.MutationObserver;
    recordedObservers = [];
    class RecordingMutationObserver {
      private inner: MutationObserver;
      disconnect = vi.fn(() => {
        this.inner.disconnect();
      });
      constructor(callback: MutationCallback) {
        this.inner = new NativeMutationObserver(callback);
        recordedObservers.push(this);
      }
      observe(...args: Parameters<MutationObserver['observe']>) {
        this.inner.observe(...args);
      }
      takeRecords() {
        return this.inner.takeRecords();
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('MutationObserver', RecordingMutationObserver);
    fitCalls = 0;
    createdTerminals = [];
    sentFrames = [];
    pendingWriteCallbacks = [];

    rootEl = document.createElement('div');
    rootEl.setAttribute('data-web-shell-root', '');
    container = document.createElement('div');
    rootEl.append(container);
    document.body.append(rootEl);
  });

  afterEach(() => {
    surface?.dispose();
    surface = undefined;
    rootEl.remove();
    vi.unstubAllGlobals();
  });

  function createSurface(options?: {
    deferWrites?: boolean;
    portalRoot?: () => HTMLElement | null;
  }) {
    class FakeFitAddon {
      fit() {
        fitCalls += 1;
      }
    }

    class FakeTerminal {
      options: {
        fontSize: number;
        theme?: unknown;
        linkHandler?: FakeLinkHandler | null;
      };
      cols = 80;
      rows = 24;
      parser = { registerCsiHandler: vi.fn() };
      dispose = vi.fn();
      constructor(opts: {
        fontSize: number;
        theme?: unknown;
        linkHandler?: FakeLinkHandler | null;
      }) {
        this.options = { ...opts };
        createdTerminals.push(this);
      }
      loadAddon() {}
      open(host: HTMLElement) {
        host.dataset.xtermOpened = 'true';
      }
      onData() {
        return { dispose: vi.fn() };
      }
      resize(cols: number, rows: number) {
        this.cols = cols;
        this.rows = rows;
      }
      write(_data: string, cb?: () => void) {
        if (options?.deferWrites) {
          pendingWriteCallbacks.push(() => cb?.());
        } else {
          cb?.();
        }
      }
      writeln() {}
      focus() {}
      blur() {}
      refresh() {}
    }

    const fakeSocket = {
      readyState: WebSocket.OPEN,
      send: (payload: string) => {
        sentFrames.push(payload);
      },
      close: vi.fn(),
    } as unknown as WebSocket;
    currentSocket = fakeSocket;

    return new TerminalSurface({
      runtime: {
        Terminal: FakeTerminal as unknown as typeof Terminal,
        FitAddon: FakeFitAddon as unknown as typeof FitAddon,
      },
      container,
      theme: WebShellThemeId.Dark,
      portalRoot: options?.portalRoot,
      translate: () => (key) => key,
      getSocket: () => fakeSocket,
      sendInput: vi.fn(),
    });
  }

  it('initializes xterm fontSize from the enclosing --web-shell-font-scale variable', () => {
    applyFontScaleToElement(rootEl, 'xlarge', 1.3);
    surface = createSurface();
    expect(createdTerminals).toHaveLength(1);
    expect(createdTerminals[0]!.options.fontSize).toBe(17);
  });

  it('dynamically updates xterm fontSize, invokes fit(), and sends resize when font scale changes', async () => {
    applyFontScaleToElement(rootEl, 'standard', 1);
    surface = createSurface();
    expect(createdTerminals[0]!.options.fontSize).toBe(13);
    expect(fitCalls).toBe(0);
    expect(sentFrames).toHaveLength(0);

    // Update CSS variable on the enclosing [data-web-shell-root] via applyFontScaleToElement.
    applyFontScaleToElement(rootEl, 'xxlarge', 1.5);

    expect(createdTerminals[0]!.options.fontSize).toBe(20);
    expect(fitCalls).toBe(1);
    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toContain('"type":"resize"');

    // No-op when font scale has not changed.
    applyFontScaleToElement(rootEl, 'xxlarge', 1.5);
    expect(fitCalls).toBe(1);
    expect(sentFrames).toHaveLength(1);

    // Also responds via MutationObserver when the host mutates the CSS variable directly.
    rootEl.style.setProperty('--web-shell-font-scale', '1.15');
    await Promise.resolve();
    expect(createdTerminals[0]!.options.fontSize).toBe(15);
    expect(fitCalls).toBe(2);
    expect(sentFrames).toHaveLength(2);
  });

  it('stops observing font-scale updates after dispose()', async () => {
    applyFontScaleToElement(rootEl, 'standard', 1);
    surface = createSurface();
    surface.dispose();
    expect(recordedObservers.length).toBeGreaterThan(0);
    expect(
      recordedObservers.every(
        (observer) => observer.disconnect.mock.calls.length > 0,
      ),
    ).toBe(true);

    applyFontScaleToElement(rootEl, 'xxlarge', 1.5);
    rootEl.style.setProperty('--web-shell-font-scale', '1.5');
    await Promise.resolve();

    expect(createdTerminals[0]!.options.fontSize).toBe(13);
    expect(fitCalls).toBe(0);
    expect(sentFrames).toHaveLength(0);
  });

  it('disables OSC 8 navigation on initial and snapshot-restored terminals', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const linkText = 'https://hidden.example/path';
    const checkTooltip = (handler: FakeLinkHandler) => {
      const tooltips = document.querySelectorAll<HTMLElement>(
        '[data-terminal-link-preview]',
      );
      expect(tooltips).toHaveLength(1);
      const tooltip = tooltips[0]!;
      expect(tooltip.parentElement).toBe(document.body);
      expect(tooltip.getAttribute('role')).toBe('tooltip');
      expect(tooltip.getAttribute('aria-live')).toBe('polite');
      expect(tooltip.getAttribute('dir')).toBe('ltr');
      expect(tooltip.style.zIndex).toBe(
        'calc(var(--web-shell-dialog-backdrop-z-index, 50) + 10)',
      );
      expect(tooltip.style.maxHeight).toBe('min(12rem, calc(100vh - 2rem))');
      expect(tooltip.style.overflow).toBe('hidden');
      expect(tooltip.style.background).toContain('var(--popover');
      expect(tooltip.style.color).toContain('var(--popover-foreground');
      expect(tooltip.style.border).toContain('var(--border');
      expect(tooltip.style.borderRadius).toContain('var(--radius');
      expect(tooltip.style.fontSize).toContain('var(--web-shell-text-xs');
      expect(tooltip.hidden).toBe(true);
      handler.activate(new MouseEvent('click'), linkText);
      expect(tooltip.hidden).toBe(false);
      expect(tooltip.textContent).toBe(linkText);
      handler.leave?.(new MouseEvent('mouseleave'), linkText);
      expect(tooltip.hidden).toBe(true);
      handler.hover?.(
        new MouseEvent('mousemove', { clientX: 99999, clientY: 99999 }),
        linkText,
      );
      expect(tooltip.hidden).toBe(false);
      expect(tooltip.textContent).toBe(linkText);
      expect(parseFloat(tooltip.style.left)).toBeLessThanOrEqual(
        window.innerWidth - 4,
      );
      expect(parseFloat(tooltip.style.top)).toBeLessThanOrEqual(
        window.innerHeight - 4,
      );
      handler.leave?.(new MouseEvent('mouseleave'), linkText);
      expect(tooltip.hidden).toBe(true);
    };
    applyFontScaleToElement(rootEl, 'standard', 1);
    surface = createSurface({ deferWrites: true });
    expect(createdTerminals[0]!.options.linkHandler?.activate).toEqual(
      expect.any(Function),
    );
    checkTooltip(createdTerminals[0]!.options.linkHandler!);
    const socket = currentSocket;
    surface.handleMessage(
      {
        data: `${'\x00'}${JSON.stringify({
          type: 'snapshot',
          replay: true,
          handlesPrimaryDa: false,
        })}`,
      } as MessageEvent,
      socket,
    );
    surface.handleMessage(
      { data: new TextEncoder().encode('screen').buffer } as MessageEvent,
      socket,
    );
    expect(createdTerminals).toHaveLength(2);
    expect(createdTerminals[1]!.options.linkHandler?.activate).toEqual(
      expect.any(Function),
    );
    for (const resume of pendingWriteCallbacks.splice(0)) resume();
    checkTooltip(createdTerminals[1]!.options.linkHandler!);
    expect(open).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    open.mockRestore();
    confirm.mockRestore();
  });

  it('removes link tooltips when a restore is aborted or the surface is disposed', () => {
    applyFontScaleToElement(rootEl, 'standard', 1);
    surface = createSurface({ deferWrites: true });
    expect(
      document.querySelectorAll('[data-terminal-link-preview]'),
    ).toHaveLength(1);
    const socket = currentSocket;
    surface.handleMessage(
      {
        data: `${'\x00'}${JSON.stringify({
          type: 'snapshot',
          replay: true,
          handlesPrimaryDa: false,
        })}`,
      } as MessageEvent,
      socket,
    );
    surface.handleMessage(
      { data: new TextEncoder().encode('screen').buffer } as MessageEvent,
      socket,
    );
    expect(createdTerminals).toHaveLength(2);
    expect(
      document.querySelectorAll('[data-terminal-link-preview]'),
    ).toHaveLength(2);
    surface.abortRestore();
    expect(
      document.querySelectorAll('[data-terminal-link-preview]'),
    ).toHaveLength(1);
    surface.dispose();
    surface = undefined;
    expect(
      document.querySelectorAll('[data-terminal-link-preview]'),
    ).toHaveLength(0);
  });

  it('escapes bidi and control characters in OSC 8 tooltip destinations', () => {
    applyFontScaleToElement(rootEl, 'standard', 1);
    surface = createSurface();
    const handler = createdTerminals[0]!.options.linkHandler!;
    handler.hover?.(
      new MouseEvent('mousemove', { clientX: 10, clientY: 10 }),
      'https://good.example/path\u202Emoc.live\nline two',
    );
    const tooltip = document.querySelector<HTMLElement>(
      '[data-terminal-link-preview]',
    )!;
    expect(tooltip.textContent).toBe(
      'https://good.example/path%E2%80%AE' + 'moc.live%0Aline%20two',
    );
    expect(tooltip.textContent).not.toContain('\u202E');
    expect(tooltip.textContent).not.toContain('\n');
  });

  it('mounts and remounts link tooltips through the live portal accessor', () => {
    applyFontScaleToElement(rootEl, 'standard', 1);
    const decoy = document.createElement('div');
    decoy.dataset.webShellPortalRoot = '';
    const first = document.createElement('div');
    const second = document.createElement('div');
    document.body.append(decoy, first, second);
    let mount: HTMLElement | null = first;
    try {
      surface = createSurface({ portalRoot: () => mount });
      const tooltip = document.querySelector<HTMLElement>(
        '[data-terminal-link-preview]',
      )!;
      expect(tooltip.parentElement).toBe(first);
      expect(tooltip.parentElement).not.toBe(decoy);
      mount = second;
      createdTerminals[0]!.options.linkHandler!.hover(
        new MouseEvent('mousemove', { clientX: 10, clientY: 10 }),
        'https://example.org/',
      );
      expect(tooltip.parentElement).toBe(second);
      mount = null;
      createdTerminals[0]!.options.linkHandler!.hover(
        new MouseEvent('mousemove', { clientX: 10, clientY: 10 }),
        'https://example.org/',
      );
      expect(tooltip.parentElement).toBe(document.body);
      surface.dispose();
      surface = undefined;
      expect(
        document.querySelectorAll('[data-terminal-link-preview]'),
      ).toHaveLength(0);
    } finally {
      surface?.dispose();
      surface = undefined;
      decoy.remove();
      first.remove();
      second.remove();
    }
  });

  it('resizes a snapshot-restored successor terminal while it is still restoring', () => {
    applyFontScaleToElement(rootEl, 'standard', 1);
    surface = createSurface({ deferWrites: true });
    const socket = currentSocket;
    surface.handleMessage(
      {
        data: `${'\x00'}${JSON.stringify({
          type: 'snapshot',
          replay: true,
          handlesPrimaryDa: false,
        })}`,
      } as MessageEvent,
      socket,
    );
    surface.handleMessage(
      { data: new TextEncoder().encode('screen').buffer } as MessageEvent,
      socket,
    );
    expect(createdTerminals).toHaveLength(2);
    expect(createdTerminals[1]!.options.fontSize).toBe(13);

    applyFontScaleToElement(rootEl, 'xxlarge', 1.5);
    expect(createdTerminals[1]!.options.fontSize).toBe(20);

    for (const resume of pendingWriteCallbacks) resume();
    expect(createdTerminals[1]!.options.fontSize).toBe(20);
  });
});
