/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { readIndexHtml } from './test/indexHtmlTestUtils';
import { withThemeBoot } from '../theme-build';

/**
 * Parse the real index.html the way a browser does — inline scripts execute
 * during parsing, in document order — instead of hand-placing #root around a
 * hand-installed watchdog. The bug this file guards against was invisible to
 * a simulated order: a MutationObserver built at install time is constructed
 * against a #root that has not been parsed yet.
 */
interface ManualClock {
  advance(ms: number): void;
}

function createManualClock(): {
  clock: ManualClock;
  install: (window: JSDOM['window']) => void;
} {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  return {
    clock: {
      advance(ms: number) {
        now += ms;
        while (true) {
          let dueId: number | undefined;
          let dueAt = Infinity;
          for (const [id, entry] of timers) {
            if (entry.due <= now && entry.due < dueAt) {
              dueAt = entry.due;
              dueId = id;
            }
          }
          if (dueId === undefined) break;
          const task = timers.get(dueId);
          timers.delete(dueId);
          task?.fn();
        }
      },
    },
    install(window: JSDOM['window']) {
      window.setTimeout = ((fn: () => void, delay = 0) => {
        const id = nextId++;
        timers.set(id, { due: now + Number(delay), fn });
        return id;
      }) as typeof window.setTimeout;
      window.clearTimeout = ((id: number) => {
        timers.delete(id);
      }) as typeof window.clearTimeout;
    },
  };
}

function bootDocument(
  userAgent?: string,
  unsupportedFeature?: [string, string?],
  theme?: 'light' | 'dark',
  appearance?: string,
  options?: {
    onLine?: boolean;
    installClock?: (window: JSDOM['window']) => void;
  },
): JSDOM {
  // Drop only the module script's src: jsdom would try to fetch /main.tsx,
  // and the app never mounting is precisely the state under test.
  const html = withThemeBoot(readIndexHtml()).replace(' src="/main.tsx"', '');

  return new JSDOM(html, {
    runScripts: 'dangerously',
    url: theme
      ? `http://localhost:5173/?theme=${theme}`
      : 'http://localhost:5173/',
    beforeParse(window) {
      options?.installClock?.(window);
      if (options?.onLine !== undefined) {
        Object.defineProperty(window.navigator, 'onLine', {
          configurable: true,
          get: () => options.onLine,
        });
      }
      if (appearance)
        window.localStorage.setItem('qwen-code-web-shell-presets', appearance);
      Object.defineProperty(window, 'CSS', {
        value: {
          supports: (property: string, value?: string) =>
            !unsupportedFeature ||
            property !== unsupportedFeature[0] ||
            value !== unsupportedFeature[1],
        },
      });
      if (userAgent)
        Object.defineProperty(window.navigator, 'userAgent', {
          value: userAgent,
        });
    },
  });
}

function failResource(dom: JSDOM, url: string, message?: string): void {
  const { document, ErrorEvent, Event } = dom.window;
  const script = document.createElement('script');
  script.src = url;
  document.body.appendChild(script);
  script.dispatchEvent(
    message ? new ErrorEvent('error', { message }) : new Event('error'),
  );
}

function root(dom: JSDOM): HTMLElement {
  return dom.window.document.getElementById('root') as HTMLElement;
}

function fallback(dom: JSDOM): Element | null {
  return dom.window.document.querySelector('[data-boot-fallback]');
}

function slowNotice(dom: JSDOM): Element | null {
  return dom.window.document.querySelector('[data-boot-slow]');
}

