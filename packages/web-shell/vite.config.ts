import { pierreResources } from './pierre-build';
import { webShellThemes } from './theme-build';
import { exceljsBrowser } from './exceljs-build';
import { staticCompression } from './static-compression-build';
import { statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { resolve, sep } from 'node:path';
import { createServer, defineConfig } from 'vite';
import type {
  Connect,
  PreviewServer,
  ProxyOptions,
  UserConfig,
  ViteDevServer,
} from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import pkg from './package.json' with { type: 'json' };
import { getAllowedDaemonOrigin } from './client/config/daemon';

// Trim + `||`, not `??`: launchers export the variable empty (or blank) when
// no daemon URL is configured, and an empty target makes `new URL()` throw at
// config load.
const daemonTarget =
  process.env['QWEN_DAEMON_URL']?.trim() || 'http://127.0.0.1:4170';

// WHATWG URL keeps the brackets an IPv6 literal needs inside a URL, but a TCP
// probe takes the bare address; `[::1]` reaches DNS and fails with ENOTFOUND.
export function probeHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

// The probe must dial the same authority the proxy does. http-proxy falls back
// to the protocol's default port, so probing 4170 for a port-less URL reports
// a healthy daemon while every proxied request fails on port 80.
export function probeAddress(target: string): { host: string; port: number } {
  const url = new URL(target);
  return {
    host: probeHostname(url.hostname),
    port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
  };
}

const probedTargets = new Set<string>();

// One probe per dev server, not per request: an unreachable daemon is not
// fatal (the E2E suites mock it per page), but the operator learns about it
// at startup instead of through a suite of slow browser timeouts.
export function probeDaemonTarget(
  target: string = daemonTarget,
  connect: typeof createConnection = createConnection,
): void {
  // One probe per target per process: a run that starts several servers
  // against the same daemon learns nothing from repeating it.
  if (probedTargets.has(target)) return;
  probedTargets.add(target);
  const probe = connect(probeAddress(target), () => probe.destroy());
  const unreachable = () => {
    probe.destroy();
    console.warn(
      `[web-shell] no daemon is listening at ${target}; proxied ` +
        'daemon routes answer 502 until one is started (page-level E2E ' +
        'mocks are unaffected)',
    );
  };
  probe.setTimeout(2_000, unreachable);
  probe.once('error', unreachable);
}

// A refused connection, a failed lookup, or a connect-phase timeout means
// nothing was listening; a reset mid-request means a daemon is there but did
// not answer. Only the former is `daemon_unreachable`. The proxy sets no
// read timeout, so ETIMEDOUT here can only come from the connect phase.
const DAEMON_ABSENT_ERRNOS = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENETDOWN',
  'EHOSTDOWN',
]);

export function daemonProxyFailure(
  target: string,
  error: Error & { code?: string },
): { code: string; error: string } {
  const absent = DAEMON_ABSENT_ERRNOS.has(error.code ?? '');
  return {
    code: absent ? 'daemon_unreachable' : 'daemon_proxy_error',
    error: absent
      ? `No daemon answered at ${target} (${error.message}). ` +
        'Start the daemon or install the page-level mock before this request.'
      : `The daemon at ${target} did not complete the request ` +
        `(${error.message}). Check the daemon, or install the page-level mock ` +
        'before this request.',
  };
}

const daemonProxy: ProxyOptions = {
  target: daemonTarget,
  changeOrigin: true,
  bypass: (req) => {
    if (req.url?.startsWith('/api/')) return undefined;
    // These paths overlap daemon route prefixes and client source directories.
    if (
      req.method === 'GET' &&
      (req.url?.startsWith('/extensions/') ||
        req.url?.startsWith('/session-catalog/') ||
        req.url?.startsWith('/live/')) &&
      /\.(?:[cm]?[jt]sx?|css|map)(?:\?|$)/.test(req.url)
    ) {
      return req.url;
    }
    const fetchMode = req.headers['sec-fetch-mode'];
    const fetchDest = req.headers['sec-fetch-dest'];
    const accept = req.headers.accept ?? '';
    const isDocumentNavigation =
      fetchMode === 'navigate' ||
      fetchDest === 'document' ||
      accept.trim().toLowerCase().startsWith('text/html');
    if (isDocumentNavigation) {
      return '/index.html';
    }
    return undefined;
  },
  configure: (proxy) => {
    // Vite's own listener already answers a dead daemon with an empty 500;
    // the lost tests in run 42460891896 were the client's retry cadence, not
    // a hung response. This handler runs first and replaces that empty 500
    // with a labeled 502, so the failure is correctly attributed.
    proxy.on('error', (error, _req, res) => {
      if (!('writeHead' in res) || res.headersSent || res.writableEnded) return;
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(
        // Human text in `error`, machine token in `code`: readDaemonError
        // prefers `error`, so the operator-facing sentence must live there.
        JSON.stringify(daemonProxyFailure(daemonTarget, error)),
      );
    });
    proxy.on('proxyReq', (proxyReq) => {
      proxyReq.removeHeader('origin');
      proxyReq.removeHeader('referer');
    });
    proxy.on('proxyReqWs', (proxyReq) => {
      proxyReq.removeHeader('origin');
      proxyReq.removeHeader('referer');
    });
  },
};

