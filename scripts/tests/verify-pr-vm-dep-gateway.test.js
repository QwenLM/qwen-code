/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildInputManifest } from '../verify-pr-vm-channel.mjs';
import {
  DEFAULT_ALLOWED_MIRRORS,
  DEFAULT_DEP_VSOCK_PORT,
  createDependencyGateway,
  isBlockedIpAddress,
  parseDepGatewayArgs,
  resolveAndValidateHost,
  validateTargetUrl,
} from '../verify-pr-vm-dep-gateway.mjs';
import {
  buildFirecrackerLaunchPlan,
  buildVfkitLaunchPlan,
  runHardwareRound,
} from '../verify-pr-vm-runner.mjs';

const GUEST_RUNNER_PY = fileURLToPath(
  new URL('../verify-pr-vm-guest-runner.py', import.meta.url),
);
const GUEST_VSOCK_PY = fileURLToPath(
  new URL('../verify-pr-vm-guest-vsock.py', import.meta.url),
);
const GUEST_WORKLOAD_PY = fileURLToPath(
  new URL('../verify-pr-vm-guest-workload.py', import.meta.url),
);

const cleanups = [];

function makeTempDir(prefix = 'vdg-') {
  const base = existsSync('/tmp') ? '/tmp' : tmpdir();
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function listenServer(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        server.close(() => resolve());
      }),
  );
  return server.address().port;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()();
  }
});

