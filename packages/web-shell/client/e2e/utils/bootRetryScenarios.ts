import { expect, type Page, type TestInfo } from '@playwright/test';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import {
  BOOT_RELOAD_BACKOFF_MS,
  installBootRetry,
  MAX_BOOT_RELOADS,
} from './bootRetry';
import { createWebShellDaemonScenario, installMockDaemon } from './mockDaemon';

const SHELL = '[data-web-shell-root]:not([data-web-shell-gate])';
// The initial document plus one per allowed reload. Derived so the budget and
// the counts that pin it cannot drift apart.
const BOOT_ATTEMPTS = MAX_BOOT_RELOADS + 1;
// Long enough that a further reload would have become observable: the last
// backoff is the longest wait the harness can still be sitting in.
const RELOAD_QUIET_WINDOW_MS = Math.max(...BOOT_RELOAD_BACKOFF_MS) + 1_000;
// A reload the harness should never have scheduled is now deferred by the
// first backoff, so a count read at the load event would miss it.
const SPURIOUS_RELOAD_WINDOW_MS = BOOT_RELOAD_BACKOFF_MS[0] + 500;
// Every mount assertion here allows for a second full boot of the graph: the
// suite's 20 s visibility budget measures one, and a cold dev server measured
// 26 s for the first here before the reload even started.
const BOOT_VISIBLE_TIMEOUT_MS = 40_000;
const ENTRY_URL = (sessionId: string, suffix = '') =>
  `/session/${sessionId}?theme=light&language=en${suffix}`;
const MODULE_SCRIPT_TAG_RE = /<script\b[^>]*>/gi;
const entryModulePathByOrigin = new Map<string, Promise<string>>();

function parseEntryModulePath(html: string): string {
  for (const [tag] of html.matchAll(MODULE_SCRIPT_TAG_RE)) {
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue;
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag);
    const src = srcMatch?.[1];
    if (!src) continue;
    const pathname = new URL(src, 'http://127.0.0.1').pathname;
    if (pathname.startsWith('/@')) continue;
    return pathname;
  }
  return '/main.tsx';
}

function fetchDocumentHtml(url: URL): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (html: string) => {
      if (settled) return;
      settled = true;
      resolve(html);
    };
    const client = url.protocol === 'https:' ? https : http;
    const req = client.get(url, { headers: { accept: 'text/html' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.once('end', () => finish(Buffer.concat(chunks).toString('utf8')));
      res.once('close', () => finish(''));
      res.once('error', () => finish(''));
    });
    req.setTimeout(5_000, () => {
      req.destroy();
      finish('');
    });
    req.once('error', () => finish(''));
  });
}

// Resolve the entry script served by index.html so the scenarios work under
// both `vite dev` (`/main.tsx`) and `vite preview` (`/assets/index-*.js`).
function resolveEntryModulePath(baseURL: string): Promise<string> {
  const origin = new URL(baseURL).origin;
  let pending = entryModulePathByOrigin.get(origin);
  if (!pending) {
    pending = fetchDocumentHtml(new URL('/', origin)).then((html) => {
      if (!html) entryModulePathByOrigin.delete(origin);
      return parseEntryModulePath(html);
    });
    entryModulePathByOrigin.set(origin, pending);
  }
  return pending;
}

export interface BootRetryScenario {
  title: string;
  run: (page: Page, testInfo: TestInfo) => Promise<void>;
}

/** Give the page a mocked daemon for the session these scenarios load. */
async function openShell(page: Page, testInfo: TestInfo) {
  const scenario = createWebShellDaemonScenario();
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  return scenario;
}

function trackDocuments(page: Page): string[] {
  const documents: string[] = [];
  page.on('request', (request) => {
    if (
      request.frame() === page.mainFrame() &&
      request.resourceType() === 'document'
    ) {
      documents.push(request.url());
    }
  });
  return documents;
}

