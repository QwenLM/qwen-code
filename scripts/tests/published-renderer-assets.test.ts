/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPackageTarballUrl,
  fetchBufferWithEnvProxy,
  loadPublishedRendererAssets,
  resolveProxyUrlForTarget,
  resolvePublishedRendererCacheDir,
  resolveRegistryUrls,
  shouldBypassProxy,
  verifyPublishedAssetBytes,
  type PublishedRendererAssetSpec,
} from '../../integration-tests/published-renderer-assets.js';

const repoRoot = resolve(import.meta.dirname, '../..');

function sha384Integrity(content: Buffer): string {
  return `sha384-${createHash('sha384').update(content).digest('base64')}`;
}

function makeAssetSpec(
  file: string,
  content: Buffer,
  baseUrl = 'https://unpkg.com/@qwen-code/qwen-code@0.28.3/',
): PublishedRendererAssetSpec {
  return {
    file,
    url: `${baseUrl}${file}`,
    bytes: content.byteLength,
    integrity: sha384Integrity(content),
  };
}

function createTarGz(
  entries: ReadonlyArray<{ name: string; content: Buffer }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(
      `${entry.content.byteLength.toString(8).padStart(11, '0')}\0`,
      124,
      12,
      'ascii',
    );
    header.write('00000000000\0', 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    header.write(
      `${checksum.toString(8).padStart(6, '0')}\0 `,
      148,
      8,
      'ascii',
    );

    blocks.push(header);
    blocks.push(entry.content);
    const pad = (512 - (entry.content.byteLength % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([tag]),
    derLength(content.length),
    content,
  ]);
}

function derSequence(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: readonly Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bytes: readonly number[]): Buffer {
  const needsZero = (bytes[0]! & 0x80) !== 0;
  return derTag(0x02, Buffer.from(needsZero ? [0x00, ...bytes] : bytes));
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const out = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i]!;
    const encoded = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derBitString(content: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), content]));
}

