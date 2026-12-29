// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractInlineScript } from './test/indexHtmlTestUtils';

/**
 * Run the shipped watchdog exactly as the browser does: the inline script
 * executes while `#root` is still unparsed. Tests that need the element call
 * {@link parseRoot} afterwards — never before, or they would exercise a
 * document order this page does not have.
 */
function installBootWatchdog(): void {
  expect(document.getElementById('root')).toBeNull();
  new Function(extractInlineScript('data-boot-fallback'))();
}

/** Finish parsing the document: `#root` appears, then DOMContentLoaded. */
function parseRoot(): HTMLElement {
  document.body.insertAdjacentHTML('beforeend', '<div id="root"></div>');
  document.dispatchEvent(new Event('DOMContentLoaded'));
  return document.getElementById('root') as HTMLElement;
}

function mountApp(): HTMLElement {
  const app = document.createElement('div');
  app.setAttribute('data-app', '');
  document.getElementById('root')?.appendChild(app);
  return app;
}

function fallback(): Element | null {
  return document.querySelector('[data-boot-fallback]');
}

function slowNotice(): Element | null {
  return document.querySelector('[data-boot-slow]');
}

function setOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    get: () => online,
  });
}

function resourceErrorEvent(url: string, message?: string): void {
  const script = document.createElement('script');
  script.src = url;
  document.body.appendChild(script);
  // Real resource-load failures fire a bare, non-bubbling Event; the
  // watchdog listens in the capture phase precisely so it still sees them.
  script.dispatchEvent(
    message ? new ErrorEvent('error', { message }) : new Event('error'),
  );
}

function stylesheetErrorEvent(url: string): void {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = url;
  document.body.appendChild(link);
  link.dispatchEvent(new Event('error'));
}

function faviconErrorEvent(url: string): void {
  const link = document.createElement('link');
  link.rel = 'icon';
  link.href = url;
  document.body.appendChild(link);
  link.dispatchEvent(new Event('error'));
}

function inlineScriptErrorEvent(message: string): void {
  const script = document.createElement('script');
  script.textContent = 'void 0;';
  document.body.appendChild(script);
  script.dispatchEvent(new ErrorEvent('error', { message }));
}

function rejectionEvent(reason: unknown): void {
  const event = new Event('unhandledrejection');
  Object.defineProperty(event, 'reason', { value: reason });
  window.dispatchEvent(event);
}