/**
 * The boot-retry contract, shared by the desktop and mobile specs.
 *
 * A dev-server boot is a few hundred module requests, so a transient abort
 * (Chromium's net::ERR_NETWORK_CHANGED on a shared pool host) kills the whole
 * graph and the boot watchdog shows "failed to load" instead of the shell.
 * The harness reloads such a boot; without that, every assertion on the shell
 * times out and the shard fails on a run no diff of it caused.
 *
 * The specs call `test()` for each entry so the cases are attributed to the
 * spec file; the mobile projects collect only `*.mobile.spec.ts`, and the
 * engine independence the helper claims is only exercised if they run there.
 */
export const bootRetryScenarios: BootRetryScenario[] = [
  {
    title:
      'an aborted entry module reloads instead of stranding the boot @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      const entryPath = await resolveEntryModulePath(
        String(testInfo.project.use.baseURL),
      );

      let entryRequests = 0;
      await page.route(
        (url) => url.pathname === entryPath,
        async (route) => {
          entryRequests += 1;
          if (entryRequests === 1) {
            await route.abort('failed');
            return;
          }
          await route.fallback();
        },
      );

      await page.goto(ENTRY_URL(scenario.sessionId));

      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });
      await expect(page.locator('[data-boot-fallback]')).toHaveCount(0);
      expect(entryRequests).toBe(2);
    },
  },
  {
    // A single abort is the easy case. The pool host produces storms: the
    // notifier keeps firing for seconds, so attempts queued back-to-back all
    // die inside the window that killed the first one. Reproduce that with a
    // wall-clock window rather than a fixed attempt count — only spacing the
    // retries out lands an attempt after the storm, so this pins the backoff
    // and the budget together.
    title: 'a boot outlasts an abort storm spanning several attempts @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      const entryPath = await resolveEntryModulePath(
        String(testInfo.project.use.baseURL),
      );

      // Anchored to the field, not to the ladder: run 42546153793 aborted
      // scripts across four consecutive seconds. Deriving this from the
      // backoffs would shrink the storm whenever the ladder shrank, and the
      // case would keep passing while the real storm stranded the boot again.
      // The ladder has to outlast this, so shortening it turns this red.
      const STORM_MS = 5_000;
      let stormEndsAt: number | null = null;
      let abortedScripts = 0;
      let entryRequests = 0;

      await page.route('**/*', async (route) => {
        const request = route.request();
        if (
          request.frame() !== page.mainFrame() ||
          request.resourceType() !== 'script'
        ) {
          await route.fallback();
          return;
        }
        if (new URL(request.url()).pathname === entryPath) entryRequests += 1;
        stormEndsAt ??= Date.now() + STORM_MS;
        if (Date.now() < stormEndsAt) {
          abortedScripts += 1;
          await route.abort('failed');
          return;
        }
        await route.fallback();
      });

      await page.goto(ENTRY_URL(scenario.sessionId));

      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });
      await expect(page.locator('[data-boot-fallback]')).toHaveCount(0);
      // Without these the case passes vacuously on a host where the storm
      // never bit: it would just be a normal boot.
      expect(abortedScripts).toBeGreaterThan(0);
      expect(entryRequests).toBeGreaterThan(1);
    },
  },
  {
    // The budget is what keeps a genuinely broken entry module from reloading
    // forever: a bounded number of attempts, then the watchdog panel is the
    // test's failure.
    title:
      'an entry module that never loads stops after the reload budget @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      const entryPath = await resolveEntryModulePath(
        String(testInfo.project.use.baseURL),
      );

      let entryRequests = 0;
      await page.route(
        (url) => url.pathname === entryPath,
        async (route) => {
          entryRequests += 1;
          await route.abort('failed');
        },
      );

      await page.goto(ENTRY_URL(scenario.sessionId));

      // The watchdog paints its panel on the first failed fetch, before the
      // reload it triggers has even been issued, so the panel is not a signal
      // that the budget is spent. Poll the counter instead: engines differ by
      // tens to hundreds of milliseconds between the panel and the reload.
      await expect
        .poll(() => entryRequests, { timeout: 30_000 })
        .toBe(BOOT_ATTEMPTS);
      // Polling sees the last attempt the moment it happens, so the bound
      // needs a quiet window as well: one more reload would follow within a
      // cycle of that attempt's load.
      await page.waitForTimeout(RELOAD_QUIET_WINDOW_MS);
      expect(entryRequests).toBe(BOOT_ATTEMPTS);
      await expect(page.locator('[data-boot-fallback]')).toHaveCount(1);
    },
  },
  {
    // The budget is per boot, not per page: a boot that completes must hand it
    // back, or the next aborted navigation in the same tab finds nothing left.
    title: 'a completed boot keeps the reload budget for later navigations',
    async run(page, testInfo) {
      const navigations = [1, 2, 3];
      // Three aborted-and-reloaded dev-server boots each carry a
      // BOOT_VISIBLE_TIMEOUT_MS (40 s) visibility budget, exceeding the
      // suite's default 60 s test timeout under CI host contention.
      testInfo.setTimeout(
        navigations.length * BOOT_VISIBLE_TIMEOUT_MS + 60_000,
      );
      const scenario = await openShell(page, testInfo);
      const entryPath = await resolveEntryModulePath(
        String(testInfo.project.use.baseURL),
      );

      let entryRequests = 0;
      await page.route(
        (url) => url.pathname === entryPath,
        async (route) => {
          entryRequests += 1;
          if (entryRequests % 2 === 1) {
            await route.abort('failed');
            return;
          }
          const response = await route.fetch();
          await route.fulfill({
            response,
            headers: {
              ...response.headers(),
              'cache-control': 'no-store',
            },
          });
        },
      );

      for (const navigation of navigations) {
        await page.goto(
          ENTRY_URL(scenario.sessionId, `&navigation=${navigation}`),
        );
        await expect(page.locator(SHELL)).toBeVisible({
          timeout: BOOT_VISIBLE_TIMEOUT_MS,
        });
      }

      expect(entryRequests).toBe(6);
    },
  },
  {
    // A document being left can still have module requests in flight; the
    // navigation cancels them and the failure is reported after the
    // destination's own document request, so a frame-only predicate charges it
    // to the new boot and reloads a healthy page.
    title: 'a module cancelled by navigation does not reload the destination',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      // Never settled: the import stays pending until navigation cancels it.
      await page.route('**/pending-import.js', () => {});

      await page.goto(ENTRY_URL(scenario.sessionId, '&navigation=1'));
      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });
      await page.evaluate(() => {
        const pendingUrl = '/pending-import.js';
        void import(/* @vite-ignore */ pendingUrl).catch(() => {});
      });

      const documents = trackDocuments(page);
      await page.goto(ENTRY_URL(scenario.sessionId, '&navigation=2'));
      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });

      await page.waitForTimeout(SPURIOUS_RELOAD_WINDOW_MS);
      expect(documents).toHaveLength(1);
    },
  },
  {
    // The retry keys on main-frame script requests only. A queued fetch that
    // fails during the boot window proves nothing about the graph, and
    // reloading for it would interrupt every page in the suite.
    title: 'a fetch aborted during boot does not reload the page',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      await page.addInitScript(() => {
        void fetch('/boot-probe-fetch').catch(() => {});
      });
      await page.route('**/boot-probe-fetch', (route) => route.abort('failed'));

      const documents = trackDocuments(page);
      await page.goto(ENTRY_URL(scenario.sessionId));
      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });

      await page.waitForTimeout(SPURIOUS_RELOAD_WINDOW_MS);
      expect(documents).toHaveLength(1);
    },
  },
  {
    // Same predicate, other conjunct: a sub-frame script has its own graph, so
    // its failure cannot strand the shell's boot. The frame has to be in the
    // served HTML — a script-inserted iframe does not delay the parent's load,
    // so its failure would arrive after the decision point and prove nothing.
    title: 'a sub-frame script aborted during boot does not reload the page',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      await page.route('**/boot-probe-frame.html', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<!doctype html><script src="/boot-probe-frame.js"></script>',
        }),
      );
      await page.route(
        (url) => url.pathname.startsWith('/session/'),
        async (route) => {
          const request = route.request();
          // The session id is also a route prefix for the app's own API
          // (`/session/:id/load`); only the navigation carries the document.
          if (
            request.resourceType() !== 'document' ||
            !request.isNavigationRequest()
          ) {
            await route.fallback();
            return;
          }
          const response = await route.fetch();
          const body = await response.text();
          await route.fulfill({
            response,
            body: body.replace(
              /<body([^>]*)>/i,
              '<body$1><iframe src="/boot-probe-frame.html" title="boot probe"></iframe>',
            ),
          });
        },
      );
      await page.route('**/boot-probe-frame.js', (route) =>
        route.abort('failed'),
      );

      const documents = trackDocuments(page);
      await page.goto(ENTRY_URL(scenario.sessionId));
      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });

      await page.waitForTimeout(SPURIOUS_RELOAD_WINDOW_MS);
      expect(documents).toHaveLength(1);
    },
  },
  {
    // Specs that install a peer daemon call the installer twice on one page.
    // Two listener sets each reload at the same load event, doubling the
    // navigations a failing boot performs.
    title: 'a second install on the same page does not double the reloads',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      await installBootRetry(page);
      const entryPath = await resolveEntryModulePath(
        String(testInfo.project.use.baseURL),
      );

      let entryRequests = 0;
      await page.route(
        (url) => url.pathname === entryPath,
        async (route) => {
          entryRequests += 1;
          await route.abort('failed');
        },
      );

      const documents = trackDocuments(page);
      await page.goto(ENTRY_URL(scenario.sessionId));

      await expect
        .poll(() => entryRequests, { timeout: 30_000 })
        .toBe(BOOT_ATTEMPTS);
      // The extra listener would fire its own reload on the same load event;
      // hold the page quiet for one cycle so the count is final.
      await page.waitForTimeout(RELOAD_QUIET_WINDOW_MS);
      expect(documents).toHaveLength(BOOT_ATTEMPTS);
      await expect(page.locator('[data-boot-fallback]')).toHaveCount(1);
    },
  },
  {
    // A request issued by the outgoing document *while the next response is
    // pending* also belongs to the page being left. A real server is needed:
    // routed documents commit early enough that the effect disappears.
    title:
      'a module started during a pending navigation does not reload the destination',
    async run(page) {
      const server = http.createServer((request, response) => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/a.html') {
          // The timer fires while the destination's response is in flight.
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(
            '<!doctype html><script>setTimeout(() => {' +
              'void import("/slow.js").catch(() => {});' +
              '}, 200);</script>',
          );
          return;
        }
        if (url.pathname === '/b.html') {
          setTimeout(() => {
            response.writeHead(200, { 'content-type': 'text/html' });
            response.end('<!doctype html><h1>destination</h1>');
          }, 1_000);
          return;
        }
        if (url.pathname === '/slow.js') {
          // Never ends: committing the destination cancels it.
          response.writeHead(200, { 'content-type': 'text/javascript' });
          response.write('export const slow = 1;');
          return;
        }
        response.writeHead(404);
        response.end('not found');
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      try {
        const destinationRequests: string[] = [];
        page.on('request', (request) => {
          if (
            request.frame() === page.mainFrame() &&
            request.resourceType() === 'document' &&
            request.url() === `${origin}/b.html`
          ) {
            destinationRequests.push(request.url());
          }
        });
        await installBootRetry(page);
        await page.goto(`${origin}/a.html`);
        await page.goto(`${origin}/b.html`);
        // A spurious reload is scheduled at the destination's load event and
        // fires one backoff later.
        await page.waitForTimeout(SPURIOUS_RELOAD_WINDOW_MS);
        expect(destinationRequests).toHaveLength(1);
      } finally {
        server.close();
      }
    },
  },
];