function derUtcTime(date: Date): Buffer {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const yy = pad2(date.getUTCFullYear() % 100);
  const formatted = `${yy}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(formatted, 'ascii'));
}

function createEphemeralLoopbackTlsMaterial(): { key: string; cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const sha256WithRsaAlg = derSequence([
    derOid('1.2.840.113549.1.1.11'),
    Buffer.from([0x05, 0x00]),
  ]);
  const cnName = derSequence([
    derSet([
      derSequence([
        derOid('2.5.4.3'),
        derTag(0x0c, Buffer.from('localhost', 'utf8')),
      ]),
    ]),
  ]);
  const now = Date.now();
  const validity = derSequence([
    derUtcTime(new Date(now - 60 * 60 * 1000)),
    derUtcTime(new Date(now + 24 * 60 * 60 * 1000)),
  ]);
  // Basic Constraints: critical, CA:TRUE (required by OpenSSL 3 when trusting
  // a self-signed cert via `ca`) + Subject Alternative Name for our unroutable
  // test hostname plus loopback.
  const basicConstraintsValue = derSequence([
    Buffer.from([0x01, 0x01, 0xff]), // BOOLEAN TRUE
  ]);
  const sanValue = derSequence([
    derTag(0x82, Buffer.from('pinned-origin.invalid', 'ascii')),
    derTag(0x82, Buffer.from('localhost', 'ascii')),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  ]);
  const extensions = derTag(
    0xa3,
    derSequence([
      derSequence([
        derOid('2.5.29.19'),
        Buffer.from([0x01, 0x01, 0xff]), // critical = TRUE
        derTag(0x04, basicConstraintsValue),
      ]),
      derSequence([derOid('2.5.29.17'), derTag(0x04, sanValue)]),
    ]),
  );
  const tbs = derSequence([
    derTag(0xa0, derInteger([0x02])), // v3
    derInteger([0x01]),
    sha256WithRsaAlg,
    cnName,
    validity,
    cnName,
    spkiDer,
    extensions,
  ]);
  const signature = sign('sha256', tbs, privateKey);
  const certDer = derSequence([tbs, sha256WithRsaAlg, derBitString(signature)]);
  const b64 = certDer
    .toString('base64')
    .match(/.{1,64}/g)!
    .join('\n');
  const cert = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  return { key, cert };
}

async function listenServer(
  server: http.Server | https.Server,
): Promise<number> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP port from test server');
  }
  return address.port;
}

async function closeServer(server: http.Server | https.Server): Promise<void> {
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
    server.closeAllConnections?.();
  });
}

describe('published renderer asset loader', () => {
  const tempDirs: string[] = [];
  const servers: Array<http.Server | https.Server> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await closeServer(servers.pop()!);
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe('proxy and NO_PROXY resolution', () => {
    it('selects protocol-specific proxies and falls back to ALL_PROXY', () => {
      const httpsTarget = new URL('https://unpkg.com/a.js');
      const httpTarget = new URL('http://unpkg.com/a.js');

      expect(
        resolveProxyUrlForTarget(httpsTarget, {
          HTTPS_PROXY: 'http://172.17.0.1:7890',
          HTTP_PROXY: 'http://127.0.0.1:8080',
        })?.href,
      ).toBe('http://172.17.0.1:7890/');

      expect(
        resolveProxyUrlForTarget(httpTarget, {
          HTTPS_PROXY: 'http://172.17.0.1:7890',
          HTTP_PROXY: 'http://127.0.0.1:8080',
        })?.href,
      ).toBe('http://127.0.0.1:8080/');

      expect(
        resolveProxyUrlForTarget(httpsTarget, {
          https_proxy: 'http://lower.proxy:7890',
          HTTPS_PROXY: 'http://upper.proxy:7890',
        })?.href,
      ).toBe('http://lower.proxy:7890/');

      expect(
        resolveProxyUrlForTarget(httpsTarget, {
          ALL_PROXY: '172.17.0.1:7890',
        })?.href,
      ).toBe('http://172.17.0.1:7890/');
    });

    it('skips unsupported proxy schemes and malformed values cleanly', () => {
      const target = new URL('https://unpkg.com/a.js');
      expect(
        resolveProxyUrlForTarget(target, {
          ALL_PROXY: 'socks5://127.0.0.1:1080',
        }),
      ).toBeUndefined();
      expect(
        resolveProxyUrlForTarget(target, {
          HTTPS_PROXY: 'socks5h://127.0.0.1:1080',
          ALL_PROXY: 'http://172.17.0.1:7890',
        })?.href,
      ).toBe('http://172.17.0.1:7890/');
      expect(
        resolveProxyUrlForTarget(target, {
          HTTPS_PROXY: 'http://[invalid',
        }),
      ).toBeUndefined();
    });

    it('enforces NO_PROXY boundary matching including wildcards, trailing dots, ports, and IPv6', () => {
      const unpkg = new URL('https://unpkg.com/a.js');
      const unpkgTrailingDot = new URL('https://unpkg.com./a.js');
      const subUnpkg = new URL('https://cdn.unpkg.com/a.js');
      const lookalike = new URL('https://evilunpkg.com/a.js');
      const customPort = new URL('https://unpkg.com:8443/a.js');
      const ipv6Loopback = new URL('http://[::1]:8080/a.js');
      const ipv6Expanded = new URL('http://[0:0:0:0:0:0:0:1]:8080/a.js');

      expect(shouldBypassProxy(unpkg, { NO_PROXY: '*' })).toBe(true);
      expect(shouldBypassProxy(unpkg, { NO_PROXY: '.unpkg.com' })).toBe(true);
      expect(shouldBypassProxy(subUnpkg, { NO_PROXY: 'unpkg.com' })).toBe(true);
      expect(
        shouldBypassProxy(unpkgTrailingDot, { NO_PROXY: 'unpkg.com' }),
      ).toBe(true);
      expect(shouldBypassProxy(lookalike, { NO_PROXY: 'unpkg.com' })).toBe(
        false,
      );
      expect(shouldBypassProxy(unpkg, { NO_PROXY: 'unpkg.com:443' })).toBe(
        true,
      );
      expect(shouldBypassProxy(customPort, { NO_PROXY: 'unpkg.com:443' })).toBe(
        false,
      );
      expect(
        shouldBypassProxy(ipv6Loopback, {
          NO_PROXY: 'localhost,127.0.0.1,::1',
        }),
      ).toBe(true);
      expect(shouldBypassProxy(ipv6Expanded, { NO_PROXY: '[::1]:8080' })).toBe(
        true,
      );
      expect(shouldBypassProxy(ipv6Loopback, { NO_PROXY: '[::1]:9999' })).toBe(
        false,
      );
    });
  });

  describe('registry and cache path resolution', () => {
    it('prioritizes configured npm registries, deduplicates, and always ends with npmjs', () => {
      expect(resolveRegistryUrls({})).toEqual(['https://registry.npmjs.org']);
      expect(
        resolveRegistryUrls({
          npm_config_registry: 'https://registry.npmmirror.com/',
        }),
      ).toEqual([
        'https://registry.npmmirror.com',
        'https://registry.npmjs.org',
      ]);
      expect(
        resolveRegistryUrls({
          npm_config_registry: 'https://registry.npmjs.org/',
          NPM_CONFIG_REGISTRY: 'https://mirror.example.test/npm/',
        }),
      ).toEqual([
        'https://registry.npmjs.org',
        'https://mirror.example.test/npm',
      ]);
      expect(
        resolveRegistryUrls({
          npm_config_registry: 'file:///etc/passwd',
          NPM_CONFIG_REGISTRY: 'https://registry.npmmirror.com/?token=bad',
        }),
      ).toEqual(['https://registry.npmjs.org']);
    });

    it('builds scoped and unscoped tarball URLs', () => {
      expect(
        buildPackageTarballUrl(
          'https://registry.npmmirror.com/',
          '@qwen-code/qwen-code',
          '0.28.3',
        ),
      ).toBe(
        'https://registry.npmmirror.com/@qwen-code/qwen-code/-/qwen-code-0.28.3.tgz',
      );
      expect(
        buildPackageTarballUrl('https://registry.npmjs.org', 'pkg', '1.2.3'),
      ).toBe('https://registry.npmjs.org/pkg/-/pkg-1.2.3.tgz');
    });

    it('resolves cache directories from env and rejects unsafe version segments', () => {
      expect(
        resolvePublishedRendererCacheDir(
          { QWEN_TRANSCRIPT_RENDERER_CACHE_DIR: '/var/cache/renderer' },
          '0.28.3',
        ),
      ).toBe(resolve('/var/cache/renderer', '0.28.3'));
      expect(
        resolvePublishedRendererCacheDir(
          { XDG_CACHE_HOME: '/tmp/xdg', HOME: '/tmp/home' },
          '0.28.3',
        ),
      ).toBe(
        join('/tmp/xdg', 'qwen-code', 'published-renderer-cache', '0.28.3'),
      );
      expect(
        resolvePublishedRendererCacheDir({ HOME: '/tmp/home' }, '0.28.3'),
      ).toBe(
        join(
          '/tmp/home',
          '.cache',
          'qwen-code',
          'published-renderer-cache',
          '0.28.3',
        ),
      );
      expect(
        resolvePublishedRendererCacheDir({ HOME: '/tmp/home' }, '../escape'),
      ).toBeUndefined();
    });
  });

  describe('fetchBufferWithEnvProxy end-to-end networking', () => {
    it('routes HTTP requests via proxy with Basic Auth and re-evaluates NO_PROXY across redirects', async () => {
      const directHits: Array<{ url?: string; proxyAuth?: string }> = [];
      const directServer = http.createServer((req, res) => {
        directHits.push({
          url: req.url,
          proxyAuth: req.headers['proxy-authorization'],
        });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end('redirected-direct-payload');
      });
      servers.push(directServer);
      const directPort = await listenServer(directServer);

      const proxyRecords: Array<{ url?: string; auth?: string }> = [];
      const proxyServer = http.createServer((req, res) => {
        proxyRecords.push({
          url: req.url,
          auth: req.headers['proxy-authorization'],
        });
        if (req.url === 'http://origin.example.test/start') {
          res.writeHead(302, {
            location: `http://127.0.0.1:${directPort}/final`,
          });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
      servers.push(proxyServer);
      const proxyPort = await listenServer(proxyServer);

      const body = await fetchBufferWithEnvProxy(
        'http://origin.example.test/start',
        {
          timeoutMs: 5_000,
          env: {
            HTTP_PROXY: `http://user:s%40cret@127.0.0.1:${proxyPort}`,
            NO_PROXY: '127.0.0.1',
          },
        },
      );

      expect(body.toString('utf8')).toBe('redirected-direct-payload');
      expect(proxyRecords).toEqual([
        {
          url: 'http://origin.example.test/start',
          auth: `Basic ${Buffer.from('user:s@cret').toString('base64')}`,
        },
      ]);
      expect(directHits).toEqual([{ url: '/final', proxyAuth: undefined }]);
    });

    it('tunnels HTTPS requests through an HTTP CONNECT proxy with Basic Auth', async () => {
      const { key, cert } = createEphemeralLoopbackTlsMaterial();
      const observedHostHeaders: string[] = [];
      const tlsOrigin = https.createServer({ key, cert }, (req, res) => {
        observedHostHeaders.push(req.headers.host ?? '');
        res.writeHead(200, { 'content-type': 'text/javascript' });
        res.end(`https-ok:${req.url}`);
      });
      servers.push(tlsOrigin);
      const originPort = await listenServer(tlsOrigin);

      const connectCalls: Array<{ authority?: string; auth?: string }> = [];
      const connectProxy = http.createServer((_req, res) => {
        res.writeHead(405);
        res.end();
      });
      connectProxy.on('connect', (req, clientSocket, head) => {
        connectCalls.push({
          authority: req.url,
          auth: req.headers['proxy-authorization'],
        });
        // Map the unroutable hostname `pinned-origin.invalid:443` to our local
        // TLS server so a direct-connection regression fails with ENOTFOUND.
        if (req.url !== 'pinned-origin.invalid:443') {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          return;
        }
        const upstream = net.connect(originPort, '127.0.0.1', () => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length > 0) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
        upstream.on('close', () => clientSocket.destroy());
        clientSocket.on('close', () => upstream.destroy());
      });
      servers.push(connectProxy);
      const proxyPort = await listenServer(connectProxy);

      const body = await fetchBufferWithEnvProxy(
        'https://pinned-origin.invalid/export-transcript-document.js',
        {
          timeoutMs: 5_000,
          env: {
            HTTPS_PROXY: `http://ci:pass@127.0.0.1:${proxyPort}`,
          },
          tlsOptions: { ca: cert },
        },
      );

      expect(body.toString('utf8')).toBe(
        'https-ok:/export-transcript-document.js',
      );
      expect(observedHostHeaders).toEqual(['pinned-origin.invalid']);
      expect(connectCalls).toEqual([
        {
          authority: 'pinned-origin.invalid:443',
          auth: `Basic ${Buffer.from('ci:pass').toString('base64')}`,
        },
      ]);

      // Without trusting the test CA, TLS verification must stay fail-closed.
      await expect(
        fetchBufferWithEnvProxy(
          'https://pinned-origin.invalid/export-transcript-document.js',
          {
            timeoutMs: 5_000,
            env: {
              HTTPS_PROXY: `http://ci:pass@127.0.0.1:${proxyPort}`,
            },
          },
        ),
      ).rejects.toThrow(/self-signed|certificate/i);
    });

    it('surfaces HTTP CONNECT proxy rejection, timeouts, and truncated responses', async () => {
      const rejectingProxy = http.createServer();
      rejectingProxy.on('connect', (_req, clientSocket) => {
        clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      });
      servers.push(rejectingProxy);
      const rejectingProxyPort = await listenServer(rejectingProxy);

      await expect(
        fetchBufferWithEnvProxy('https://unpkg.com/a.js', {
          timeoutMs: 5_000,
          env: { HTTPS_PROXY: `http://127.0.0.1:${rejectingProxyPort}` },
        }),
      ).rejects.toThrow(/Proxy CONNECT unpkg\.com:443 failed: HTTP 407/);

      const stallServer = http.createServer((req, res) => {
        if (req.url === '/slow') {
          // Intentionally hold open until client times out.
          return;
        }
        if (req.url === '/truncated') {
          res.writeHead(200, { 'content-length': '1000' });
          res.write('partial');
          res.socket?.destroy();
        }
      });
      servers.push(stallServer);
      const stallPort = await listenServer(stallServer);

      await expect(
        fetchBufferWithEnvProxy(`http://127.0.0.1:${stallPort}/slow`, {
          timeoutMs: 150,
          env: {},
        }),
      ).rejects.toThrow(/timed out after 150ms/);

      await expect(
        fetchBufferWithEnvProxy(`http://127.0.0.1:${stallPort}/truncated`, {
          timeoutMs: 5_000,
          env: {},
        }),
      ).rejects.toThrow(/Incomplete response|socket hang up|aborted/i);
    });
  });

  describe('loadPublishedRendererAssets fallback, verification, and caching', () => {
    const jsBytes = Buffer.from('console.log("legacy-renderer-v1");\n', 'utf8');
    const cssBytes = Buffer.from(
      '.legacy-renderer { color: green; }\n',
      'utf8',
    );
    const specs = [
      makeAssetSpec('export-transcript-document.js', jsBytes),
      makeAssetSpec('export-transcript-document.css', cssBytes),
    ];

    it('caches verified CDN downloads and serves subsequent runs with zero network calls', async () => {
      const cacheDir = makeTempDir('renderer-cache-');
      const requested: string[] = [];

      const first = await loadPublishedRendererAssets({
        packageName: '@qwen-code/qwen-code',
        version: '0.28.3',
        assets: specs,
        cacheDir,
        fetchBytes: async (url) => {
          requested.push(url);
          if (url.endsWith('.js')) return jsBytes;
          if (url.endsWith('.css')) return cssBytes;
          throw new Error(`unexpected ${url}`);
        },
      });
      expect(first).toEqual([jsBytes, cssBytes]);
      expect(requested).toEqual(specs.map((spec) => spec.url));

      const second = await loadPublishedRendererAssets({
        packageName: '@qwen-code/qwen-code',
        version: '0.28.3',
        assets: specs,
        cacheDir,
        fetchBytes: async (url) => {
          throw new Error(`network must not be called on cache hit: ${url}`);
        },
      });
      expect(second).toEqual([jsBytes, cssBytes]);
    });

    it('heals corrupted cache entries by re-downloading and atomically replacing them', async () => {
      const cacheDir = makeTempDir('renderer-corrupt-cache-');
      await loadPublishedRendererAssets({
        packageName: '@qwen-code/qwen-code',
        version: '0.28.3',
        assets: specs,
        cacheDir,
        fetchBytes: async (url) => (url.endsWith('.js') ? jsBytes : cssBytes),
      });

      const entries = readdirSync(cacheDir);
      expect(entries).toHaveLength(2);
      const corruptedPath = join(cacheDir, entries[0]!);
      writeFileSync(corruptedPath, Buffer.from('tampered-bytes', 'utf8'));

      let downloads = 0;
      const healed = await loadPublishedRendererAssets({
        packageName: '@qwen-code/qwen-code',
        version: '0.28.3',
        assets: specs,
        cacheDir,
        fetchBytes: async (url) => {
          downloads += 1;
          return url.endsWith('.js') ? jsBytes : cssBytes;
        },
      });
      expect(healed).toEqual([jsBytes, cssBytes]);
      expect(downloads).toBe(2);

      // The healed cache entry must now verify cleanly offline.
      const afterHeal = await loadPublishedRendererAssets({
        packageName: '@qwen-code/qwen-code',
        version: '0.28.3',
        assets: specs,
        cacheDir,
        fetchBytes: async () => {
          throw new Error('should read healed cache');
        },
      });
      expect(afterHeal).toEqual([jsBytes, cssBytes]);
      expect(readdirSync(cacheDir).some((name) => name.endsWith('.tmp'))).toBe(
        false,
      );
    });

    it('falls back from corrupted or failing CDN to npm_config_registry and extracts real tar.gz', async () => {
      const tarball = createTarGz([
        { name: 'package/export-transcript-document.js', content: jsBytes },
        { name: 'package/export-transcript-document.css', content: cssBytes },
      ]);
      const calls: Array<{ url: string; timeoutMs: number }> = [];

      const loaded = await loadPublishedRendererAssets({
        packageName: '@qwen-code/qwen-code',
        version: '0.28.3',
        assets: specs,
        cacheDir: null,
        env: { npm_config_registry: 'https://registry.npmmirror.com/' },
        fetchBytes: async (url, timeoutMs) => {
          calls.push({ url, timeoutMs });
          if (url.startsWith('https://unpkg.com/')) {
            // Simulate a captive portal / CDN returning HTTP 200 wrong bytes.
            return Buffer.from('<html>blocked</html>', 'utf8');
          }
          if (
            url ===
            'https://registry.npmmirror.com/@qwen-code/qwen-code/-/qwen-code-0.28.3.tgz'
          ) {
            return tarball;
          }
          throw new Error(`unexpected ${url}`);
        },
      });

      expect(loaded).toEqual([jsBytes, cssBytes]);
      expect(calls).toContainEqual({
        url: 'https://registry.npmmirror.com/@qwen-code/qwen-code/-/qwen-code-0.28.3.tgz',
        timeoutMs: 60_000,
      });
    });

    it('falls back from failing mirror to registry.npmjs.org within the 300s test budget', async () => {
      const tarball = createTarGz([
        { name: 'package/export-transcript-document.js', content: jsBytes },
        { name: 'package/export-transcript-document.css', content: cssBytes },
      ]);
      const timeouts = new Map<string, number>();

      const loaded = await loadPublishedRendererAssets({
        packageName: '@qwen-code/qwen-code',
        version: '0.28.3',
        assets: specs,
        cacheDir: null,
        env: { npm_config_registry: 'https://registry.npmmirror.com' },
        fetchBytes: async (url, timeoutMs) => {
          timeouts.set(url, timeoutMs);
          if (url.startsWith('https://registry.npmjs.org/')) return tarball;
          throw new Error(`network down for ${url}`);
        },
      });

      expect(loaded).toEqual([jsBytes, cssBytes]);
      const cdnBudget = timeouts.get(specs[0]!.url)!;
      const mirrorBudget = timeouts.get(
        'https://registry.npmmirror.com/@qwen-code/qwen-code/-/qwen-code-0.28.3.tgz',
      )!;
      const npmjsBudget = timeouts.get(
        'https://registry.npmjs.org/@qwen-code/qwen-code/-/qwen-code-0.28.3.tgz',
      )!;
      expect(cdnBudget).toBe(15_000);
      expect(mirrorBudget).toBe(60_000);
      expect(npmjsBudget).toBe(150_000);
      expect(cdnBudget + mirrorBudget + npmjsBudget).toBeLessThan(300_000);

      const splitTimeouts = new Map<string, number>();
      await loadPublishedRendererAssets({
        packageName: '@qwen-code/qwen-code',
        version: '0.28.3',
        assets: specs,
        cacheDir: null,
        env: {
          npm_config_registry: 'https://mirror-a.example.test',
          NPM_CONFIG_REGISTRY: 'https://mirror-b.example.test',
        },
        fetchBytes: async (url, timeoutMs) => {
          splitTimeouts.set(url, timeoutMs);
          if (url.startsWith('https://registry.npmjs.org/')) return tarball;
          throw new Error(`down ${url}`);
        },
      });
      const mirrorAUrl =
        'https://mirror-a.example.test/@qwen-code/qwen-code/-/qwen-code-0.28.3.tgz';
      const mirrorBUrl =
        'https://mirror-b.example.test/@qwen-code/qwen-code/-/qwen-code-0.28.3.tgz';
      const npmjsUrl =
        'https://registry.npmjs.org/@qwen-code/qwen-code/-/qwen-code-0.28.3.tgz';
      expect(splitTimeouts.get(mirrorAUrl)).toBe(30_000);
      expect(splitTimeouts.get(mirrorBUrl)).toBe(30_000);
      const totalSplit =
        splitTimeouts.get(specs[0]!.url)! +
        splitTimeouts.get(mirrorAUrl)! +
        splitTimeouts.get(mirrorBUrl)! +
        splitTimeouts.get(npmjsUrl)!;
      expect(totalSplit).toBe(225_000);
      expect(totalSplit).toBeLessThan(300_000);
    });

    it('reports every attempted source and underlying error cause when all sources fail', async () => {
      const cdnCause = Object.assign(new Error('connect ETIMEDOUT'), {
        code: 'ETIMEDOUT',
      });
      const cdnErr = new TypeError('fetch failed', { cause: cdnCause });

      let caught: unknown;
      try {
        await loadPublishedRendererAssets({
          packageName: '@qwen-code/qwen-code',
          version: '0.28.3',
          assets: specs,
          cacheDir: null,
          env: { npm_config_registry: 'https://registry.npmmirror.com' },
          fetchBytes: async (url) => {
            if (url.startsWith('https://unpkg.com/')) throw cdnErr;
            if (url.startsWith('https://registry.npmmirror.com/')) {
              throw new Error('mirror HTTP 503');
            }
            throw new Error('Request timed out after 150000ms');
          },
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(AggregateError);
      const agg = caught as AggregateError;
      expect(agg.errors).toHaveLength(3);
      expect(agg.message).toContain(
        'Cannot load the published renderer from the CDN or npm',
      );
      expect(agg.message).toContain('CDN: fetch failed (cause: ETIMEDOUT');
      expect(agg.message).toContain(
        'npm (https://registry.npmmirror.com): mirror HTTP 503',
      );
      expect(agg.message).toContain(
        'npm (https://registry.npmjs.org): Request timed out after 150000ms',
      );
    });

    it('tolerates an unwritable cache path without failing verified downloads', async () => {
      const parent = makeTempDir('renderer-unwritable-');
      const blockingFile = join(parent, 'not-a-directory');
      writeFileSync(blockingFile, 'occupied');

      const loaded = await loadPublishedRendererAssets({
        packageName: '@qwen-code/qwen-code',
        version: '0.28.3',
        assets: specs,
        cacheDir: join(blockingFile, '0.28.3'),
        fetchBytes: async (url) => (url.endsWith('.js') ? jsBytes : cssBytes),
      });
      expect(loaded).toEqual([jsBytes, cssBytes]);
    });

    it('aborts the sibling CDN request immediately when the first CDN asset fails', async () => {
      const tarball = createTarGz([
        { name: 'package/export-transcript-document.js', content: jsBytes },
        { name: 'package/export-transcript-document.css', content: cssBytes },
      ]);
      let siblingAborted = false;

      const loaded = await loadPublishedRendererAssets({
        packageName: '@qwen-code/qwen-code',
        version: '0.28.3',
        assets: specs,
        cacheDir: null,
        fetchBytes: async (url, _timeoutMs, signal) => {
          if (url === specs[0]!.url) {
            throw new Error('fast cdn failure');
          }
          if (url === specs[1]!.url) {
            return await new Promise<Buffer>((_resolve, reject) => {
              const onAbort = () => {
                siblingAborted = true;
                reject(new Error('sibling aborted'));
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener('abort', onAbort, { once: true });
            });
          }
          return tarball;
        },
      });

      expect(loaded).toEqual([jsBytes, cssBytes]);
      expect(siblingAborted).toBe(true);
    });

    it('rejects byte-length and sha384 mismatches in verifyPublishedAssetBytes', () => {
      expect(() =>
        verifyPublishedAssetBytes(Buffer.from('short'), specs[0]!, 'probe'),
      ).toThrow(/expected \d+ bytes, got 5/);
      const wrongSameLength = Buffer.alloc(jsBytes.byteLength, 0x41);
      expect(() =>
        verifyPublishedAssetBytes(wrongSameLength, specs[0]!, 'probe'),
      ).toThrow(/expected integrity sha384-/);
    });
  });

  describe('chat-transcript-document browser gate wiring', () => {
    it('loads the pinned legacy renderer through loadPublishedRendererAssets while keeping byte and sha384 checks', () => {
      const gateSource = readFileSync(
        join(repoRoot, 'integration-tests/chat-transcript-document.test.ts'),
        'utf8',
      );
      expect(gateSource).toContain(
        "import { loadPublishedRendererAssets } from './published-renderer-assets.js';",
      );
      expect(gateSource).toContain('await loadPublishedRendererAssets({');
      expect(gateSource).toContain(
        'expect(asset.byteLength, url).toBe(bytes);',
      );
      expect(gateSource).toContain(
        "`sha384-${createHash('sha384').update(asset).digest('base64')}`",
      );
    });
  });
});