const managedAgentJavaProxy: ProxyOptions = {
  target: process.env['QWEN_MANAGED_AGENT_JAVA_URL'] ?? 'http://127.0.0.1:8080',
  changeOrigin: true,
};

export const QUALIFIED_VOICE_STREAM_PROXY =
  '^/workspaces/[^/]+/voice/stream/?$';
export const MANAGED_AGENT_JAVA_ROUTE_PROXY = '/api/agent/web-shell/v1';
export const MANAGED_AGENT_PUBLIC_ROUTE_PROXY = '/v1/agents';

// Exact-path on purpose. A bare `/brand` prefix would also match
// `/brandContext.ts` — the client source module `main.tsx` and `App.tsx` import
// for a value — and proxy it to the daemon, so the module graph never loads and
// the dev page blanks. Same hazard the `/voice` and `/live` entries document.
export const BRAND_ROUTE_PROXY = '^/brand/?$';

// Exact-path inbox event snapshot (`GET /daemon/inbox`). A bare prefix would
// also capture nested routes; without this entry the SPA fallback answers with
// index.html in dev and preference approvals silently miss the event kind.
export const DAEMON_INBOX_ROUTE_PROXY = '^/daemon/inbox/?$';

// The local-files bridge upgrades here for secondary-workspace sessions;
// without a ws-enabled entry the upgrade is never forwarded in dev and the
// bridge hangs in `connecting`.
export const QUALIFIED_ACP_WS_PROXY = '^/workspaces/[^/]+/acp/?$';

