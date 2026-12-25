import { expect, test, type ConsoleMessage, type Request } from './utils/test';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  ARTIFACT_HOST_CSP_HEADER,
  wrapArtifactHtml,
} from '@qwen-code/qwen-code-core/tools/artifact/html.js';
import { artifactPreviewDocument } from '../components/artifacts/artifactUtils';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

function savedArtifact(version: number): DaemonSessionArtifact {
  return {
    id: `saved-${version}`,
    title: `Page version ${version}`,
    kind: 'html',
    storage: 'published',
    source: 'tool',
    status: 'available',
    retention: 'restorable',
    clientRetained: false,
    createdAt: `2026-09-07T00:0${version}:00.000Z`,
    updatedAt: `2026-09-07T00:0${version}:00.000Z`,
    toolCallId: `publish-${version}`,
    toolName: 'Artifact',
    url: `file:///runtime/snapshots/${version}/index.html`,
    metadata: {
      artifactType: 'web_preview_snapshot',
      publishedUrl: 'http://127.0.0.1:1/stopped-server',
    },
  };
}

test('@smoke offline HTML remains interactive but cannot navigate out of its parent', async ({
  page,
}) => {
  const requests: string[] = [];
  const target = createServer((req, res) => {
    requests.push(req.url ?? '');
    res.end('Navigation escaped');
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  try {
    const address = target.address();
    if (!address || typeof address === 'string')
      throw new Error('No target port');
    const destination = `http://127.0.0.1:${address.port}/leak?content=private`;
    const html = `<style>body{background:rgb(12, 34, 56)}</style><img alt="Embedded" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"><audio preload="auto" src="data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA=="></audio><button id="count">Count: 0</button><button id="parent">Probe parent</button><button id="navigate">Navigate</button><script>let n=0;document.querySelector('#count').onclick=()=>document.querySelector('#count').textContent='Count: '+(++n);document.querySelector('#parent').onclick=()=>{try{parent.document.body.textContent='Escaped'}catch{document.querySelector('#parent').textContent='Blocked'}};document.querySelector('#navigate').onclick=()=>window['location']['href']=${JSON.stringify(destination)}</script>`;
    const violations: string[] = [];
    page.on('console', (message) => {
      if (message.text().includes('Content Security Policy'))
        violations.push(message.text());
    });
    const response = await page.goto('/e2e/composer-layout-harness.html');
    expect(response?.headers()['content-security-policy']).toContain(
      "default-src 'self'",
    );
    expect(response?.headers()['content-security-policy']).toContain(
      "media-src 'self' data:",
    );
    expect(response?.headers()['content-security-policy']).toContain(
      'frame-src http: https: blob:;',
    );
    await page.setContent(
      '<iframe title="Offline preview" sandbox="allow-scripts"></iframe>',
    );
    await page.locator('iframe').evaluate(
      (frame, document) => {
        (frame as HTMLIFrameElement).srcdoc = document;
      },
      artifactPreviewDocument(html, 'Document'),
    );
    const content = page
      .frameLocator('iframe[title="Offline preview"]')
      .frameLocator('iframe');
    await content.getByRole('button', { name: 'Count: 0' }).click();
    await expect(
      content.getByRole('button', { name: 'Count: 1' }),
    ).toBeVisible();
    await expect(content.locator('body')).toHaveCSS(
      'background-color',
      'rgb(12, 34, 56)',
    );
    await expect
      .poll(() =>
        content
          .getByAltText('Embedded')
          .evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBe(1);
    await expect
      .poll(() =>
        content
          .locator('audio')
          .evaluate((audio) => (audio as HTMLAudioElement).readyState),
      )
      .toBeGreaterThan(0);
    await content.getByRole('button', { name: 'Probe parent' }).click();
    await expect(
      content.getByRole('button', { name: 'Blocked' }),
    ).toBeVisible();
    await content.getByRole('button', { name: 'Navigate' }).click();
    await expect
      .poll(() => violations.some((message) => message.includes('frame-src')))
      .toBe(true);
    expect(requests).toEqual([]);
    expect(
      page.frames().some((frame) => frame.url().startsWith(destination)),
    ).toBe(false);
  } finally {
    await new Promise<void>((resolve, reject) =>
      target.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('opens each saved delivery after closing and reloading, with inline interaction', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1500, height: 1000 });
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: ['session_events', 'session_artifacts'] },
    events: [
      userTextEvent('Build the first page.', { id: 1 }),
      toolCallEvent(
        'publish-1',
        'Artifact',
        { file_path: '/tmp/page.html' },
        { id: 2 },
      ),
      assistantTextEvent('First version saved.', { id: 3 }),
      turnCompleteEvent('first', { id: 4 }),
      userTextEvent('Change it to version two.', { id: 5 }),
      toolCallEvent(
        'publish-2',
        'Artifact',
        { file_path: '/tmp/page.html' },
        { id: 6 },
      ),
      assistantTextEvent('Second version saved.', { id: 7 }),
      turnCompleteEvent('second', { id: 8 }),
    ],
    artifacts: [savedArtifact(1), savedArtifact(2)],
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const reads: string[] = [];
  let missing = false;
  await page.route('**/artifacts/saved-*/content', async (route) => {
    const match = /\/saved-(\d)\/content$/.exec(
      new URL(route.request().url()).pathname,
    );
    expect(route.request().url()).toContain(`/session/${scenario.sessionId}/`);
    reads.push(match![1]!);
    if (missing) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: '{"error":"artifact_snapshot_unavailable"}',
      });
      return;
    }
    await route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><style>body{font:20px system-ui;padding:30px;background:#f5f5f5}</style><h1>Version ${match![1]}</h1><button id="count">Count: 0</button><button id="navigate">Navigate</button><script>let n=0;document.querySelector('#count').onclick=()=>document.querySelector('#count').textContent='Count: '+(++n);document.querySelector('#navigate').onclick=()=>location.href='https://example.invalid/blocked'</script>`,
    });
  });
  const liveRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('stopped-server')) liveRequests.push(req.url());
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  const transcript = page.locator('[data-web-shell-message-list]');
  const frame = page
    .frameLocator('iframe[title="Saved webpage version"]')
    .frameLocator('iframe');
  for (const version of [1, 2, 1]) {
    await transcript
      .locator(`[title="Page version ${version}"] > button`)
      .click();
    await expect(frame.getByRole('heading')).toHaveText(`Version ${version}`);
    await frame.getByRole('button', { name: 'Count: 0' }).click();
    await expect(frame.getByRole('button', { name: 'Count: 1' })).toBeVisible();
    await expect(page.locator('[data-web-shell-saved-preview]')).toContainText(
      'Saved version',
    );
    if (version === 2) {
      const readCount = reads.length;
      const violations: string[] = [];
      const navigations: string[] = [];
      const recordViolation = (message: ConsoleMessage) => {
        if (message.text().includes('Content Security Policy')) {
          violations.push(message.text());
        }
      };
      const recordNavigation = (request: Request) => {
        if (request.url().startsWith('https://example.invalid/')) {
          navigations.push(request.url());
        }
      };
      page.on('console', recordViolation);
      page.on('request', recordNavigation);
      await frame
        .getByRole('button', { name: 'Navigate', exact: true })
        .click();
      try {
        // The wrapper's frame-src 'none' is the containment: the attempt is
        // reported and blocked before any request or frame commit, not
        // inferred from the document disappearing into an error page.
        await expect
          .poll(() => violations.some((text) => text.includes('frame-src')))
          .toBe(true);
        expect(navigations).toEqual([]);
        expect(
          page
            .frames()
            .some((candidate) =>
              candidate.url().startsWith('https://example.invalid/'),
            ),
        ).toBe(false);
      } finally {
        page.off('console', recordViolation);
        page.off('request', recordNavigation);
      }
      missing = true;
      await page
        .getByRole('button', { name: 'Refresh preview', exact: true })
        .click();
      await expect(frame.getByRole('heading')).toHaveText('Version 2');
      await expect(
        frame.getByRole('button', { name: 'Count: 0' }),
      ).toBeVisible();
      expect(reads).toHaveLength(readCount);
      missing = false;
      await page.reload();
      await expect(frame.getByRole('heading')).toHaveText('Version 2');
      await expect(
        frame.getByRole('button', { name: 'Count: 0' }),
      ).toBeVisible();
    }
    await page
      .getByRole('button', {
        name: `Close Page version ${version}`,
        exact: true,
      })
      .click();
    await expect(
      page.locator('iframe[title="Saved webpage version"]'),
    ).toHaveCount(0);
    await page.reload();
  }
  expect(
    reads.filter((version, index) => reads[index - 1] !== version),
  ).toEqual(['1', '2', '1']);
  expect(reads.length).toBeLessThanOrEqual(8);
  expect(liveRequests).toEqual([]);
  missing = true;
  await transcript.locator('[title="Page version 1"] > button').click();
  await expect(
    page.locator('[data-web-shell-saved-preview] [role="alert"]'),
  ).toContainText('missing or has changed');
  await expect(
    page.locator('iframe[title="Saved webpage version"]'),
  ).toHaveCount(0);
  expect(liveRequests).toEqual([]);
});

