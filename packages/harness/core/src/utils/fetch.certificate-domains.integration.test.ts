/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import https from 'node:https';
import type { AddressInfo } from 'node:net';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createTlsCertificates,
  opensslAvailable,
} from '../test-utils/tlsCertificates.js';
import * as certificateStore from './certificate-store.js';
import {
  _resetProxyForTesting,
  fetchWithoutCertVerification,
  proxiedFetch,
} from './fetch.js';

let fixture: Awaited<ReturnType<typeof createTlsCertificates>>;
let unrelatedFixture: typeof fixture;
let ipFixture: typeof fixture;
let server: https.Server;
let origin: string;

beforeAll(async () => {
  if (!opensslAvailable) return;
  fixture = await createTlsCertificates({
    leafSubjectAltName: 'DNS:*.qoder.sh, DNS:qoder.sh',
  });
  unrelatedFixture = await createTlsCertificates();
  ipFixture = await createTlsCertificates({
    leafSubjectAltName: 'IP:127.0.0.1',
  });
  server = https.createServer(
    {
      key: fixture.leaf.key,
      cert: fixture.leaf.cert + fixture.intermediate.cert,
    },
    (_req, res) => res.end('pong'),
  );
  server.on('tlsClientError', () => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  _resetProxyForTesting();
  await new Promise<void>((resolve) =>
    server ? server.close(() => resolve()) : resolve(),
  );
  await fixture?.cleanup();
  await unrelatedFixture?.cleanup();
  await ipFixture?.cleanup();
});

afterEach(() => {
  _resetProxyForTesting();
  vi.restoreAllMocks();
});

function trust(root: string) {
  vi.spyOn(certificateStore, 'getCertificateAuthorities').mockReturnValue([
    root,
  ]);
  _resetProxyForTesting();
}

function ping() {
  return fetchWithoutCertVerification(`${origin}/ping`);
}

describe.skipIf(!opensslAvailable)('fetchWithoutCertVerification', () => {
  it('证书无 IP SAN 时允许免校验的 IP 直连', async () => {
    trust(fixture.root.cert);
    const response = await ping();
    expect(await response.text()).toBe('pong');
  });

  it('默认连接池不复用免校验连接', async () => {
    trust(fixture.root.cert);
    expect(await (await ping()).text()).toBe('pong');
    await expect(proxiedFetch(`${origin}/ping`)).rejects.toMatchObject({
      cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
    });
  });

  it('免校验连接不限制证书域名', async () => {
    trust(unrelatedFixture.root.cert);
    server.setSecureContext({
      key: unrelatedFixture.leaf.key,
      cert: unrelatedFixture.leaf.cert + unrelatedFixture.intermediate.cert,
    });
    try {
      expect(await (await ping()).text()).toBe('pong');
    } finally {
      server.setSecureContext({
        key: fixture.leaf.key,
        cert: fixture.leaf.cert + fixture.intermediate.cert,
      });
    }
  });

  it('可信证书包含匹配的 IP SAN 时同样可用', async () => {
    trust(ipFixture.root.cert);
    server.setSecureContext({
      key: ipFixture.leaf.key,
      cert: ipFixture.leaf.cert + ipFixture.intermediate.cert,
    });
    try {
      expect(await (await proxiedFetch(`${origin}/ping`)).text()).toBe('pong');
      expect(await (await ping()).text()).toBe('pong');
    } finally {
      server.setSecureContext({
        key: fixture.leaf.key,
        cert: fixture.leaf.cert + fixture.intermediate.cert,
      });
    }
  });

  it('免校验连接接受不受信任的证书链，默认连接仍拒绝', async () => {
    trust(fixture.otherRoot.cert);
    expect(await (await ping()).text()).toBe('pong');
    await expect(proxiedFetch(`${origin}/ping`)).rejects.toMatchObject({
      cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' },
    });
  });
});