// Shared between `vite dev` and `vite preview` so Playwright preview runs
// mirror dev-server daemon, Managed Agent, and WebSocket proxy routes.
const sharedProxy: Record<string, string | ProxyOptions> = {
  [MANAGED_AGENT_JAVA_ROUTE_PROXY]: managedAgentJavaProxy,
  [MANAGED_AGENT_PUBLIC_ROUTE_PROXY]: managedAgentJavaProxy,
  '/health': daemonProxy,
  '/capabilities': daemonProxy,
  '/api/preview-bridge/sessions': daemonProxy,
  // Web Shell brand (`GET /brand`). Without it the SPA fallback answers with
  // index.html in dev; the client swallows the parse failure and silently
  // keeps the built-in name and logo, so a locally configured `ui.brand`
  // would appear to do nothing.
  [BRAND_ROUTE_PROXY]: daemonProxy,
  '/mcp-app-sandbox': { ...daemonProxy, bypass: undefined },
  // Daemon status report; scoped to the exact route the dashboard uses (a
  // bare `/daemon` prefix would proxy unrelated `/daemon/*` paths). Without
  // it the SPA fallback answers with index.html and the dialog fails JSON
  // parsing in dev.
  '/daemon/status': daemonProxy,
  '/daemon/logs': daemonProxy,
  '/daemon/cleanup': daemonProxy,
  '/daemon/inbox/agent': daemonProxy,
  [DAEMON_INBOX_ROUTE_PROXY]: daemonProxy,
  '/remote-access': daemonProxy,
  '/standalone/sessions': daemonProxy,
  '/session': daemonProxy,
  // Multiplexed SSE used by session-scoped management views.
  '/events': daemonProxy,
  '/permission': daemonProxy,
  '^/workspaces/[^/]+/agent(?:/|$)': daemonProxy,
  '/agent-hosts': daemonProxy,
  [QUALIFIED_VOICE_STREAM_PROXY]: { ...daemonProxy, ws: true },
  [QUALIFIED_ACP_WS_PROXY]: { ...daemonProxy, ws: true },
  '/workspace': daemonProxy,
  // Remote-daemon browse/register proxies. Keys are path-prefix matches,
  // so the `/workspace` entry above cannot reach these; without them the
  // SPA fallback returns index.html in dev and the Add-workspace dialog
  // fails JSON parsing on the browse leg.
  '/remote-workspace-path-suggestions': daemonProxy,
  '/remote-workspaces': daemonProxy,
  '/extensions': daemonProxy,
  '/file': daemonProxy,
  '/stat': daemonProxy,
  '/list': daemonProxy,
  '/glob': daemonProxy,
  // Scheduled-tasks CRUD (the Scheduled Tasks dialog). Prefix-matches
  // `/scheduled-tasks` and `/scheduled-tasks/:id`. Like the routes above,
  // without it the SPA fallback returns index.html in dev and the dialog
  // fails JSON parsing / reports an HTTP error on open.
  '/scheduled-tasks': daemonProxy,
  // Goals page (`GET /goals`). Without it the SPA fallback returns
  // index.html in dev and the page fails JSON parsing on open.
  '/goals': daemonProxy,
  // PR watches page (`GET /autofix-pr/watches`). Same reason as the routes
  // above. The workspace-qualified form is already reached by the
  // `/workspace` prefix; only the primary's unqualified route needs this.
  '/autofix-pr': daemonProxy,
  // Branch CI guard (`GET /autofix-ci/status`, `POST /autofix-ci/probe`,
  // `PUT /autofix-ci/config`). Workspace-qualified forms use `/workspaces`.
  '/autofix-ci': daemonProxy,
  // Token-usage dashboard (Daemon Status "统计" tab). Same reason as the
  // routes above — without it the SPA fallback returns index.html in dev and
  // the tab fails JSON parsing on `GET /usage/dashboard`.
  '/usage': daemonProxy,
  // Standalone-session CRUD (`/standalone/sessions*`) — the sidebar's
  // standalone sessions list/load/create. Without it the SPA fallback
  // returns index.html in dev and clicking or creating a standalone
  // session fails JSON parsing.
  '/standalone': daemonProxy,
  // Live voice routes (`/live/status`, `/live/setup`, ...). The prefix
  // overlaps `client/live/*` source modules; the bypass above exempts
  // those source files from proxying.
  '/live': daemonProxy,
  // Voice dictation is a WebSocket (`/voice/stream`); `ws: true` makes the
  // dev proxy forward the HTTP upgrade to the daemon. Scope it to the exact
  // path — a bare `/voice` prefix would shadow the client's own
  // `client/voice/*` source modules (e.g. `/voice/voiceModels.ts`), which
  // vite must serve, and blanks the page.
  '/voice/stream': { ...daemonProxy, ws: true },
  // Interactive terminal WebSocket (`/terminal`); `ws: true` forwards the
  // HTTP upgrade to the daemon, same as `/voice/stream`.
  '/terminal': { ...daemonProxy, ws: true },
  // ACP WebSocket (`/acp`): the local-files bridge upgrades here to host
  // its client-side MCP server. Exact-path regex, so the prefix cannot
  // shadow a client source module (same reasoning as `/voice/stream`).
  // Without it the dev server answers the upgrade itself and the bridge
  // hangs in `connecting`; production needs no proxy because the daemon
  // serves the page and `/acp` is then same-origin.
  '^/acp/?$': { ...daemonProxy, ws: true },
};

// Shared with vite.lib.config.ts so the app and lib builds can never drift
// onto different syntax floors: esbuild miscompiles xterm's logical
// assignments below ES2021 (#11643), and the lib build bundles the same
// xterm for npm hosts.
export const WEB_SHELL_BUILD_TARGET = 'es2021';

// Development permits same-origin ancestors; production denies them by default.
function developmentCsp(requestUrl: string): string {
  const queryStart = requestUrl.indexOf('?');
  const raw = new URLSearchParams(
    queryStart === -1 ? '' : requestUrl.slice(queryStart + 1),
  );
  const connectOrigins: string[] = [];
  for (const value of [raw.get('daemon'), ...raw.getAll('fanout')]) {
    const origin = getAllowedDaemonOrigin(value || '');
    if (!origin || connectOrigins.includes(origin)) continue;
    const websocket = new URL(origin);
    websocket.protocol = websocket.protocol === 'https:' ? 'wss:' : 'ws:';
    connectOrigins.push(origin, websocket.origin);
  }
  const clientMcpOverWs = process.env['QWEN_SERVE_CLIENT_MCP_OVER_WS'];
  if (
    clientMcpOverWs !== undefined &&
    !['0', 'false'].includes(clientMcpOverWs.trim().toLowerCase())
  ) {
    connectOrigins.push('http://127.0.0.1:47821');
  }
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    `connect-src 'self' ${connectOrigins.join(' ')}`.trim(),
    "worker-src 'self' blob:",
    "base-uri 'none'",
    'frame-src http: https: blob:',
    "frame-ancestors 'self'",
  ].join('; ');
}