/** Let jsdom deliver MutationObserver records (queued as microtasks). */
async function flushObservers(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('boot watchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    document.documentElement.className = 'theme-dark';
    setOnline(true);
  });

  afterEach(() => {
    // Drive any watchdog left mid-flight to its terminal state, so a stale
    // capture-phase listener cannot render fallbacks in a later test.
    document.body.innerHTML = '<div id="root"><div data-app></div></div>';
    vi.advanceTimersByTime(70_000);
    setOnline(true);
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  describe('immediate resource failures', () => {
    it('shows the fallback when a module script fails to load', () => {
      installBootWatchdog();
      parseRoot();

      resourceErrorEvent(
        'http://localhost:5173/main.tsx',
        'Failed to load resource: 504 (Outdated Optimize Dep)',
      );

      const box = fallback();
      expect(box).not.toBeNull();
      expect(box?.textContent).toContain('Web Shell 加载失败');
      expect(box?.textContent).toContain('504 (Outdated Optimize Dep)');
      expect(box?.textContent).toContain('http://localhost:5173/main.tsx');
      expect(box?.querySelector('button')?.textContent).toContain('Reload');
    });

    it('shows the fallback for a message-less resource error', () => {
      installBootWatchdog();
      parseRoot();

      resourceErrorEvent('http://localhost:5173/main.tsx');

      expect(fallback()?.textContent).toContain(
        'http://localhost:5173/main.tsx',
      );
    });

    it('shows the fallback when a stylesheet fails to load', () => {
      installBootWatchdog();
      parseRoot();

      stylesheetErrorEvent('http://localhost:5173/assets/index.css');

      expect(fallback()?.textContent).toContain(
        'http://localhost:5173/assets/index.css',
      );
    });

    it('does not treat a failing favicon as proof that boot is impossible', () => {
      installBootWatchdog();
      parseRoot();

      // A white-label deployment points the favicon at an operator-supplied
      // data URI that index.html's pre-paint brand script swaps in. A logo the
      // browser refuses to decode is cosmetic and must not raise the terminal
      // panel: the panel asks the user to reload, and the cached URI survives
      // the reload, so it would be an unrecoverable dead end. The stylesheet
      // case above is what keeps this from passing by disabling the whole
      // LINK branch.
      faviconErrorEvent('data:image/svg+xml,%3Csvg%3E');

      expect(fallback()).toBeNull();

      // The error must stay out of the panel's list too: a bare Event on the
      // icon carries no message, so recording it would add a content-free
      // 'unknown error' entry that consumes one of the five MAX_ERRORS slots
      // and points the operator at nothing. Because no error was recorded, 15s
      // shows only the non-terminal slow-load notice and 60s escalates to the
      // terminal fallback with no <pre> list.
      vi.advanceTimersByTime(15_001);

      expect(fallback()).toBeNull();
      expect(slowNotice()).not.toBeNull();

      vi.advanceTimersByTime(45_000);

      expect(fallback()).not.toBeNull();
      expect(fallback()?.querySelector('pre')).toBeNull();
    });

    it('defers an inline-script runtime error to the grace timer', () => {
      installBootWatchdog();
      parseRoot();

      // An inline <script> that throws also targets a SCRIPT element. It is
      // a runtime error, not a failed fetch, so it must not short-circuit to
      // the fallback — boot may still succeed.
      inlineScriptErrorEvent('inline boom');
      expect(fallback()).toBeNull();

      vi.advanceTimersByTime(15_001);

      expect(fallback()?.textContent).toContain('did not start');
      expect(fallback()?.querySelector('pre')?.textContent).toContain(
        'inline boom',
      );
    });
  });

  describe('captured error panel', () => {
    it('captures pre-fallback errors and rejections', () => {
      installBootWatchdog();
      parseRoot();

      window.dispatchEvent(new ErrorEvent('error', { message: 'boot threw' }));
      rejectionEvent(new Error('rejection reason'));
      resourceErrorEvent('http://localhost:5173/main.tsx');

      const pre = fallback()?.querySelector('pre');
      expect(pre?.textContent).toContain('boot threw');
      expect(pre?.textContent).toContain('rejection reason');
    });

    it('captures rejection reasons that are not Errors', () => {
      installBootWatchdog();
      parseRoot();

      rejectionEvent('network timeout');
      rejectionEvent(undefined);
      resourceErrorEvent('http://localhost:5173/main.tsx');

      const pre = fallback()?.querySelector('pre');
      expect(pre?.textContent).toContain('network timeout');
      expect(pre?.textContent).toContain('unhandled rejection');
    });

    it('keeps at most five captured errors', () => {
      installBootWatchdog();
      parseRoot();

      for (let i = 1; i <= 6; i += 1) {
        window.dispatchEvent(new ErrorEvent('error', { message: `boom-${i}` }));
      }
      resourceErrorEvent('http://localhost:5173/main.tsx');

      // A dev-server restart can invalidate several chunks at once; the panel
      // keeps the first few and drops the rest rather than growing without
      // bound.
      const pre = fallback()?.querySelector('pre');
      expect(pre?.textContent).toContain('boom-1');
      expect(pre?.textContent).toContain('boom-5');
      expect(pre?.textContent).not.toContain('boom-6');
    });
  });

  describe('grace timer and slow-network recovery', () => {
    it('shows a non-terminal slow-load notice at 15s when no error occurred and clears it once the app mounts at 20s', async () => {
      installBootWatchdog();
      const root = parseRoot();

      vi.advanceTimersByTime(14_999);
      expect(slowNotice()).toBeNull();
      expect(fallback()).toBeNull();

      vi.advanceTimersByTime(2);
      // Inserting the slow-load notice fires the MutationObserver; it must not
      // fool appMounted() into uninstalling the watchdog.
      await flushObservers();

      const notice = slowNotice();
      expect(notice).not.toBeNull();
      expect(notice?.getAttribute('data-boot-slow')).toBe('slow');
      expect(notice?.textContent).toContain('网络较慢');
      expect(notice?.textContent).toContain('slow network');
      expect(notice?.querySelector('button')?.textContent).toContain('Reload');
      expect(fallback()).toBeNull();

      // A spurious online event while already online must not mislabel the
      // slow-network notice as offline recovery.
      window.dispatchEvent(new Event('online'));
      expect(slowNotice()?.getAttribute('data-boot-slow')).toBe('slow');

      // App finishes downloading and mounts at 20s.
      vi.advanceTimersByTime(5_000);
      const app = mountApp();
      await flushObservers();

      expect(slowNotice()).toBeNull();
      expect(fallback()).toBeNull();
      expect(root.firstElementChild).toBe(app);

      // Watchdog is uninstalled: advancing past the 60s hard timeout or
      // firing late resource errors does nothing.
      vi.advanceTimersByTime(60_000);
      resourceErrorEvent('http://localhost:5173/late-chunk.js');
      expect(slowNotice()).toBeNull();
      expect(fallback()).toBeNull();
    });

    it('escalates from the 15s slow-load notice to the terminal fallback at 60s if the app never mounts', async () => {
      installBootWatchdog();
      parseRoot();

      vi.advanceTimersByTime(15_001);
      await flushObservers();
      expect(slowNotice()).not.toBeNull();
      expect(fallback()).toBeNull();

      vi.advanceTimersByTime(44_998);
      expect(fallback()).toBeNull();

      vi.advanceTimersByTime(2);
      expect(slowNotice()).toBeNull();
      expect(fallback()?.textContent).toContain('did not start within 60s');
    });

    it('immediately escalates to the terminal fallback if a resource fails during the slow-load notice', async () => {
      installBootWatchdog();
      parseRoot();

      vi.advanceTimersByTime(15_001);
      await flushObservers();
      expect(slowNotice()).not.toBeNull();

      resourceErrorEvent(
        'http://localhost:5173/assets/index.js',
        'net::ERR_TIMED_OUT',
      );

      expect(slowNotice()).toBeNull();
      expect(fallback()?.textContent).toContain('net::ERR_TIMED_OUT');
      expect(fallback()?.textContent).toContain(
        'http://localhost:5173/assets/index.js',
      );
    });

    it('immediately surfaces a runtime error arriving after the 15s slow-load notice instead of waiting for 60s', async () => {
      installBootWatchdog();
      parseRoot();

      vi.advanceTimersByTime(15_001);
      await flushObservers();
      expect(slowNotice()).not.toBeNull();
      expect(fallback()).toBeNull();

      vi.advanceTimersByTime(5_000);
      inlineScriptErrorEvent('boot-crash');

      expect(slowNotice()).toBeNull();
      expect(fallback()?.textContent).toContain('boot-crash');
      expect(fallback()?.querySelector('pre')?.textContent).toContain(
        'boot-crash',
      );
    });

    it('immediately surfaces an unhandled rejection arriving after the 15s slow-load notice', async () => {
      installBootWatchdog();
      parseRoot();

      vi.advanceTimersByTime(15_001);
      await flushObservers();
      expect(slowNotice()).not.toBeNull();

      vi.advanceTimersByTime(5_000);
      rejectionEvent(new Error('late-module-crash'));

      expect(slowNotice()).toBeNull();
      expect(fallback()?.textContent).toContain('late-module-crash');
      expect(fallback()?.querySelector('pre')?.textContent).toContain(
        'late-module-crash',
      );
    });

    it('shows the terminal fallback at 15s when an unhandled rejection was already captured', () => {
      installBootWatchdog();
      parseRoot();

      rejectionEvent(new Error('module init failed'));
      vi.advanceTimersByTime(15_001);

      expect(slowNotice()).toBeNull();
      expect(fallback()?.textContent).toContain('did not start within 15s');
      expect(fallback()?.querySelector('pre')?.textContent).toContain(
        'module init failed',
      );
    });

    it('shows a bilingual offline notice at 15s, updates on online/offline transitions, and escalates at 60s if still unmounted', async () => {
      setOnline(false);
      installBootWatchdog();
      parseRoot();

      vi.advanceTimersByTime(15_001);
      await flushObservers();

      expect(fallback()).toBeNull();
      expect(slowNotice()?.getAttribute('data-boot-slow')).toBe('offline');
      expect(slowNotice()?.textContent).toContain('当前网络已离线');
      expect(slowNotice()?.textContent).toContain('offline');
      expect(slowNotice()?.querySelector('button')?.textContent).toContain(
        'Reload',
      );

      setOnline(true);
      window.dispatchEvent(new Event('online'));
      expect(slowNotice()?.getAttribute('data-boot-slow')).toBe(
        'online-recovered',
      );
      expect(slowNotice()?.textContent).toContain('网络已恢复');
      expect(slowNotice()?.textContent).toContain('Back online');

      setOnline(false);
      window.dispatchEvent(new Event('offline'));
      expect(slowNotice()?.getAttribute('data-boot-slow')).toBe('offline');

      vi.advanceTimersByTime(45_000);
      expect(slowNotice()).toBeNull();
      expect(fallback()?.textContent).toContain('within 60s while offline');
      expect(fallback()?.textContent).toContain('离线状态下');
    });

    it('removes online/offline listeners when the app mounts after an offline slow notice', async () => {
      const removeListener = vi.spyOn(window, 'removeEventListener');
      setOnline(false);
      installBootWatchdog();
      parseRoot();

      vi.advanceTimersByTime(15_001);
      await flushObservers();
      expect(slowNotice()?.getAttribute('data-boot-slow')).toBe('offline');

      mountApp();
      await flushObservers();

      expect(slowNotice()).toBeNull();
      expect(removeListener).toHaveBeenCalledWith(
        'online',
        expect.any(Function),
      );
      expect(removeListener).toHaveBeenCalledWith(
        'offline',
        expect.any(Function),
      );
      removeListener.mockRestore();
    });

    it('keeps the specific early reason when the timer later fires', () => {
      installBootWatchdog();
      parseRoot();

      resourceErrorEvent(
        'http://localhost:5173/main.tsx',
        'Failed to load resource: 504 (Outdated Optimize Dep)',
      );
      vi.advanceTimersByTime(65_000);

      // The generic timeout copy must not overwrite the actionable one.
      expect(fallback()?.textContent).toContain('504 (Outdated Optimize Dep)');
      expect(fallback()?.textContent).not.toContain('did not start');
    });

    it('stays silent once the app has mounted', async () => {
      installBootWatchdog();
      parseRoot();
      mountApp();
      await flushObservers();

      vi.advanceTimersByTime(70_000);

      expect(slowNotice()).toBeNull();
      expect(fallback()).toBeNull();
    });

    it('does not clobber the app when a resource fails after mount', async () => {
      installBootWatchdog();
      const root = parseRoot();
      const app = mountApp();
      await flushObservers();

      resourceErrorEvent('http://localhost:5173/lazy-chunk.js');

      expect(fallback()).toBeNull();
      expect(root.firstElementChild).toBe(app);
    });
  });

  describe('uninstall', () => {
    // The watchdog script runs before #root is parsed, so a MutationObserver
    // created at install time would be constructed against null and silently
    // dropped — the failure this suite exists to pin. Every test here runs in
    // that shipped order.
    it('observes #root even though it is parsed after the script', () => {
      const observed: Node[] = [];
      const Real = globalThis.MutationObserver;
      class Recording extends Real {
        override observe(target: Node, options?: MutationObserverInit): void {
          observed.push(target);
          super.observe(target, options);
        }
      }
      globalThis.MutationObserver = Recording;

      try {
        installBootWatchdog();
        expect(observed).toEqual([]);

        const root = parseRoot();

        expect(observed).toEqual([root]);
      } finally {
        globalThis.MutationObserver = Real;
      }
    });

    it('releases listeners, timer and observer once the app mounts', async () => {
      const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
      const clear = vi.spyOn(globalThis, 'clearTimeout');

      installBootWatchdog();
      const root = parseRoot();
      mountApp();
      await flushObservers();

      expect(disconnect).toHaveBeenCalled();
      expect(clear).toHaveBeenCalled();

      // Behavioural oracle: with the capture-phase listeners gone, nothing
      // can render a fallback any more. Any silently-failed removal (a
      // dropped `true` capture flag, a deleted call site) resurrects one.
      root.textContent = '';
      resourceErrorEvent('http://localhost:5173/late-chunk.js');
      vi.advanceTimersByTime(60_000);

      expect(fallback()).toBeNull();
      disconnect.mockRestore();
      clear.mockRestore();
    });

    it('releases listeners once the fallback is rendered', () => {
      installBootWatchdog();
      const root = parseRoot();

      resourceErrorEvent('http://localhost:5173/main.tsx');
      expect(fallback()).not.toBeNull();

      // The box is terminal, so the watchdog is done: later failures must
      // find nothing listening.
      root.textContent = '';
      resourceErrorEvent('http://localhost:5173/other-chunk.js');
      vi.advanceTimersByTime(60_000);

      expect(fallback()).toBeNull();
    });

    it('uninstalls when the app mounted before the observer installed', async () => {
      installBootWatchdog();
      document.body.insertAdjacentHTML(
        'beforeend',
        '<div id="root"><div data-app></div></div>',
      );
      document.dispatchEvent(new Event('DOMContentLoaded'));

      const root = document.getElementById('root') as HTMLElement;
      root.textContent = '';
      resourceErrorEvent('http://localhost:5173/late-chunk.js');
      vi.advanceTimersByTime(60_000);

      expect(fallback()).toBeNull();
    });
  });
});