type PublishedArtifactShape =
  | 'fragment'
  | 'explicit-head'
  | 'implicit-head-leading-script'
  | 'implicit-head-body-only';

function buildFirstScriptProbeSource(
  shape: PublishedArtifactShape,
  probeUrl: string,
  navigateUrl?: string,
): string {
  const firstScript = `<script>
const root = document.documentElement;
root.dataset.fetchState = 'pending';
root.dataset.violations = '';
document.addEventListener('securitypolicyviolation', (event) => {
  const directive = event.effectiveDirective || event.violatedDirective || '';
  root.dataset.violations = root.dataset.violations
    ? root.dataset.violations + ',' + directive
    : directive;
});
fetch(${JSON.stringify(probeUrl)})
  .then((res) => {
    root.dataset.fetchState = 'ok:' + res.status;
  })
  .catch(() => {
    root.dataset.fetchState = 'blocked';
  });
</script>`;
  const navButton = navigateUrl
    ? `<button id="navigate">Navigate</button>`
    : '';
  const navHandler = navigateUrl
    ? `document.querySelector('#navigate').onclick = () => { window['location']['href'] = ${JSON.stringify(navigateUrl)}; };`
    : '';
  const body = `<h1>${shape}</h1><button id="count">Count: 0</button><button id="origin">Check origin</button><button id="parent">Probe parent</button>${navButton}<script>
let n = 0;
document.querySelector('#count').onclick = () => {
  document.querySelector('#count').textContent = 'Count: ' + (++n);
};
document.querySelector('#origin').onclick = () => {
  document.querySelector('#origin').textContent = 'Origin: ' + window.origin;
};
document.querySelector('#parent').onclick = () => {
  try {
    parent.document.body.textContent = 'Escaped';
  } catch {
    document.querySelector('#parent').textContent = 'Blocked';
  }
};
${navHandler}
</script>`;

  switch (shape) {
    case 'fragment':
      return `${firstScript}${body}`;
    case 'explicit-head':
      return `<!doctype html><html><head>${firstScript}<title>Explicit Head Report</title><style>body{background:rgb(15, 23, 42);color:#fff}</style></head><body>${body}</body></html>`;
    case 'implicit-head-leading-script':
      return `<!doctype html><html>${firstScript}<body>${body}</body></html>`;
    case 'implicit-head-body-only':
      return `<!doctype html><html><body>${firstScript}${body}</body></html>`;
  }
}