export function createDevelopmentMiddleware(): Connect.NextHandleFunction {
  return (req, res, next) => {
    res.setHeader('Content-Security-Policy', developmentCsp(req.url || '/'));
    // Vite resolves the extensionless settings page to settings.ts before SPA fallback.
    if (
      req.method === 'GET' &&
      /^\/settings\/?(?:\?|$)/.test(req.url || '') &&
      req.headers.accept?.includes('text/html')
    ) {
      req.url = '/index.html';
    }
    next();
  };
}

const clientRoot = resolve(__dirname, 'client');

const sharedOptimizeDeps: NonNullable<UserConfig['optimizeDeps']> = {
  exclude: ['@pierre/diffs', 'shiki/wasm', 'exceljs'],
  include: [
    'ssf',
    'shiki-files/core',
    'shiki-files/engine/javascript',
    'shiki-files/engine/oniguruma',
  ],
};

function createSharedResolve(
  command: 'build' | 'serve',
): NonNullable<UserConfig['resolve']> {
  return {
    alias: {
      '@qwen-code/web-shell/daemon-react-sdk': resolve(
        __dirname,
        './client/daemon-react-sdk.ts',
      ),
      '@qwen-code/web-shell/transcript': resolve(
        __dirname,
        './client/transcript.ts',
      ),
      '@': resolve(__dirname, './client'),
      ...(command === 'serve'
        ? {
            '@qwen-code/sdk/daemon': resolve(
              __dirname,
              '../sdk-typescript/src/daemon/index.ts',
            ),
            '@qwen-code/sdk': resolve(
              __dirname,
              '../sdk-typescript/src/index.ts',
            ),
          }
        : {}),
    },
    dedupe: ['react', 'react-dom', '@qwen-code/sdk'],
  };
}

const PREVIEW_STATIC_EXCLUSIONS = new Set([
  '/',
  '/index.html',
  '/sw.js',
  '/main.tsx',
  '/manifest.webmanifest',
]);

