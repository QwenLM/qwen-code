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

describe('TerminalSurface font-scale synchronization', () => {
  let rootEl: HTMLDivElement;
  let container: HTMLDivElement;
  let fitCalls: number;
  let createdTerminals: Array<{
    options: { fontSize: number; theme?: unknown };
    cols: number;
    rows: number;
    dispose: ReturnType<typeof vi.fn>;
  }>;
  let sentFrames: string[];
  let surface: TerminalSurface | undefined;

  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    fitCalls = 0;
    createdTerminals = [];
    sentFrames = [];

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

  function createSurface() {
    class FakeFitAddon {
      fit() {
        fitCalls += 1;
      }
    }

    class FakeTerminal {
      options: { fontSize: number; theme?: unknown };
      cols = 80;
      rows = 24;
      parser = { registerCsiHandler: vi.fn() };
      dispose = vi.fn();
      constructor(opts: { fontSize: number; theme?: unknown }) {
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
        cb?.();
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

    return new TerminalSurface({
      runtime: {
        Terminal: FakeTerminal as unknown as typeof Terminal,
        FitAddon: FakeFitAddon as unknown as typeof FitAddon,
      },
      container,
      theme: WebShellThemeId.Dark,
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

    applyFontScaleToElement(rootEl, 'xxlarge', 1.5);
    rootEl.style.setProperty('--web-shell-font-scale', '1.5');
    await Promise.resolve();

    expect(createdTerminals[0]!.options.fontSize).toBe(13);
    expect(fitCalls).toBe(0);
    expect(sentFrames).toHaveLength(0);
  });
});