describe('verify-pr-vm-dep-gateway IP, URL, and DNS-rebinding guards (D3 / §12.4)', () => {
  it('blocks loopback, private, CGNAT/Aliyun metadata, link-local/AWS metadata, IPv4-mapped, NAT64, 6to4, Teredo, ULA, multicast, and zone-qualified IPs while admitting public unicast IPs', () => {
    const blocked = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.100.100.200', // Aliyun metadata
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254', // AWS/GCP/Azure metadata
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:8.8.8.8',
      '::127.0.0.1',
      '64:ff9b::169.254.169.254',
      '100::1',
      '2001::1',
      '2001:20::1',
      '2001:db8::1',
      '2002:a9fe:a9fe::1',
      'fc00::1',
      'fd00:ec2::254',
      'fe80::1',
      'fe80::1%eth0',
      'ff02::1',
      '',
      'not-an-ip',
    ];
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip).blocked, `should block ${ip}`).toBe(true);
    }

    const publicIps = [
      '1.1.1.1',
      '8.8.8.8',
      '104.16.25.34',
      '172.32.0.1',
      '100.128.0.1',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
    ];
    for (const ip of publicIps) {
      expect(isBlockedIpAddress(ip).blocked, `should allow ${ip}`).toBe(false);
    }
  });

  it('validates HTTPS-only, port 443, hostname allowlist, and rejects bare/obfuscated IPs and mixed public+private DNS answers', async () => {
    const allowedHosts = new Set(['registry.npmjs.org']);
    expect(
      validateTargetUrl('https://registry.npmjs.org/vitest', { allowedHosts })
        .ok,
    ).toBe(true);
    expect(
      validateTargetUrl('https://REGISTRY.NPMJS.ORG./vitest', { allowedHosts })
        .ok,
    ).toBe(true);
    expect(
      validateTargetUrl('http://registry.npmjs.org/vitest', { allowedHosts }),
    ).toMatchObject({ ok: false, category: 'protocol' });
    expect(
      validateTargetUrl('https://registry.npmjs.org:8443/vitest', {
        allowedHosts,
      }),
    ).toMatchObject({ ok: false, category: 'port' });
    expect(
      validateTargetUrl('https://evil.example/vitest', { allowedHosts }),
    ).toMatchObject({ ok: false, category: 'host' });
    expect(
      validateTargetUrl('https://user:pass@registry.npmjs.org/vitest', {
        allowedHosts,
      }),
    ).toMatchObject({
      ok: false,
      category: 'host',
      reason: 'userinfo-refused',
    });
    expect(
      validateTargetUrl('https://169.254.169.254/latest/meta-data/', {
        allowedHosts: new Set(['169.254.169.254']),
      }),
    ).toMatchObject({
      ok: false,
      category: 'host',
      reason: 'ip-literal-refused',
    });
    expect(
      validateTargetUrl('https://2130706433/', {
        allowedHosts: new Set(['2130706433']),
      }),
    ).toMatchObject({ ok: false, category: 'host' });

    // Mixed DNS result (1 public + 1 metadata/loopback) must fail the ENTIRE request
    const mixed = await resolveAndValidateHost('registry.npmjs.org', {
      resolveHost: async () => [
        { address: '104.16.25.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
    });
    expect(mixed.ok).toBe(false);
    expect(mixed.category).toBe('ip');

    const mixedAliyun = await resolveAndValidateHost('registry.npmjs.org', {
      resolveHost: async () => [
        { address: '104.16.25.34', family: 4 },
        { address: '100.100.100.200', family: 4 },
      ],
    });
    expect(mixedAliyun.ok).toBe(false);
    expect(mixedAliyun.category).toBe('ip');

    const clean = await resolveAndValidateHost('registry.npmjs.org', {
      resolveHost: async () => [{ address: '104.16.25.34', family: 4 }],
    });
    expect(clean).toMatchObject({
      ok: true,
      pinnedAddress: '104.16.25.34',
      pinnedFamily: 4,
    });
  });

  it('enforces read-only methods, CONNECT refusal, token revocation, header stripping, pinned-IP anti-rebinding, per-hop redirect allowlisting, and byte/request budgets', async () => {
    const root = makeTempDir('vdg-srv-');
    const tokenFile = join(root, 'token.json');
    writeFileSync(
      tokenFile,
      `${JSON.stringify({ runId: 'dg-test', revoked: false })}\n`,
      { mode: 0o600 },
    );

    const upstreamSeen = [];
    const upstream = http.createServer((req, res) => {
      upstreamSeen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
      });
      if (req.url === '/pkg-ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"name":"pkg-ok"}');
        return;
      }
      if (req.url === '/redir-allowed') {
        res.writeHead(302, {
          location: `http://cdn.mirror.test:${upstreamPort}/pkg-ok`,
        });
        // Write a partial slow body on the 302 response to exercise destroying
        // hop-0 without racing hop-1 DNS resolution into a spurious 502.
        res.write('redirecting...');
        return;
      }
      if (req.url === '/redir-evil') {
        res.writeHead(302, {
          location: `http://evil.attacker.test:${upstreamPort}/steal`,
        });
        res.end();
        return;
      }
      if (req.url === '/redir-metadata') {
        res.writeHead(302, {
          location: `http://rebind.mirror.test:${upstreamPort}/meta`,
        });
        res.end();
        return;
      }
      if (req.url === '/redir-loop') {
        res.writeHead(302, {
          location: `http://npm.mirror.test:${upstreamPort}/redir-loop`,
        });
        res.end();
        return;
      }
      if (req.url === '/huge-declared') {
        res.writeHead(200, { 'content-length': '999999' });
        res.end('x'.repeat(1024));
        return;
      }
      if (req.url === '/huge-stream') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write(Buffer.alloc(2048, 0x41));
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    const upstreamPort = await listenServer(upstream);

    let dnsCalls = 0;
    const token = 'dep-tok-secret-123';
    const nonce = 'dep-nonce-456';
    const gw = createDependencyGateway({
      token,
      nonce,
      tokenFile,
      allowInsecureHttp: true,
      unsafeDisableIpGuardForTest: false,
      mirrors: {
        npm: {
          baseUrl: `http://npm.mirror.test:${upstreamPort}`,
          allowedHosts: [
            'npm.mirror.test',
            'cdn.mirror.test',
            'rebind.mirror.test',
          ],
        },
      },
      maxRequests: 20,
      maxResponseBytes: 1024,
      maxTotalBytes: 4096,
      maxRedirects: 2,
      // Simulate DNS behavior: allow `npm.mirror.test` and `cdn.mirror.test`
      // only when we explicitly test IP blocking separately below; for this
      // server we verify `rebind.mirror.test` returns AWS metadata IP and fails closed.
      resolveHost: async (host) => {
        dnsCalls += 1;
        if (host === 'rebind.mirror.test') {
          return [{ address: '169.254.169.254', family: 4 }];
        }
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });
    // Because 127.0.0.1 is blocked by default when unsafeDisableIpGuardForTest=false,
    // verify that real IP blocking denies even allowlisted hosts resolving to 127.0.0.1!
    const gwStrictPort = await listenServer(gw);
    const blockedLoopback = await fetch(
      `http://127.0.0.1:${gwStrictPort}/t/${token}/npm/pkg-ok`,
    );
    expect(blockedLoopback.status).toBe(403);
    expect(await blockedLoopback.text()).toMatch(/blocked-ip:127\.0\.0\.1/);
    expect(upstreamSeen).toHaveLength(0);
    expect(gw.getStats().rejectedIp).toBe(1);

    // Now test the full gateway behavior with a local upstream fixture where
    // `rebind.mirror.test` resolves to metadata (still rejected via custom check
    // on a second strict gateway) and `npm.mirror.test` / `cdn.mirror.test` connect
    // to our local HTTP fixture with single-lookup pinned connect.
    let lookupCountForPkg = 0;
    const gw2 = createDependencyGateway({
      token,
      nonce,
      tokenFile,
      allowInsecureHttp: true,
      unsafeDisableIpGuardForTest: true,
      mirrors: {
        npm: {
          baseUrl: `http://npm.mirror.test:${upstreamPort}`,
          allowedHosts: ['npm.mirror.test', 'cdn.mirror.test'],
        },
      },
      maxRequests: 20,
      maxResponseBytes: 1024,
      maxTotalBytes: 4096,
      maxRedirects: 2,
      resolveHost: async (host) => {
        if (host === 'cdn.mirror.test') {
          await new Promise((r) => setTimeout(r, 40));
        }
        if (host === 'npm.mirror.test') {
          lookupCountForPkg += 1;
          // If a second lookup were ever performed (DNS rebinding TOCTOU),
          // return a dead port/IP that would break the request.
          if (lookupCountForPkg === 1) {
            return [{ address: '127.0.0.1', family: 4 }];
          }
        }
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });
    const gwPort = await listenServer(gw2);

    // 1. Health endpoint echoes nonce without touching upstream
    const health = await fetch(`http://127.0.0.1:${gwPort}/__health`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe(nonce);
    expect(upstreamSeen).toHaveLength(0);

    // 2. Rejects unauthorized token, unknown route, path traversal, and non-GET/HEAD
    expect(
      (await fetch(`http://127.0.0.1:${gwPort}/t/wrong-tok/npm/pkg-ok`)).status,
    ).toBe(401);
    expect(
      (await fetch(`http://127.0.0.1:${gwPort}/t/${token}/unknown/pkg-ok`))
        .status,
    ).toBe(403);
    expect(
      (await fetch(`http://127.0.0.1:${gwPort}/t/${token}/npm/%2e%2e/secret`))
        .status,
    ).toBe(403);
    expect(
      (
        await fetch(`http://127.0.0.1:${gwPort}/t/${token}/npm/pkg-ok`, {
          method: 'POST',
          body: 'exfil',
        })
      ).status,
    ).toBe(405);

    // 3. Rejects HTTP CONNECT tunnel
    const connectResp = await new Promise((resolve, reject) => {
      const sock = net.connect(gwPort, '127.0.0.1', () => {
        sock.write(
          'CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n',
        );
      });
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('utf8');
      });
      sock.on('end', () => resolve(buf));
      sock.on('error', reject);
    });
    expect(connectResp).toContain('403 Forbidden');

    // 3b. Rejects HTTP Upgrade / WebSocket tunneling
    const upgradeResp = await new Promise((resolve, reject) => {
      const sock = net.connect(gwPort, '127.0.0.1', () => {
        sock.write(
          `GET /t/${token}/npm/pkg-ok HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
        );
      });
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('utf8');
      });
      sock.on('end', () => resolve(buf));
      sock.on('error', reject);
    });
    expect(upgradeResp).toContain('403 Forbidden');

    // 4. Valid GET strips sensitive headers and `/t/<token>`, resolves DNS ONCE
    lookupCountForPkg = 0;
    const okRes = await fetch(
      `http://127.0.0.1:${gwPort}/t/${token}/npm/pkg-ok`,
      {
        headers: {
          authorization: 'Bearer client-leak',
          cookie: 'session=leak',
          'proxy-authorization': 'Bearer proxy-leak',
          accept: 'application/json',
        },
      },
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('{"name":"pkg-ok"}');
    expect(lookupCountForPkg).toBe(1);
    expect(upstreamSeen).toHaveLength(1);
    expect(upstreamSeen[0].url).toBe('/pkg-ok');
    expect(upstreamSeen[0].headers.authorization).toBeUndefined();
    expect(upstreamSeen[0].headers.cookie).toBeUndefined();
    expect(upstreamSeen[0].headers['proxy-authorization']).toBeUndefined();
    expect(upstreamSeen[0].headers.accept).toBe('application/json');

    // 5. Redirect to allowlisted CDN succeeds; redirect to evil host or loop fails 403
    const redirOk = await fetch(
      `http://127.0.0.1:${gwPort}/t/${token}/npm/redir-allowed`,
    );
    expect(redirOk.status).toBe(200);
    expect(await redirOk.text()).toBe('{"name":"pkg-ok"}');

    const redirEvil = await fetch(
      `http://127.0.0.1:${gwPort}/t/${token}/npm/redir-evil`,
    );
    expect(redirEvil.status).toBe(403);
    expect(await redirEvil.text()).toMatch(
      /host-not-allowlisted:evil\.attacker\.test/,
    );

    const redirLoop = await fetch(
      `http://127.0.0.1:${gwPort}/t/${token}/npm/redir-loop`,
    );
    expect(redirLoop.status).toBe(403);
    expect(await redirLoop.text()).toMatch(/maxRedirects/);

    // 6. Byte budgets block both declared Content-Length and streaming overflow
    const hugeDeclared = await fetch(
      `http://127.0.0.1:${gwPort}/t/${token}/npm/huge-declared`,
    );
    expect(hugeDeclared.status).toBe(413);

    await expect(
      fetch(`http://127.0.0.1:${gwPort}/t/${token}/npm/huge-stream`).then((r) =>
        r.text(),
      ),
    ).rejects.toThrow();

    // 7. Rejects GET carrying a non-zero Content-Length body (smuggling/DoS defense)
    const getWithBodyResp = await new Promise((resolve, reject) => {
      const sock = net.connect(gwPort, '127.0.0.1', () => {
        sock.write(
          `GET /t/${token}/npm/pkg-ok HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello`,
        );
      });
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('utf8');
      });
      sock.on('end', () => resolve(buf));
      sock.on('error', reject);
    });
    expect(getWithBodyResp).toContain('400 Bad Request');

    // Rejects fragment `#` and rejects non-https / credentialed mirror URLs at startup
    expect(
      (await fetch(`http://127.0.0.1:${gwPort}/t/${token}/npm/pkg-ok%23frag`))
        .status,
    ).toBe(404);
    const rawHashResp = await new Promise((resolve, reject) => {
      const sock = net.connect(gwPort, '127.0.0.1', () => {
        sock.write(
          `GET /t/${token}/npm/pkg-ok#frag HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
        );
      });
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('utf8');
      });
      sock.on('end', () => resolve(buf));
      sock.on('error', reject);
    });
    expect(rawHashResp).toContain('403 Forbidden');
    expect(() =>
      createDependencyGateway({
        token: 't',
        nonce: 'n',
        mirrors: { npm: 'http://registry.npmjs.org' },
      }),
    ).toThrow(/must use https:/);
    expect(() =>
      createDependencyGateway({
        token: 't',
        nonce: 'n',
        mirrors: { npm: 'https://user:pass@registry.npmjs.org' },
      }),
    ).toThrow(/must not embed credentials/);

    // 8. Revoking tokenFile blocks subsequent requests fail-closed
    writeFileSync(
      tokenFile,
      `${JSON.stringify({ runId: 'dg-test', revoked: true })}\n`,
      { mode: 0o600 },
    );
    const afterRevoke = await fetch(
      `http://127.0.0.1:${gwPort}/t/${token}/npm/pkg-ok`,
    );
    expect(afterRevoke.status).toBe(403);
    expect(await afterRevoke.text()).toMatch(/revoked/);

    const stats = gw2.getStats();
    expect(stats.acceptedRequests).toBeGreaterThanOrEqual(2);
    expect(stats.rejectedMethod).toBeGreaterThanOrEqual(2);
    expect(stats.rejectedAuth).toBeGreaterThanOrEqual(1);
    expect(stats.rejectedRevoked).toBe(1);
    expect(stats.rejectedRedirect).toBeGreaterThanOrEqual(2);
    expect(stats.rejectedBudget).toBeGreaterThanOrEqual(2);
    expect(dnsCalls).toBeGreaterThanOrEqual(1);

    expect(parseDepGatewayArgs(['--max-requests', '50']).maxRequests).toBe(50);
    expect(() => parseDepGatewayArgs(['--max-requests', '0'])).toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    'wires 4-port microVM round (collector 52 + input 53 + model 54 + dep-gateway 55) end to end through runHardwareRound, guest-runner, guest-workload, and verify-pr-check',
    async () => {
      const root = makeTempDir('vdg-4p-');
      const repoDir = join(root, 'repo');
      const launcherDir = join(root, 'launcher');
      const vaultDir = join(root, 'vault');
      const guestWork = join(root, 'guest-work');
      mkdirSync(join(repoDir, '.qwen', 'skills', 'verify-pr'), {
        recursive: true,
      });
      mkdirSync(launcherDir, { mode: 0o700 });
      mkdirSync(vaultDir, { mode: 0o700 });

      const git = (args) =>
        execFileSync('git', ['-C', repoDir, ...args], {
          encoding: 'utf8',
        }).trim();
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      writeFileSync(join(repoDir, 'index.js'), 'export const x = 1;\n');
      writeFileSync(
        join(repoDir, '.qwen', 'skills', 'verify-pr', 'SKILL.md'),
        '# Skill\nBASE_4PORT\n',
      );
      git(['add', '.']);
      git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'base']);
      const baseRefOid = git(['rev-parse', 'HEAD']);
      writeFileSync(join(repoDir, 'index.js'), 'export const x = 2;\n');
      git(['add', '.']);
      git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'head']);
      const headRefOid = git(['rev-parse', 'HEAD']);
      const reviewText = `${JSON.stringify({ threads: [], changeRequests: [], reviewCount: 0, reviewBodies: [], issueCommentCount: 0, issueComments: [] })}\n`;
      writeFileSync(join(root, 'pr18605-review-threads.json'), reviewText, {
        mode: 0o600,
      });

      const ctxText = `${JSON.stringify({
        repo: 'QwenLM/qwen-code',
        number: 18605,
        reviewSha256: sha256Text(reviewText),
        fidelityTriggerPaths: [],
        title: 'feat: 4-port dep gateway round',
        body: 'tests port 55',
        author: { login: 'external' },
        baseRefOid,
        headRefOid,
        trustClassification: {
          prTrust: 'external',
          executionClass: 'hardware-isolated',
          escalationReasons: ['external-or-fork-pr'],
          headRefOid,
        },
      })}\n`;
      const contextPath = join(root, 'context.json');
      writeFileSync(contextPath, ctxText, { mode: 0o600 });
      const contextSha256 = sha256Text(ctxText);

      // Start fake OpenAI upstream + fake npm mirror upstream
      const modelUpstream = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"ok","choices":[]}');
      });
      const modelPort = await listenServer(modelUpstream);

      const npmMirror = http.createServer((req, res) => {
        if (req.url === '/tiny-pkg') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"name":"tiny-pkg","version":"1.0.0"}');
          return;
        }
        if (req.url === '/com/example/demo/1.0/demo-1.0.pom') {
          res.writeHead(200, { 'content-type': 'application/xml' });
          res.end('<project><artifactId>demo</artifactId></project>');
          return;
        }
        res.writeHead(404);
        res.end('missing');
      });
      const npmPort = await listenServer(npmMirror);

      const kernel = join(root, 'golden-vmlinuz');
      const rootfs = join(root, 'golden-rootfs.ext4');
      writeFileSync(kernel, 'kernel', { mode: 0o444 });
      writeFileSync(rootfs, 'rootfs', { mode: 0o444 });

      const currentUid =
        typeof process.getuid === 'function' && process.getuid() > 0
          ? process.getuid()
          : 65534;
      const currentGid =
        typeof process.getgid === 'function' && process.getgid() > 0
          ? process.getgid()
          : 65534;

      const plan = buildFirecrackerLaunchPlan({
        runId: 'dg-4p-01',
        jailBaseDir: join(root, 'j'),
        firecrackerBin: '/opt/firecracker',
        jailerBin: '/opt/jailer',
        vmmUid: currentUid,
        vmmGid: currentGid,
        vsockPort: 52,
        inputVsockPort: 53,
        modelVsockPort: 54,
        depVsockPort: DEFAULT_DEP_VSOCK_PORT,
      });
      expect(plan.depVsockPort).toBe(55);
      expect(plan.depVsockPath).toMatch(/v\.sock_55$/);

      // Also verify vfkit 4-port plan generation
      const vfPlan = buildVfkitLaunchPlan({
        runId: 'dg-vf-01',
        vfkitBin: '/opt/vfkit',
        seatbeltProfile: join(root, 'vf.sb'),
        pocDir: root,
        socketDir: join(root, 's'),
        kernelPath: kernel,
        initramfsPath: kernel,
        rootfsPath: rootfs,
        guestLogPath: join(root, 'g.log'),
        pidFile: join(root, 'vf.pid'),
        homeDir: root,
        tmpDir: root,
        vsockPort: 52,
        inputVsockPort: 53,
        modelVsockPort: 54,
        depVsockPort: 55,
      });
      expect(vfPlan.depVsockPath).toMatch(/dg\.sock$/);
      expect(vfPlan.argv.join(' ')).toContain('virtio-vsock,port=55');

      const sysNet = join(root, 'sys-net');
      mkdirSync(join(sysNet, 'lo'), { recursive: true });
      const procMounts = join(root, 'proc-mounts');
      writeFileSync(procMounts, 'tmpfs /work tmpfs rw 0 0\n');
      const urandom = join(root, 'urandom');
      writeFileSync(urandom, '');

      const observedPath = join(root, 'guest-dep-observed.json');
      const fakeCli = join(root, 'fake-qwen');
      writeFileSync(
        fakeCli,
        `#!/usr/bin/env python3
import json, os, sys, urllib.error, urllib.request
from pathlib import Path

if sys.argv[1:] == ["--version"]:
    print("0.29.0")
    sys.exit(0)

reg = os.environ["npm_config_registry"]
with urllib.request.urlopen(reg.rstrip("/") + "/tiny-pkg", timeout=10) as resp:
    ok_status = resp.status
    ok_body = resp.read().decode("utf-8")

# Verify guest workload wrote $HOME/.m2/settings.xml pointing at the port-55 maven route
# R2-20: verify direct child ./m:mirrors/m:mirror has BOTH m:url and m:mirrorOf='*' on the same node
m2_settings = Path(os.environ["HOME"]) / ".m2" / "settings.xml"
m2_text = m2_settings.read_text(encoding="utf-8") if m2_settings.is_file() else ""
import xml.etree.ElementTree as ET
maven_url = ""
maven_mirror_of = ""
if m2_text:
    root_xml = ET.fromstring(m2_text)
    ns = {"m": "http://maven.apache.org/SETTINGS/1.0.0"}
    mirror_el = root_xml.find("./m:mirrors/m:mirror", ns)
    if mirror_el is not None:
        url_el = mirror_el.find("m:url", ns)
        mof_el = mirror_el.find("m:mirrorOf", ns)
        if url_el is not None and url_el.text:
            maven_url = url_el.text.strip()
        if mof_el is not None and mof_el.text:
            maven_mirror_of = mof_el.text.strip()
maven_status = None
maven_body = ""
if maven_url:
    with urllib.request.urlopen(maven_url.rstrip("/") + "/com/example/demo/1.0/demo-1.0.pom", timeout=10) as resp:
        maven_status = resp.status
        maven_body = resp.read().decode("utf-8")

# Attempt unapproved mirror route (must be 403)
bad_route_status = None
try:
    urllib.request.urlopen(os.environ["QWEN_VERIFY_DEP_GATEWAY_URL"].rstrip("/") + "/evil/x", timeout=10)
except urllib.error.HTTPError as exc:
    bad_route_status = exc.code

# Attempt POST exfiltration (must be 405)
post_status = None
try:
    req = urllib.request.Request(reg.rstrip("/") + "/tiny-pkg", data=b"secret", method="POST")
    urllib.request.urlopen(req, timeout=10)
except urllib.error.HTTPError as exc:
    post_status = exc.code

Path(${JSON.stringify(observedPath)}).write_text(json.dumps({
    "registry": reg,
    "replaceHost": os.environ.get("npm_config_replace_registry_host"),
    "mavenOpts": os.environ.get("MAVEN_OPTS"),
    "home": os.environ.get("HOME"),
    "mavenUrl": maven_url,
    "mavenMirrorOf": maven_mirror_of,
    "okStatus": ok_status,
    "okBody": ok_body,
    "mavenStatus": maven_status,
    "mavenBody": maven_body,
    "badRouteStatus": bad_route_status,
    "postStatus": post_status,
}))

out = Path(os.environ["QWEN_VERIFY_OUTPUT_DIR"])
(out / "logs").mkdir(parents=True, exist_ok=True)
(out / "evidence").mkdir(parents=True, exist_ok=True)
head = os.environ["QWEN_VERIFY_HEAD_OID"]
dep_url = os.environ["QWEN_VERIFY_DEP_GATEWAY_URL"]
api_tok = os.environ["OPENAI_API_KEY"]
# Simulate npm/CLI leaking both the tokenized dependency URL and model token
# into stderr, stdout, logs, report prose, AND a PNG tEXt/zTXt chunk — every
# collected artifact (including PNG evidence) must scrub them.
import struct, zlib
def _png_chunk(ctype, cdata):
    return struct.pack(">I", len(cdata)) + ctype + cdata + struct.pack(">I", zlib.crc32(ctype + cdata) & 0xFFFFFFFF)
_ihdr = _png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
_idat = _png_chunk(b"IDAT", zlib.compress(b"\\x00\\x00\\x00\\x00"))
_text = _png_chunk(b"tEXt", b"URL\\x00" + dep_url.encode("utf-8") + b" " + api_tok.encode("utf-8"))
_ztxt = _png_chunk(b"zTXt", b"Z\\x00\\x00" + zlib.compress(dep_url.encode("utf-8")))
_iend = _png_chunk(b"IEND", b"")
(out / "evidence" / "01-token-test.png").write_bytes(
    b"\\x89PNG\\r\\n\\x1a\\n" + _ihdr + _text + _ztxt + _idat + _iend + b"TAIL" + api_tok.encode("utf-8")
)
sys.stderr.write(f"npm ERR! request to {reg}/missing failed (url={dep_url}) key={api_tok}\\n")
print(f"stdout trace registry={reg} auth={api_tok}")
(out / "logs" / "npm-debug.log").write_text(f"fetch {reg}/tiny-pkg token={api_tok}\\n")
(out / "verdict.txt").write_text("merge-ready\\n")
(out / "assertions.json").write_text(json.dumps({"pass": 1, "fail": 0, "total": 1, "transform": "none"}) + "\\n")
(out / "report.md").write_text(f"merge-ready · 1 passed · 0 failed · 1 total · {head}\\n\\n## Methodology\\n\\n**Boundary.** Hardware-isolated microVM with host allowlist dep-gateway (debug: {reg}).\\n**Transform.** none.\\n")
(out / "comment.md").write_text(f"merge-ready · 1 passed · 0 failed · 1 total · \`{head}\`\\n\\n## Methodology\\n\\n**Boundary.** Hardware-isolated microVM.\\n**Transform.** none.\\n\\n_— qwen3-coder-plus via Qwen Code /verify-pr (v0.29.0; skill 000000000000)_\\n")
`,
        { mode: 0o755 },
      );
      chmodSync(fakeCli, 0o755);

      let capturedDepToken = null;
      let capturedModelToken = null;
      const res = await runHardwareRound({
        contextPath,
        contextSha256,
        launcherDir,
        vaultDir,
        approvedRoots: [root],
        backendVersion: 'firecracker-test',
        platform: 'linux-arm64',
        sourceKernelPath: kernel,
        sourceRootfsPath: rootfs,
        stageAssets: true,
        applyChown: false,
        plan,
        runChecker: true,
        verifyLivePid: false,
        roundInput: { repoDir, baseRefOid, headRefOid, includePrContext: true },
        modelProxy: {
          baseUrl: `http://127.0.0.1:${modelPort}/v1`,
          apiKey: 'real-model-secret',
          model: 'qwen3-coder-plus',
          maxRequests: 4,
        },
        depGateway: {
          allowInsecureHttp: true,
          unsafeDisableIpGuardForTest: true,
          mirrors: {
            npm: {
              baseUrl: `http://npm.mirror.test:${npmPort}`,
              allowedHosts: ['npm.mirror.test'],
            },
            maven: {
              baseUrl: `http://maven.mirror.test:${npmPort}`,
              allowedHosts: ['maven.mirror.test'],
            },
          },
          resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
        },
        launchBackend: async ({
          collectorSocketPath,
          inputSocketPath,
          proxyInfo,
          depGatewayInfo,
          depSocketPath,
        }) => {
          capturedModelToken = proxyInfo.token;
          capturedDepToken = depGatewayInfo.token;
          const child = spawn(
            'python3',
            [
              GUEST_RUNNER_PY,
              '--vsock-script',
              GUEST_VSOCK_PY,
              '--unix-collector',
              collectorSocketPath,
              '--unix-input',
              inputSocketPath,
              '--unix-model',
              proxyInfo.socketPath,
              '--unix-dep',
              depSocketPath,
              '--work-dir',
              guestWork,
              '--sys-net-dir',
              sysNet,
              '--proc-mounts',
              procMounts,
              '--urandom-path',
              urandom,
              '--workload',
              GUEST_WORKLOAD_PY,
              '--workload-timeout',
              '30',
            ],
            {
              stdio: 'pipe',
              env: {
                ...process.env,
                QWEN_VERIFY_CLI_BIN: fakeCli,
                QWEN_VERIFY_KEEP_ROOT: '1',
              },
            },
          );
          let stderr = '';
          child.stderr.on('data', (d) => {
            stderr += d.toString('utf8');
          });
          await new Promise((resolveExit, rejectExit) => {
            child.once('error', rejectExit);
            child.once('exit', (code) => {
              if (code === 0) resolveExit();
              else rejectExit(new Error(`guest-runner rc=${code}: ${stderr}`));
            });
          });
          return {
            child,
            workerPid: child.pid,
            supervisorPid: child.pid,
            workerExe: 'python3',
            expectedExeTokens: ['python'],
          };
        },
      });

      expect(res.ok, JSON.stringify(res, null, 2)).toBe(true);
      expect(res.checkExitCode).toBe(0);
      expect(res.teardownStatus).toBe('destroyed');
      expect(res.depGatewayStats.acceptedRequests).toBe(2);
      expect(res.depGatewayStats.rejectedHost).toBe(1);
      expect(res.depGatewayStats.rejectedMethod).toBe(1);

      const obs = JSON.parse(readFileSync(observedPath, 'utf8'));
      expect(obs.replaceHost).toBe('always');
      expect(obs.okStatus).toBe(200);
      expect(obs.okBody).toBe('{"name":"tiny-pkg","version":"1.0.0"}');
      expect(obs.mavenMirrorOf).toBe('*');
      expect(obs.mavenOpts).toBe(`-Duser.home=${obs.home}`);
      // R2-21 & F1: pin exact DEFAULT_ALLOWED_MIRRORS.maven upstream + allowlist and composed route suffix
      expect(DEFAULT_ALLOWED_MIRRORS.maven).toEqual({
        baseUrl: 'https://repo1.maven.org/maven2',
        allowedHosts: ['repo1.maven.org'],
      });
      expect(obs.mavenUrl.endsWith('/maven')).toBe(true);
      expect(obs.mavenStatus).toBe(200);
      expect(obs.mavenBody).toContain('<artifactId>demo</artifactId>');
      expect(obs.badRouteStatus).toBe(403);
      expect(obs.postStatus).toBe(405);

      const workloadSummary = JSON.parse(
        readFileSync(join(vaultDir, 'logs', 'workload-summary.json'), 'utf8'),
      );
      expect(workloadSummary.mavenMirrorConfigured).toBe(true);

      const runtimeLog = JSON.parse(
        readFileSync(join(vaultDir, 'logs', 'guest-runtime.json'), 'utf8'),
      );
      expect(runtimeLog.hasDepGateway).toBe(true);
      expect(runtimeLog.depGatewayHealth.ok).toBe(true);

      // Triage Stage 2/3 regression: neither the dependency path token nor the
      // model proxy token may appear anywhere in the collected artifact vault.
      expect(capturedDepToken).toBeTruthy();
      expect(capturedModelToken).toBeTruthy();
      const collectAllFiles = (dir) => {
        const out = [];
        for (const name of readdirSync(dir)) {
          const full = join(dir, name);
          if (statSync(full).isDirectory()) out.push(...collectAllFiles(full));
          else out.push(full);
        }
        return out;
      };
      const vaultFiles = collectAllFiles(vaultDir);
      expect(vaultFiles.length).toBeGreaterThanOrEqual(7);
      expect(existsSync(join(vaultDir, 'evidence', '01-token-test.png'))).toBe(
        true,
      );
      let sawRedactedPlaceholder = false;
      for (const file of vaultFiles) {
        const rawBytes = readFileSync(file);
        expect(
          rawBytes.includes(Buffer.from(capturedDepToken, 'utf8')),
          `dep token leaked into ${file}`,
        ).toBe(false);
        expect(
          rawBytes.includes(Buffer.from(capturedModelToken, 'utf8')),
          `model token leaked into ${file}`,
        ).toBe(false);
        if (rawBytes.includes(Buffer.from('<redacted-round-token>', 'utf8'))) {
          sawRedactedPlaceholder = true;
        }
      }
      expect(sawRedactedPlaceholder).toBe(true);
      expect(
        readFileSync(join(vaultDir, 'logs', 'agent-stderr.log'), 'utf8'),
      ).toContain('<redacted-round-token>');
      expect(
        readFileSync(join(vaultDir, 'logs', 'npm-debug.log'), 'utf8'),
      ).toContain('<redacted-round-token>');

      // 32-bit AF_VSOCK port alignment (1..0xFFFFFFFE): 70000 accepted, 0xFFFFFFFF rejected
      const highPortManifest = buildInputManifest({
        runId: 'dg-hiport',
        baseRefOid,
        headRefOid,
        bundleSha256: 'a'.repeat(64),
        bundleBytes: 64,
        depGateway: {
          port: 70000,
          token: 'tok',
          nonce: 'non',
          routes: ['npm'],
        },
      });
      expect(highPortManifest.manifest.depGateway.port).toBe(70000);
      expect(() =>
        buildInputManifest({
          runId: 'dg-badport',
          baseRefOid,
          headRefOid,
          bundleSha256: 'a'.repeat(64),
          bundleBytes: 64,
          depGateway: {
            port: 0xffffffff,
            token: 'tok',
            nonce: 'non',
            routes: ['npm'],
          },
        }),
      ).toThrow(/depGateway\.port/);

      // guest-runner CLI validates --dep-port against 1..MAX_VSOCK_PORT
      const badDepCli = spawnSync(
        'python3',
        [GUEST_RUNNER_PY, '--dep-port', '0'],
        { encoding: 'utf8' },
      );
      expect(badDepCli.status).toBe(1);
      expect(badDepCli.stderr).toMatch(/invalid --dep-port/);

      const maxDepCli = spawnSync(
        'python3',
        [GUEST_RUNNER_PY, '--dep-port', '4294967295'],
        { encoding: 'utf8' },
      );
      expect(maxDepCli.status).toBe(1);
      expect(maxDepCli.stderr).toMatch(/invalid --dep-port/);

      // runHardwareRound validates depGateway.vmmUid / socketPath fail-closed
      const badUidRes = await runHardwareRound({
        contextPath,
        contextSha256,
        launcherDir,
        vaultDir,
        approvedRoots: [root],
        backendVersion: 'firecracker-test',
        platform: 'linux-arm64',
        trustedInputDigest: 'a'.repeat(64),
        plan,
        depGateway: { vmmUid: 0, vmmGid: 1000 },
      });
      expect(badUidRes.ok).toBe(false);
      expect(badUidRes.errors.join(' ')).toMatch(
        /depGateway\.vmmUid must be a positive integer/,
      );

      // M12: XML escaping in write_maven_settings round-trips &, <, and quotes cleanly
      const xmlTestHome = join(root, 'xml-escape-home');
      mkdirSync(xmlTestHome, { mode: 0o700 });
      const xmlProbe = spawnSync(
        'python3',
        [
          '-c',
          [
            'import importlib.util, sys, xml.etree.ElementTree as ET',
            'spec = importlib.util.spec_from_file_location("gw", sys.argv[1])',
            'mod = importlib.util.module_from_spec(spec)',
            'spec.loader.exec_module(mod)',
            'url = "http://127.0.0.1:18080/t/abc&def<ghi>\\"jkl/maven"',
            'p = mod.write_maven_settings(sys.argv[2], maven_mirror_url=url)',
            'root = ET.parse(p).getroot()',
            'got = root.find(".//{http://maven.apache.org/SETTINGS/1.0.0}mirror/{http://maven.apache.org/SETTINGS/1.0.0}url").text',
            'assert got == url, f"mismatch: {got!r} != {url!r}"',
          ].join('\n'),
          GUEST_WORKLOAD_PY,
          xmlTestHome,
        ],
        { encoding: 'utf8' },
      );
      expect(xmlProbe.status, xmlProbe.stderr).toBe(0);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'allows Playwright CDN redirect to playwright.download.prss.microsoft.com (R2-11) and enforces per-response cap for 196 MiB browser artifact (R2-5)',
    async () => {
      // R2-11: validateTargetUrl accepts the official Playwright 1.61.1 redirect host
      expect(DEFAULT_ALLOWED_MIRRORS.browser.allowedHosts).toContain(
        'playwright.download.prss.microsoft.com',
      );
      const browserAllowed = new Set(
        DEFAULT_ALLOWED_MIRRORS.browser.allowedHosts,
      );
      const prssCheck = validateTargetUrl(
        'https://playwright.download.prss.microsoft.com/builds/chromium/1228/chromium-linux-arm64.zip',
        { allowedHosts: browserAllowed },
      );
      expect(prssCheck.ok).toBe(true);
      const evilRedirectCheck = validateTargetUrl(
        'https://evil.playwright.example/builds/chromium/1228/chromium-linux-arm64.zip',
        { allowedHosts: browserAllowed },
      );
      expect(evilRedirectCheck.ok).toBe(false);
      expect(evilRedirectCheck.reason).toMatch(/^host-not-allowlisted/);

      // Live redirect + HEAD Content-Length: 196280473 probe (standard 128 MiB -> 413; browser/full 256 MiB -> 200)
      const cdnTarget = http.createServer((req, res) => {
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': '196280473',
        });
        res.end();
      });
      const cdnTargetPort = await listenServer(cdnTarget);
      const cdnStart = http.createServer((req, res) => {
        res.writeHead(307, {
          location: `http://playwright.download.prss.microsoft.com:${cdnTargetPort}/builds/chromium/1228/chromium-linux-arm64.zip`,
        });
        res.end();
      });
      const cdnStartPort = await listenServer(cdnStart);

      const mirrors = {
        browser: {
          baseUrl: `http://cdn.playwright.dev:${cdnStartPort}`,
          allowedHosts: [...DEFAULT_ALLOWED_MIRRORS.browser.allowedHosts],
        },
      };
      const resolveHost = async () => [{ address: '127.0.0.1', family: 4 }];
      const allowedPorts = new Set([cdnStartPort, cdnTargetPort]);
      const tok = 'tok-r2-playwright-1234567890abcdef';
      const nonce = 'nonce-r2-pw';
      const stdGw = createDependencyGateway({
        token: tok,
        nonce,
        allowInsecureHttp: true,
        unsafeDisableIpGuardForTest: true,
        allowedPorts,
        mirrors,
        resolveHost,
      });
      const browserGw = createDependencyGateway({
        token: tok,
        nonce,
        allowInsecureHttp: true,
        unsafeDisableIpGuardForTest: true,
        allowedPorts,
        maxResponseBytes: 256 * 1024 * 1024,
        mirrors,
        resolveHost,
      });

      try {
        const stdPort = await listenServer(stdGw);
        const brPort = await listenServer(browserGw);

        const stdRes = await fetch(
          `http://127.0.0.1:${stdPort}/t/${tok}/browser/builds/chromium/1228/chromium-linux-arm64.zip`,
          { method: 'HEAD' },
        );
        expect(stdRes.status).toBe(413);
        expect(stdGw.getStats().rejectedBudget).toBe(1);

        const brRes = await fetch(
          `http://127.0.0.1:${brPort}/t/${tok}/browser/builds/chromium/1228/chromium-linux-arm64.zip`,
          { method: 'HEAD' },
        );
        expect(brRes.status).toBe(200);
        expect(browserGw.getStats().acceptedRequests).toBe(1);
      } finally {
        stdGw.close();
        browserGw.close();
        cdnStart.close();
        cdnTarget.close();
      }
    },
    20_000,
  );

  const nodePasswdUid = (() => {
    if (
      process.platform === 'win32' ||
      typeof process.getuid !== 'function' ||
      process.getuid() !== 0
    ) {
      return null;
    }
    const probe = spawnSync('id', ['-u', 'node'], { encoding: 'utf8' });
    if (probe.status !== 0) return null;
    const parsed = Number(probe.stdout.trim());
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  })();

  it.skipIf(nodePasswdUid === null)(
    'drops to non-root node (UID 1000) with readable .m2/settings.xml, writable .m2/repository, and effective MAVEN_OPTS (R2-22)',
    () => {
      const root = makeTempDir('dg-nonroot-mvn-');
      chmodSync(root, 0o755);
      const repoDir = join(root, 'repo');
      const inputsDir = join(root, 'inputs');
      const artifactsDir = join(root, 'artifacts');
      const workRoot = join(root, 'work');
      mkdirSync(repoDir, { mode: 0o755 });
      mkdirSync(inputsDir, { mode: 0o700 });
      mkdirSync(artifactsDir, { mode: 0o700 });
      mkdirSync(workRoot, { mode: 0o700 });

      const git = (args) =>
        execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      mkdirSync(join(repoDir, '.qwen', 'skills', 'verify-pr'), {
        recursive: true,
      });
      writeFileSync(
        join(repoDir, '.qwen', 'skills', 'verify-pr', 'SKILL.md'),
        '# Skill\n',
      );
      git(['add', '.']);
      git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'base']);
      const oid = git(['rev-parse', 'HEAD']);

      writeFileSync(
        join(inputsDir, 'manifest.json'),
        `${JSON.stringify({
          schemaVersion: 'verify-pr-input-v1',
          runId: 'nr-mvn-1',
          repo: 'QwenLM/qwen-code',
          prNumber: 18685,
          baseRefOid: oid,
          headRefOid: oid,
          modelProxy: { model: 'qwen3-coder-plus' },
        })}\n`,
      );

      const obsPath = join(root, 'nonroot-obs.json');
      writeFileSync(obsPath, '', { mode: 0o666 });
      chmodSync(obsPath, 0o666);
      const fakeCli = join(root, 'fake-qwen');
      writeFileSync(
        fakeCli,
        `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
if sys.argv[1:] == ["--version"]:
    print("0.29.0")
    sys.exit(0)
home = Path(os.environ["HOME"])
settings = home / ".m2" / "settings.xml"
repo = home / ".m2" / "repository"
repo.mkdir(parents=True, exist_ok=True)
probe_file = repo / "probe.pom"
probe_file.write_text("<project/>", encoding="utf-8")
Path(${JSON.stringify(obsPath)}).write_text(json.dumps({
    "uid": os.getuid(),
    "home": str(home),
    "settingsReadable": settings.is_file() and "qwen-dep-gateway" in settings.read_text(encoding="utf-8"),
    "repoWritable": probe_file.is_file(),
    "mavenOpts": os.environ.get("MAVEN_OPTS"),
}))
out = Path(os.environ["QWEN_VERIFY_OUTPUT_DIR"])
out.mkdir(parents=True, exist_ok=True)
head = os.environ["QWEN_VERIFY_HEAD_OID"]
(out / "verdict.txt").write_text("merge-ready\\n")
(out / "assertions.json").write_text('{"pass":1,"fail":0,"total":1}\\n')
(out / "report.md").write_text(f"merge-ready · 1 passed · 0 failed · 1 total · {head}\\n\\n## Methodology\\n\\n**Boundary.** test.\\n")
`,
        { mode: 0o755 },
      );

      const env = { ...process.env };
      delete env.QWEN_VERIFY_KEEP_ROOT;
      const runRes = spawnSync('python3', [GUEST_WORKLOAD_PY], {
        encoding: 'utf8',
        env: {
          ...env,
          HOME: workRoot,
          TMPDIR: workRoot,
          QWEN_VERIFY_INPUTS_DIR: inputsDir,
          QWEN_VERIFY_ARTIFACTS_DIR: artifactsDir,
          QWEN_VERIFY_WORKSPACE: repoDir,
          QWEN_VERIFY_CLI_BIN: fakeCli,
          OPENAI_BASE_URL: 'http://127.0.0.1:19999/v1',
          OPENAI_API_KEY: 'tok-model-1234567890abcdef',
          OPENAI_MODEL: 'qwen3-coder-plus',
          QWEN_VERIFY_DEP_GATEWAY_URL:
            'http://127.0.0.1:19998/t/0123456789abcdef0123456789abcdef',
          QWEN_VERIFY_DEP_GATEWAY_ROUTES: 'maven',
        },
      });
      expect(runRes.status, runRes.stderr).toBe(0);
      const obs = JSON.parse(readFileSync(obsPath, 'utf8'));
      expect(obs.uid).toBe(nodePasswdUid);
      expect(obs.home).toBe(join(workRoot, 'agent-home'));
      expect(obs.settingsReadable).toBe(true);
      expect(obs.repoWritable).toBe(true);
      expect(obs.mavenOpts).toBe(`-Duser.home=${obs.home}`);
      const summary = JSON.parse(
        readFileSync(
          join(artifactsDir, 'logs', 'workload-summary.json'),
          'utf8',
        ),
      );
      expect(summary.droppedRootToUser).toBe('node');
      expect(summary.mavenMirrorConfigured).toBe(true);
    },
    20_000,
  );

  it.skipIf(process.platform === 'win32')(
    'falls back across all verified DNS addresses via Happy Eyeballs when the first address family is unreachable',
    async () => {
      // Bind IPv4-only upstream listener so IPv6 ::1 refuses while 127.0.0.1 succeeds
      const ipv4Only = http.createServer((req, res) => {
        if (req.url === '/yaml') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"name":"yaml","ok":true}');
          return;
        }
        res.writeHead(404);
        res.end('missing');
      });
      const port = await listenServer(ipv4Only);
      const tok = 'tok-dualstack-1234567890abcdef';
      let lookupCalls = 0;
      const gw = createDependencyGateway({
        token: tok,
        nonce: 'nonce-dualstack',
        allowInsecureHttp: true,
        unsafeDisableIpGuardForTest: true,
        allowedPorts: new Set([port]),
        mirrors: {
          npm: {
            baseUrl: `http://dualstack.mirror.test:${port}`,
            allowedHosts: ['dualstack.mirror.test'],
          },
        },
        resolveHost: async () => {
          lookupCalls += 1;
          return [
            { address: '::1', family: 6 },
            { address: '127.0.0.1', family: 4 },
          ];
        },
      });
      try {
        const gwPort = await listenServer(gw);
        const res = await fetch(`http://127.0.0.1:${gwPort}/t/${tok}/npm/yaml`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ name: 'yaml', ok: true });
        expect(lookupCalls).toBe(1);
        expect(gw.getStats().acceptedRequests).toBe(1);
        expect(gw.getStats().upstreamErrors).toBe(0);
      } finally {
        gw.close();
        ipv4Only.close();
      }

      // R1-2: npm-only mirror map pointing at registry.npmmirror.com (WITHOUT npmmirror route)
      // automatically allows 302 redirect to companion cdn.npmmirror.com, while unknown origins do not
      const cdnServer = http.createServer((req, res) => {
        if (req.url === '/yaml-1.0.0.tgz') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end('tarball-bytes');
          return;
        }
        res.writeHead(404);
        res.end('missing');
      });
      const cdnPort = await listenServer(cdnServer);
      const redirServer = http.createServer((req, res) => {
        res.writeHead(302, {
          location: `http://cdn.npmmirror.com:${cdnPort}/yaml-1.0.0.tgz`,
        });
        res.end();
      });
      const redirPort = await listenServer(redirServer);
      const allowedPorts = new Set([redirPort, cdnPort]);
      const resolveLocal = async () => [{ address: '127.0.0.1', family: 4 }];
      const tokBuiltin = 'tok-builtin-cdn-1234567890abcdef';
      const gwBuiltin = createDependencyGateway({
        token: tokBuiltin,
        nonce: 'nonce-builtin-cdn',
        allowInsecureHttp: true,
        unsafeDisableIpGuardForTest: true,
        allowedPorts,
        mirrors: {
          npm: {
            baseUrl: `http://registry.npmmirror.com:${redirPort}`,
            allowedHosts: ['registry.npmmirror.com'],
          },
        },
        resolveHost: resolveLocal,
      });
      const gwCustom = createDependencyGateway({
        token: tokBuiltin,
        nonce: 'nonce-custom-cdn',
        allowInsecureHttp: true,
        unsafeDisableIpGuardForTest: true,
        allowedPorts,
        mirrors: {
          npm: {
            baseUrl: `http://private.corp.example:${redirPort}`,
            allowedHosts: ['private.corp.example'],
          },
        },
        resolveHost: resolveLocal,
      });
      try {
        const pBuiltin = await listenServer(gwBuiltin);
        const pCustom = await listenServer(gwCustom);
        const okRes = await fetch(
          `http://127.0.0.1:${pBuiltin}/t/${tokBuiltin}/npm/yaml-1.0.0.tgz`,
        );
        expect(okRes.status).toBe(200);
        expect(await okRes.text()).toBe('tarball-bytes');
        expect(gwBuiltin.getStats().rejectedHost).toBe(0);

        const blockedRes = await fetch(
          `http://127.0.0.1:${pCustom}/t/${tokBuiltin}/npm/yaml-1.0.0.tgz`,
        );
        expect(blockedRes.status).toBe(403);
        expect(gwCustom.getStats().rejectedHost).toBe(1);
      } finally {
        gwBuiltin.close();
        gwCustom.close();
        redirServer.close();
        cdnServer.close();
      }
    },
    15_000,
  );
});