describe('boot watchdog in a really parsed document', () => {
  it.each([
    'Mozilla/5.0 Chrome/110.0.0.0 Safari/537.36',
    'Mozilla/5.0 Firefox/127.0',
    'Mozilla/5.0 Version/16.3 Mobile/15E148 Safari/604.1',
  ])(
    'shows one update screen inside the real root for %s',
    async (userAgent) => {
      const dom = bootDocument(userAgent);
      await new Promise((resolve) => dom.window.queueMicrotask(resolve));
      expect(
        root(dom).querySelector('[data-boot-fallback]')?.textContent,
      ).toContain('Browser update required');
      expect(
        root(dom).querySelector('[data-boot-fallback]')?.textContent,
      ).toContain('111+');
      expect(
        dom.window.document.querySelectorAll('[data-boot-fallback]'),
      ).toHaveLength(1);
      dom.window.close();
    },
  );

  it.each([
    'Mozilla/5.0 Chrome/111.0.0.0 Safari/537.36',
    'Mozilla/5.0 Firefox/128.0',
    'Mozilla/5.0 Version/16.4 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/113.0.0.0 Mobile Safari/537.36',
  ])('permits the declared browser floor for %s', async (userAgent) => {
    const dom = bootDocument(userAgent);
    await new Promise((resolve) => dom.window.queueMicrotask(resolve));
    expect(
      dom.window.document.documentElement.hasAttribute(
        'data-web-shell-unsupported-browser',
      ),
    ).toBe(false);
    expect(fallback(dom)).toBeNull();
    dom.window.close();
  });

  it.each([
    ['color', 'oklch(0.5 0.1 90)'],
    ['color', 'color-mix(in srgb, red, blue)'],
    ['height', '100dvh'],
    ['container-type', 'inline-size'],
    ['selector(:has(*))', undefined],
  ] as const)(
    'rejects a browser missing CSS.supports(%s, %s)',
    async (property, value) => {
      const feature: [string, string?] = [property, value];
      const dom = bootDocument(
        'Mozilla/5.0 Chrome/111.0.0.0 Safari/537.36',
        feature,
      );
      await new Promise((resolve) => dom.window.queueMicrotask(resolve));
      expect(fallback(dom)?.textContent).toContain('Browser update required');
      dom.window.close();
    },
  );

  it('keeps the update reason when a resource fails on an unsupported browser', () => {
    const dom = bootDocument('Mozilla/5.0 Chrome/110.0.0.0 Safari/537.36');
    failResource(dom, 'http://localhost:5173/main.tsx', 'network failed');
    expect(fallback(dom)?.textContent).toContain('Please update your browser');
    expect(fallback(dom)?.textContent).not.toContain(
      'A required resource failed to load',
    );
    dom.window.close();
  });

  it.each([
    [undefined, '#0d0d0d'],
    ['light', '#f8f9fb'],
  ] as const)(
    'sets the browser color before mount for theme %s',
    (theme, color) => {
      const dom = bootDocument(undefined, undefined, theme);
      const meta = dom.window.document.querySelector(
        'meta[name="theme-color"]',
      );
      expect(meta?.getAttribute('content')).toBe(color);
      dom.window.close();
    },
  );

  it('renders the fallback when a module fails to load', () => {
    const dom = bootDocument();

    failResource(
      dom,
      'http://localhost:5173/main.tsx',
      'Failed to load resource: 504 (Outdated Optimize Dep)',
    );

    expect(fallback(dom)?.textContent).toContain('504 (Outdated Optimize Dep)');
    dom.window.close();
  });

  it('uses saved preset colors before the module loads and if it fails', () => {
    const dom = bootDocument(
      undefined,
      undefined,
      'light',
      JSON.stringify({
        light: 'classic-light',
        overrides: { 'classic-light': { background: '#fffbef' } },
      }),
    );
    const { document } = dom.window;
    expect(
      document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute('content'),
    ).toBe('#fffbef');
    expect(document.documentElement.style.backgroundColor).toBe(
      'rgb(255, 251, 239)',
    );
    failResource(dom, 'http://localhost:5173/main.tsx', 'network failed');
    const box = fallback(dom) as HTMLElement;
    expect(box.style.backgroundColor).toBe('rgb(255, 251, 239)');
    expect(
      document.documentElement.style.getPropertyValue('--web-shell-text'),
    ).toBe('#0a0a0b');
    expect(box.style.color).toBe('rgb(26, 26, 26)');
    const button = box.querySelector('button') as HTMLButtonElement;
    expect(button.style.borderTopColor).toBe('rgb(204, 204, 204)');
    expect(button.style.backgroundColor).toBe('rgb(245, 245, 245)');
    dom.window.close();
  });

  it('paints the fallback with the light canvas and foreground palette', () => {
    const dom = bootDocument(undefined, undefined, 'light');
    failResource(dom, 'http://localhost:5173/main.tsx', 'network failed');
    const box = fallback(dom) as HTMLElement;
    expect(box.style.backgroundColor).toBe('rgb(248, 249, 251)');
    expect(box.style.color).toBe('rgb(36, 39, 46)');
    const button = box.querySelector('button') as HTMLButtonElement;
    expect(button.style.borderTopColor).toBe('rgb(185, 195, 208)');
    expect(button.style.backgroundColor).toBe('rgb(238, 241, 245)');
    dom.window.close();
  });

  it('uninstalls on mount even though #root is parsed after the script', async () => {
    const dom = bootDocument();

    const app = dom.window.document.createElement('div');
    app.setAttribute('data-app', '');
    root(dom).appendChild(app);
    // The mount observer only exists if installation was deferred past
    // parsing; without it nothing ever releases the capture-phase listeners.
    await new Promise((resolve) => dom.window.queueMicrotask(resolve));

    root(dom).textContent = '';
    failResource(dom, 'http://localhost:5173/late-chunk.js');

    expect(fallback(dom)).toBeNull();
    dom.window.close();
  });

  it('shows a theme-aware slow-network notice at 15s and removes it when the app mounts at 20s', async () => {
    const { clock, install } = createManualClock();
    const dom = bootDocument(undefined, undefined, 'light', undefined, {
      onLine: true,
      installClock: install,
    });

    clock.advance(15_000);
    await new Promise((resolve) => dom.window.queueMicrotask(resolve));

    const notice = slowNotice(dom) as HTMLElement | null;
    expect(notice).not.toBeNull();
    expect(notice?.getAttribute('data-boot-slow')).toBe('slow');
    expect(notice?.style.backgroundColor).toBe('rgb(248, 249, 251)');
    expect(fallback(dom)).toBeNull();

    clock.advance(5_000);
    const app = dom.window.document.createElement('div');
    app.setAttribute('data-app', '');
    root(dom).appendChild(app);
    await new Promise((resolve) => dom.window.queueMicrotask(resolve));

    expect(slowNotice(dom)).toBeNull();
    expect(fallback(dom)).toBeNull();
    expect(root(dom).firstElementChild).toBe(app);

    clock.advance(60_000);
    expect(fallback(dom)).toBeNull();
    dom.window.close();
  });

  it('shows an offline notice at 15s, updates on online, and escalates to fallback at 60s if unmounted', async () => {
    const { clock, install } = createManualClock();
    const dom = bootDocument(undefined, undefined, 'dark', undefined, {
      onLine: false,
      installClock: install,
    });

    clock.advance(15_000);
    await new Promise((resolve) => dom.window.queueMicrotask(resolve));

    expect(slowNotice(dom)?.getAttribute('data-boot-slow')).toBe('offline');
    expect(fallback(dom)).toBeNull();

    dom.window.dispatchEvent(new dom.window.Event('online'));
    expect(slowNotice(dom)?.getAttribute('data-boot-slow')).toBe(
      'online-recovered',
    );

    clock.advance(45_000);
    expect(slowNotice(dom)).toBeNull();
    expect(fallback(dom)?.textContent).toContain('within 60s');
    dom.window.close();
  });

  it('clears the offline recovery notice once the app mounts after network returns', async () => {
    const { clock, install } = createManualClock();
    const dom = bootDocument(undefined, undefined, 'dark', undefined, {
      onLine: false,
      installClock: install,
    });

    clock.advance(15_000);
    await new Promise((resolve) => dom.window.queueMicrotask(resolve));
    expect(slowNotice(dom)?.getAttribute('data-boot-slow')).toBe('offline');

    dom.window.dispatchEvent(new dom.window.Event('online'));
    expect(slowNotice(dom)?.getAttribute('data-boot-slow')).toBe(
      'online-recovered',
    );

    clock.advance(5_000);
    const app = dom.window.document.createElement('div');
    app.setAttribute('data-app', '');
    root(dom).appendChild(app);
    await new Promise((resolve) => dom.window.queueMicrotask(resolve));

    expect(slowNotice(dom)).toBeNull();
    expect(fallback(dom)).toBeNull();
    expect(root(dom).firstElementChild).toBe(app);

    clock.advance(60_000);
    expect(fallback(dom)).toBeNull();
    dom.window.close();
  });
});