test('@smoke published Artifact HTML blocks first-script egress across document shapes and separates host CSP headers', async ({
  page,
}) => {
  const probeHits: string[] = [];
  const publishedPages = new Map<string, string>();
  const server = createServer((req, res) => {
    const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (requestUrl.pathname === '/probe') {
      probeHits.push(requestUrl.searchParams.get('case') ?? 'unknown');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      res.end('reached');
      return;
    }
    if (requestUrl.pathname === '/frame-host') {
      const src = requestUrl.searchParams.get('src') ?? '/hosted/explicit-head';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><body><iframe title="Framed artifact" src="${src}"></iframe></body></html>`,
      );
      return;
    }
    const html = publishedPages.get(requestUrl.pathname);
    if (!html) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const headers: Record<string, string> = {
      'Content-Type': 'text/html; charset=utf-8',
    };
    if (requestUrl.pathname.startsWith('/hosted/')) {
      headers['Content-Security-Policy'] = ARTIFACT_HOST_CSP_HEADER;
    }
    res.writeHead(200, headers);
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'qwen-artifact-csp-'));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No loopback server port');
    }
    const origin = `http://127.0.0.1:${address.port}`;

    // Positive control: an unprotected document's first script reaches the listener
    // both over file:// and over HTTP.
    const controlFileHtml = buildFirstScriptProbeSource(
      'explicit-head',
      `${origin}/probe?case=control-file`,
    );
    const controlFilePath = path.join(tempDir, 'control.html');
    await writeFile(controlFilePath, controlFileHtml, 'utf8');
    await page.goto(pathToFileURL(controlFilePath).href);
    await expect
      .poll(() => page.locator('html').getAttribute('data-fetch-state'))
      .toBe('ok:200');
    expect(probeHits).toEqual(['control-file']);

    const controlHttpHtml = buildFirstScriptProbeSource(
      'explicit-head',
      `${origin}/probe?case=control-http`,
    );
    publishedPages.set('/control', controlHttpHtml);
    await page.goto(`${origin}/control`);
    await expect
      .poll(() => page.locator('html').getAttribute('data-fetch-state'))
      .toBe('ok:200');
    expect(probeHits).toEqual(['control-file', 'control-http']);

    // Clear positive control hits before checking wrapped Artifact outputs.
    probeHits.length = 0;

    const shapes: PublishedArtifactShape[] = [
      'fragment',
      'explicit-head',
      'implicit-head-leading-script',
      'implicit-head-body-only',
    ];

    for (const shape of shapes) {
      const fileHtml = wrapArtifactHtml(
        buildFirstScriptProbeSource(
          shape,
          `${origin}/probe?case=file-${shape}`,
        ),
        `File ${shape}`,
      );
      const httpHtml = wrapArtifactHtml(
        buildFirstScriptProbeSource(
          shape,
          `${origin}/probe?case=http-${shape}`,
        ),
        `HTTP ${shape}`,
      );
      const filePath = path.join(tempDir, `${shape}.html`);
      await writeFile(filePath, fileHtml, 'utf8');
      publishedPages.set(`/published/${shape}`, httpHtml);

      for (const target of [
        { mode: 'file', url: pathToFileURL(filePath).href },
        { mode: 'http', url: `${origin}/published/${shape}` },
      ]) {
        const consoleMessages: string[] = [];
        const onConsole = (message: ConsoleMessage) => {
          consoleMessages.push(message.text());
        };
        page.on('console', onConsole);
        try {
          await page.goto(target.url);
          await expect
            .poll(() => page.locator('html').getAttribute('data-fetch-state'))
            .toBe('blocked');
          await expect
            .poll(() => page.locator('html').getAttribute('data-violations'))
            .toContain('connect-src');
          await expect
            .poll(() =>
              consoleMessages.some(
                (text) =>
                  text.includes('Content Security Policy') &&
                  text.includes('connect-src'),
              ),
            )
            .toBe(true);
          expect(
            consoleMessages.filter((text) =>
              /directive '(?:frame-ancestors|sandbox)' is ignored/i.test(text),
            ),
          ).toEqual([]);
          await page.getByRole('button', { name: 'Count: 0' }).click();
          await expect(
            page.getByRole('button', { name: 'Count: 1' }),
          ).toBeVisible();
          if (shape === 'explicit-head') {
            await expect(page.locator('body')).toHaveCSS(
              'background-color',
              'rgb(15, 23, 42)',
            );
          }
          if (target.mode === 'http' && shape === 'explicit-head') {
            await page.getByRole('button', { name: 'Check origin' }).click();
            await expect(
              page.getByRole('button', { name: `Origin: ${origin}` }),
            ).toBeVisible();
          }
        } finally {
          page.off('console', onConsole);
        }
      }
    }

    expect(probeHits).toEqual([]);

    // Hosting-specific HTTP response header guarantees: opaque origin and framing block.
    const hostedHtml = wrapArtifactHtml(
      buildFirstScriptProbeSource(
        'explicit-head',
        `${origin}/probe?case=hosted-explicit-head`,
      ),
      'Hosted Report',
    );
    publishedPages.set('/hosted/explicit-head', hostedHtml);

    await page.goto(`${origin}/hosted/explicit-head`);
    await expect
      .poll(() => page.locator('html').getAttribute('data-fetch-state'))
      .toBe('blocked');
    await expect
      .poll(() => page.locator('html').getAttribute('data-violations'))
      .toContain('connect-src');
    await page.getByRole('button', { name: 'Count: 0' }).click();
    await expect(page.getByRole('button', { name: 'Count: 1' })).toBeVisible();
    await page.getByRole('button', { name: 'Check origin' }).click();
    await expect(
      page.getByRole('button', { name: 'Origin: null' }),
    ).toBeVisible();

    // Positive framing control: standalone HTML without an HTTP frame-ancestors
    // header can still be framed over HTTP (because <meta> ignores frame-ancestors).
    await page.goto(`${origin}/frame-host?src=/published/explicit-head`);
    await expect(
      page
        .frameLocator('iframe[title="Framed artifact"]')
        .getByRole('button', { name: 'Count: 0' }),
    ).toBeVisible();

    const frameViolations: string[] = [];
    const onFrameConsole = (message: ConsoleMessage) => {
      if (message.text().includes('Content Security Policy')) {
        frameViolations.push(message.text());
      }
    };
    page.on('console', onFrameConsole);
    try {
      await page.goto(`${origin}/frame-host?src=/hosted/explicit-head`);
      await expect
        .poll(() =>
          frameViolations.some((text) => text.includes('frame-ancestors')),
        )
        .toBe(true);
      await expect(
        page
          .frameLocator('iframe[title="Framed artifact"]')
          .getByRole('button', { name: 'Count: 0' }),
      ).toHaveCount(0);
    } finally {
      page.off('console', onFrameConsole);
    }

    expect(probeHits).toEqual([]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('@smoke saved preview keeps published Artifact HTML interactive, sandboxed, and blocked from network egress', async ({
  page,
}, testInfo) => {
  const probeHits: string[] = [];
  const navHits: string[] = [];
  const listener = createServer((req, res) => {
    const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (requestUrl.pathname === '/probe') {
      probeHits.push(requestUrl.searchParams.get('case') ?? 'unknown');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      res.end('reached');
      return;
    }
    if (requestUrl.pathname === '/nav') {
      navHits.push(requestUrl.pathname);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('escaped');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve) =>
    listener.listen(0, '127.0.0.1', resolve),
  );
  try {
    const address = listener.address();
    if (!address || typeof address === 'string') {
      throw new Error('No listener port');
    }
    const listenerOrigin = `http://127.0.0.1:${address.port}`;
    const shapes: Array<{ version: number; shape: PublishedArtifactShape }> = [
      { version: 1, shape: 'fragment' },
      { version: 2, shape: 'explicit-head' },
      { version: 3, shape: 'implicit-head-leading-script' },
      { version: 4, shape: 'implicit-head-body-only' },
    ];
    const wrappedByVersion = new Map<number, string>(
      shapes.map(({ version, shape }) => [
        version,
        wrapArtifactHtml(
          buildFirstScriptProbeSource(
            shape,
            `${listenerOrigin}/probe?case=saved-${shape}`,
            `${listenerOrigin}/nav`,
          ),
          `Page version ${version}`,
        ),
      ]),
    );

    await page.setViewportSize({ width: 1500, height: 1000 });
    const scenario = createWebShellDaemonScenario({
      capabilities: { features: ['session_events', 'session_artifacts'] },
      events: shapes.flatMap(({ version }, index) => {
        const base = index * 4;
        return [
          userTextEvent(`Build page ${version}.`, { id: base + 1 }),
          toolCallEvent(
            `publish-${version}`,
            'Artifact',
            { file_path: `/tmp/page-${version}.html` },
            { id: base + 2 },
          ),
          assistantTextEvent(`Version ${version} saved.`, { id: base + 3 }),
          turnCompleteEvent(`turn-${version}`, { id: base + 4 }),
        ];
      }),
      artifacts: shapes.map(({ version }) => savedArtifact(version)),
    });
    await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.route('**/artifacts/saved-*/content', async (route) => {
      const match = /\/saved-(\d)\/content$/.exec(
        new URL(route.request().url()).pathname,
      );
      const html = wrappedByVersion.get(Number(match?.[1]));
      if (!html) {
        await route.fulfill({ status: 404, body: 'missing' });
        return;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: html,
      });
    });

    await page.goto(`/session/${scenario.sessionId}?language=en`);
    const transcript = page.locator('[data-web-shell-message-list]');
    const frame = page
      .frameLocator('iframe[title="Saved webpage version"]')
      .frameLocator('iframe');

    for (const { version, shape } of shapes) {
      const consoleMessages: string[] = [];
      const onConsole = (message: ConsoleMessage) => {
        consoleMessages.push(message.text());
      };
      page.on('console', onConsole);
      try {
        await transcript
          .locator(`[title="Page version ${version}"] > button`)
          .click();
        await expect(frame.getByRole('heading')).toHaveText(shape);
        await expect(
          frame.getByRole('button', { name: 'Count: 0' }),
        ).toBeVisible();
        await expect
          .poll(() => frame.locator('html').getAttribute('data-fetch-state'))
          .toBe('blocked');
        await expect
          .poll(() => frame.locator('html').getAttribute('data-violations'))
          .toMatch(/connect-src|default-src/);
        await expect
          .poll(() =>
            consoleMessages.some(
              (text) =>
                text.includes('Content Security Policy') &&
                /connect-src|default-src/.test(text),
            ),
          )
          .toBe(true);
        expect(
          consoleMessages.filter((text) =>
            /directive '(?:frame-ancestors|sandbox)' is ignored/i.test(text),
          ),
        ).toEqual([]);

        await frame.getByRole('button', { name: 'Count: 0' }).click();
        await expect(
          frame.getByRole('button', { name: 'Count: 1' }),
        ).toBeVisible();
        if (shape === 'explicit-head') {
          await expect(frame.locator('body')).toHaveCSS(
            'background-color',
            'rgb(15, 23, 42)',
          );
        }

        await frame.getByRole('button', { name: 'Check origin' }).click();
        await expect(
          frame.getByRole('button', { name: 'Origin: null' }),
        ).toBeVisible();

        await frame.getByRole('button', { name: 'Probe parent' }).click();
        await expect(
          frame.getByRole('button', { name: 'Blocked' }),
        ).toBeVisible();

        await frame.getByRole('button', { name: 'Navigate' }).click();
        await expect
          .poll(() =>
            consoleMessages.some((text) => text.includes('frame-src')),
          )
          .toBe(true);
      } finally {
        page.off('console', onConsole);
      }
    }

    expect(probeHits).toEqual([]);
    expect(navHits).toEqual([]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
