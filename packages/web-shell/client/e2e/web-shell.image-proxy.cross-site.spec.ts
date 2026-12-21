/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==',
  'base64',
);

const PAGE_TOKEN = 'page-origin-bearer-token';
const REMOTE_TOKEN = 'remote-daemon-bearer-token';

interface ObservedProxyRequest {
  secFetchSite: string | undefined;
  authorization: string | undefined;
  url: string | undefined;
}

async function startRemoteImageProxyServer(allowedOrigin: string): Promise<{
  port: number;
  requests: ObservedProxyRequest[];
  close: () => Promise<void>;
}> {
  const requests: ObservedProxyRequest[] = [];
  const server: Server = createServer((req, res) => {
    const origin = req.headers.origin;
    if (origin === allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type',
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.url?.startsWith('/image-proxy')) {
      const secFetchSite = req.headers['sec-fetch-site'];
      const authorization = req.headers['authorization'];
      requests.push({
        secFetchSite: Array.isArray(secFetchSite)
          ? secFetchSite[0]
          : secFetchSite,
        authorization: Array.isArray(authorization)
          ? authorization[0]
          : authorization,
        url: req.url,
      });
      // Mirrors packages/cli/src/serve/routes/image-proxy.ts cross-site guard.
      if (
        (Array.isArray(secFetchSite) ? secFetchSite[0] : secFetchSite)
          ?.trim()
          .toLowerCase() === 'cross-site'
      ) {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'cross-site request refused' }));
        return;
      }
      if (authorization !== `Bearer ${REMOTE_TOKEN}`) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'image/png');
      res.end(PNG_1PX);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((ok) => server.listen(0, ok));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    requests,
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections?.();
        server.close(() => ok());
      }),
  };
}