function isExistingClientSourceFile(pathname: string): boolean {
  if (
    PREVIEW_STATIC_EXCLUSIONS.has(pathname) ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/v1/agents')
  ) {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  const candidate = resolve(clientRoot, decoded.replace(/^\/+/, ''));
  if (!candidate.startsWith(clientRoot + sep)) return false;
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isPreviewHarnessAssetPath(
  pathname: string,
  harnessActive: boolean,
): boolean {
  if (pathname.startsWith('/e2e/')) return true;
  if (!harnessActive) return false;
  if (
    pathname === '/@react-refresh' ||
    pathname.startsWith('/@vite/') ||
    pathname.startsWith('/@fs/') ||
    pathname.startsWith('/@id/') ||
    pathname.startsWith('/node_modules/')
  ) {
    return true;
  }
  return isExistingClientSourceFile(pathname);
}

// Production `dist/` intentionally omits `client/e2e/**/*.html` test harnesses.
// When Playwright runs under `WEB_SHELL_E2E_USE_PREVIEW=1`, serve the main app
// straight from `dist/` and only boot an in-process Vite dev middleware lazily
// if a spec navigates to `/e2e/*`.
function createE2eHarnessPreviewMiddleware(
  previewServer: PreviewServer,
): Connect.NextHandleFunction {
  let harnessActive = false;
  let closed = false;
  let devServerPromise: Promise<ViteDevServer> | null = null;

  const getDevServer = (): Promise<ViteDevServer> => {
    if (!devServerPromise) {
      devServerPromise = createServer({
        configFile: false,
        root: clientRoot,
        logLevel: 'error',
        optimizeDeps: sharedOptimizeDeps,
        plugins: [
          webShellThemes(),
          pierreResources(),
          exceljsBrowser(),
          react(),
          tailwindcss(),
        ],
        worker: {
          plugins: () => [exceljsBrowser()],
        },
        resolve: createSharedResolve('serve'),
        define: {
          __WEB_SHELL_VERSION__: JSON.stringify(pkg.version),
        },
        server: {
          middlewareMode: true,
          // Keep the harness client on the preview origin instead of Vite's
          // separate middleware port, which the page CSP blocks.
          hmr: { server: previewServer.httpServer },
          headers: {
            'Referrer-Policy': 'no-referrer',
          },
          watch: null,
        },
        appType: 'mpa',
      }).then(
        (devServer) => {
          if (closed) {
            void devServer.close();
          }
          return devServer;
        },
        (error) => {
          devServerPromise = null;
          throw error;
        },
      );
    }
    return devServerPromise;
  };

  previewServer.httpServer.once('close', () => {
    closed = true;
    const pending = devServerPromise;
    devServerPromise = null;
    if (pending) {
      void pending.then(
        (devServer) => devServer.close(),
        () => {},
      );
    }
  });

  return (req, res, next) => {
    const rawUrl = req.url ?? '/';
    const queryIndex = rawUrl.indexOf('?');
    const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    if (!isPreviewHarnessAssetPath(pathname, harnessActive)) {
      next();
      return;
    }
    harnessActive = true;
    void getDevServer().then(
      (devServer) => {
        if (closed) {
          next();
          return;
        }
        devServer.middlewares(req, res, next);
      },
      (error) => next(error),
    );
  };
}

function configureDevelopmentMiddleware(
  server: ViteDevServer | PreviewServer,
): void {
  probeDaemonTarget();
  server.middlewares.use(createDevelopmentMiddleware());
}

function configurePreviewMiddleware(server: PreviewServer): void {
  configureDevelopmentMiddleware(server);
  if (process.env['WEB_SHELL_E2E_USE_PREVIEW'] === '1') {
    server.middlewares.use(createE2eHarnessPreviewMiddleware(server));
  }
}

export default defineConfig(({ command }) => ({
  root: 'client',
  // Worker-only imports otherwise trigger a dev-page reload on first preview.
  optimizeDeps: sharedOptimizeDeps,
  plugins: [
    webShellThemes(),
    pierreResources(),
    exceljsBrowser(),
    react(),
    tailwindcss(),
    {
      name: 'web-shell-development-middleware',
      configureServer: configureDevelopmentMiddleware,
      configurePreviewServer: configurePreviewMiddleware,
    },
    // CI unit-test trees transfer via tar.xz; precompressed .br/.gz companions
    // are incompressible and unused by test shards, inflating the artifact by ~33 MiB.
    ...(command === 'build' && process.env['QWEN_CI_TEST_TREE'] !== '1'
      ? [staticCompression()]
      : []),
  ],
  worker: {
    plugins: () => [exceljsBrowser()],
  },
  resolve: createSharedResolve(command),
  build: {
    reportCompressedSize: process.env['QWEN_CI_TEST_TREE'] !== '1',
    // Avoid esbuild lowering xterm's logical assignments into invalid code.
    target: WEB_SHELL_BUILD_TARGET,
    outDir: '../dist',
    emptyOutDir: process.env['WEB_SHELL_EMPTY_OUT_DIR'] !== '0',
    // The Live Voice capture worklet is loaded with audioWorklet.addModule(),
    // which the Web Shell CSP (`script-src 'self'`, no `data:`) only allows
    // from a same-origin URL. At ~2 KB it is under Vite's default inline
    // limit and would be turned into a `data:` URL — silently, because the
    // client then falls back to the main-thread capture node. Keep it a file.
    assetsInlineLimit: (filePath) =>
      /[\\/]live[\\/]capture-worklet\.js$/.test(filePath) ? false : undefined,
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'client/index.html'),
        // This import-free worker must remain at the origin root so it can
        // control all Web Shell navigation.
        sw: resolve(__dirname, 'client/sw.js'),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'sw' ? '[name].js' : 'assets/[name]-[hash].js',
        format: 'es',
      },
    },
  },
  define: {
    // The single-file executable has a version of its own.
    __WEB_SHELL_VERSION__: JSON.stringify(
      process.env['QWEN_WEB_SHELL_VERSION'] || pkg.version,
    ),
  },
  server: {
    cors: false,
    headers: {
      'Referrer-Policy': 'no-referrer',
    },
    port: 5173,
    // Dev launchers (scripts/managed-agent-dev.js) hand the token-bearing
    // open path through the environment instead of argv: npm echoes expanded
    // argv to its inherited stdio, and argv is world-readable in
    // /proc/<pid>/cmdline. Caveat: server.open spawns the browser launcher
    // with the full URL as an argv element, so on POSIX the token still
    // reaches one world-readable argv before landing in the page — this
    // transport removes only the npm hop's echo. Unset means no browser is
    // opened, as before.
    open: process.env['QWEN_WEB_SHELL_OPEN_PATH'],
    proxy: sharedProxy,
  },
  preview: {
    cors: false,
    headers: {
      'Referrer-Policy': 'no-referrer',
    },
    proxy: sharedProxy,
  },
}));