test('cross-site daemon connection falls back to page-origin /image-proxy with page auth while preserving server 403 cross-site guard', async ({
  page,
}, info) => {
  const pageUrl = new URL(String(info.project.use.baseURL));
  const pageOrigin = pageUrl.origin;
  const crossSiteHost =
    pageUrl.hostname === 'localhost' ? '127.0.0.1' : 'localhost';

  const remote = await startRemoteImageProxyServer(pageOrigin);
  try {
    const crossSiteOrigin = `${pageUrl.protocol}//${crossSiteHost}:${remote.port}`;
    const pageProxyRequests: ObservedProxyRequest[] = [];

    const scenario = createWebShellDaemonScenario({
      events: [
        userTextEvent('Show cross-site image.', { id: 1 }),
        assistantTextEvent(
          '![cross-site-shot](https://example.com/cross-site.png)',
          { id: 2 },
        ),
        turnCompleteEvent('cross-site-img', { id: 3 }),
      ],
    });

    await page.addInitScript(
      ({ targetOrigin, pageTok, remoteTok }) => {
        window.sessionStorage.setItem(
          'qwen-daemon-target-confirmed',
          targetOrigin,
        );
        window.sessionStorage.setItem('qwen-daemon-token', pageTok);
        window.sessionStorage.setItem(
          `qwen-daemon-token:${targetOrigin}`,
          remoteTok,
        );
      },
      {
        targetOrigin: crossSiteOrigin,
        pageTok: PAGE_TOKEN,
        remoteTok: REMOTE_TOKEN,
      },
    );

    const daemon = await installMockDaemon(page, scenario, {
      baseURL: crossSiteOrigin,
    });

    // Let /image-proxy on the cross-site server reach the real HTTP server so
    // any accidental cross-site request hits the real Sec-Fetch-Site: cross-site
    // 403 guard instead of being swallowed by the mock daemon route.
    await page.route(`${crossSiteOrigin}/image-proxy*`, (route) =>
      route.continue(),
    );

    // Fulfill page-origin /image-proxy while verifying its auth header.
    await page.route(`${pageOrigin}/image-proxy*`, async (route) => {
      const headers = await route.request().allHeaders();
      pageProxyRequests.push({
        secFetchSite: headers['sec-fetch-site'],
        authorization: headers['authorization'],
        url: route.request().url(),
      });
      if (headers['authorization'] !== `Bearer ${PAGE_TOKEN}`) {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Unauthorized' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: PNG_1PX,
      });
    });

    await page.goto(
      `${pageOrigin}/session/${scenario.sessionId}?daemon=${encodeURIComponent(crossSiteOrigin)}&lang=en`,
    );
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: scenario.sessionId,
        replayedCount: scenario.events.length,
      }),
    );

    await expect(page.getByText('Show cross-site image.')).toBeVisible();

    const img = page.locator('img[alt="cross-site-shot"]');
    await expect(img).toBeVisible();
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLImageElement>(
        'img[alt="cross-site-shot"]',
      );
      return Boolean(el && el.complete && el.naturalWidth === 1);
    });

    expect(await img.getAttribute('src')).toMatch(/^blob:/);
    expect(await img.getAttribute('data-markdown-image-src')).toBe(
      'https://example.com/cross-site.png',
    );
    expect(remote.requests).toEqual([]);
    expect(pageProxyRequests).toHaveLength(1);
    expect(pageProxyRequests[0]?.url).toBe(
      `${pageOrigin}/image-proxy?url=${encodeURIComponent('https://example.com/cross-site.png')}`,
    );
    expect(pageProxyRequests[0]?.authorization).toBe(`Bearer ${PAGE_TOKEN}`);

    // Negative control: a direct browser fetch from the page to the cross-site
    // daemon's /image-proxy genuinely carries Sec-Fetch-Site: cross-site and is
    // still refused with 403 by the server guard.
    const directCrossSiteStatus = await page.evaluate(
      async ({ targetOrigin, token }) => {
        const res = await fetch(
          `${targetOrigin}/image-proxy?url=${encodeURIComponent('https://example.com/cross-site.png')}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        return res.status;
      },
      { targetOrigin: crossSiteOrigin, token: REMOTE_TOKEN },
    );
    expect(directCrossSiteStatus).toBe(403);
    expect(remote.requests).toHaveLength(1);
    expect(remote.requests[0]?.secFetchSite).toBe('cross-site');
  } finally {
    await remote.close();
  }
});

test('same-site cross-port daemon connection uses the target daemon /image-proxy with the target token', async ({
  page,
}, info) => {
  const pageUrl = new URL(String(info.project.use.baseURL));
  const pageOrigin = pageUrl.origin;

  const remote = await startRemoteImageProxyServer(pageOrigin);
  try {
    const sameSiteOrigin = `${pageUrl.protocol}//${pageUrl.hostname}:${remote.port}`;
    const pageProxyRequests: ObservedProxyRequest[] = [];

    const scenario = createWebShellDaemonScenario({
      events: [
        userTextEvent('Show same-site image.', { id: 1 }),
        assistantTextEvent(
          '![same-site-shot](https://example.com/same-site.png)',
          { id: 2 },
        ),
        turnCompleteEvent('same-site-img', { id: 3 }),
      ],
    });

    await page.addInitScript(
      ({ targetOrigin, pageTok, remoteTok }) => {
        window.sessionStorage.setItem(
          'qwen-daemon-target-confirmed',
          targetOrigin,
        );
        window.sessionStorage.setItem('qwen-daemon-token', pageTok);
        window.sessionStorage.setItem(
          `qwen-daemon-token:${targetOrigin}`,
          remoteTok,
        );
      },
      {
        targetOrigin: sameSiteOrigin,
        pageTok: PAGE_TOKEN,
        remoteTok: REMOTE_TOKEN,
      },
    );

    const daemon = await installMockDaemon(page, scenario, {
      baseURL: sameSiteOrigin,
    });

    await page.route(`${sameSiteOrigin}/image-proxy*`, (route) =>
      route.continue(),
    );
    await page.route(`${pageOrigin}/image-proxy*`, async (route) => {
      const headers = await route.request().allHeaders();
      pageProxyRequests.push({
        secFetchSite: headers['sec-fetch-site'],
        authorization: headers['authorization'],
        url: route.request().url(),
      });
      await route.fulfill({ status: 500 });
    });

    await page.goto(
      `${pageOrigin}/session/${scenario.sessionId}?daemon=${encodeURIComponent(sameSiteOrigin)}&lang=en`,
    );
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: scenario.sessionId,
        replayedCount: scenario.events.length,
      }),
    );

    await expect(page.getByText('Show same-site image.')).toBeVisible();

    const img = page.locator('img[alt="same-site-shot"]');
    await expect(img).toBeVisible();
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLImageElement>(
        'img[alt="same-site-shot"]',
      );
      return Boolean(el && el.complete && el.naturalWidth === 1);
    });

    expect(await img.getAttribute('src')).toMatch(/^blob:/);
    expect(pageProxyRequests).toEqual([]);
    expect(remote.requests).toHaveLength(1);
    expect(remote.requests[0]?.secFetchSite).toBe('same-site');
    expect(remote.requests[0]?.authorization).toBe(`Bearer ${REMOTE_TOKEN}`);
  } finally {
    await remote.close();
  }
});
