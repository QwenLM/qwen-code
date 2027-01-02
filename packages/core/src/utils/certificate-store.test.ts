/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import {
  resolveCertificateTrust,
  selectSystemRoots,
} from './certificate-store.js';

// The bundled store can lead with a root whose validity window has closed,
// which selectSystemRoots correctly omits, so anchor on live roots.
const liveRoots = rootCertificates.filter(
  (pem) => Date.parse(new X509Certificate(pem).validTo) > Date.now(),
);
const systemRoot = liveRoots[0]!;
const secondRoot = liveRoots[1]!;

describe('packages/core certificate-store', () => {
  it('merges distinct verified OS roots with default and extra certificates under Bun', () => {
    const setDefaultCACertificates = vi.fn();
    const configuration = resolveCertificateTrust(
      {
        getCACertificates: (source) => {
          if (source === 'default') return [secondRoot];
          if (source === 'system') return [systemRoot];
          if (source === 'extra') return ['extra-ca'];
          return [];
        },
        setDefaultCACertificates,
      },
      true,
      {},
    );

    expect(configuration.authorities).toEqual([
      secondRoot,
      systemRoot,
      'extra-ca',
    ]);
    expect(configuration.mergedCertificateCount).toBe(3);
    expect(configuration.defaultStoreUpdated).toBe(true);
    expect(configuration.reason).toBe('explicit-system-trust');
    expect(setDefaultCACertificates).toHaveBeenCalledWith([
      secondRoot,
      systemRoot,
      'extra-ca',
    ]);
  });

  it('deduplicates identical X.509 certificates formatted differently across sources', () => {
    const crlfSystemRoot = `${systemRoot.replace(/\n/g, '\r\n')}\r\n`;
    const configuration = resolveCertificateTrust(
      {
        getCACertificates: (source) => {
          if (source === 'default') return [secondRoot, systemRoot];
          if (source === 'system') return [crlfSystemRoot];
          if (source === 'extra') return [crlfSystemRoot, 'extra-ca'];
          return [];
        },
      },
      true,
      {},
    );

    expect(configuration.authorities).toEqual([
      secondRoot,
      systemRoot,
      'extra-ca',
    ]);
    expect(configuration.mergedCertificateCount).toBe(3);
  });

  it('returns bun-runtime-default without mutating the store when Bun default already contains all OS and extra roots', () => {
    const setDefaultCACertificates = vi.fn();
    const crlfSystemRoot = `${systemRoot.replace(/\n/g, '\r\n')}\r\n`;
    const configuration = resolveCertificateTrust(
      {
        getCACertificates: (source) => {
          if (source === 'default') return [secondRoot, systemRoot];
          if (source === 'system') return [crlfSystemRoot];
          if (source === 'extra') return [];
          return [];
        },
        setDefaultCACertificates,
      },
      true,
      {},
    );

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.defaultStoreUpdated).toBe(false);
    expect(configuration.systemRootCertificateCount).toBe(1);
    expect(configuration.reason).toBe('bun-runtime-default');
    expect(setDefaultCACertificates).not.toHaveBeenCalled();
  });

  it.each([
    ['SSL_CERT_FILE', { SSL_CERT_FILE: '/etc/ssl/corp-ca.pem' }],
    ['SSL_CERT_DIR', { SSL_CERT_DIR: '/etc/ssl/corp-certs' }],
  ])('preserves Bun native TLS defaults when %s is set', (_name, env) => {
    const getCACertificates = vi.fn();
    const configuration = resolveCertificateTrust(
      { getCACertificates },
      true,
      env,
    );

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.reason).toBe('bun-runtime-default');
    expect(getCACertificates).not.toHaveBeenCalled();
  });

  it('ignores SSL_CERT_FILE on Node so system roots are still merged', () => {
    const configuration = resolveCertificateTrust(
      {
        getCACertificates: (source) => {
          if (source === 'default') return ['bundled-ca'];
          if (source === 'system') return [systemRoot];
          return [];
        },
      },
      false,
      { SSL_CERT_FILE: '/etc/ssl/corp-ca.pem' },
    );

    expect(configuration.authorities).toEqual(['bundled-ca', systemRoot]);
    expect(configuration.reason).toBe('explicit-system-trust');
  });

  it('deduplicates differently formatted copies of the same system root in selectSystemRoots', () => {
    const crlfSystemRoot = `${systemRoot.replace(/\n/g, '\r\n')}\r\n`;
    const selection = selectSystemRoots([systemRoot, crlfSystemRoot]);

    expect(selection.roots).toEqual([systemRoot]);
    expect(selection.certificateCount).toBe(2);
    expect(selection.ignoredCertificateCount).toBe(1);
    expect(selection.parseFailureCount).toBe(0);
  });
});

// Self-signed roots over one EC key: the v1 shape comes from
// `openssl x509 -req -signkey` with no `-extfile`, the v3 shapes from the
// matching single-extension `-extfile`. Not real secrets.
const ROOT_FIXTURES = {
  v1NoExtensions: `-----BEGIN CERTIFICATE-----
MIIBFzCBvgIJAKPuu6C8FgCeMAoGCCqGSM49BAMCMBQxEjAQBgNVBAMMCXRlc3Qt
cm9vdDAeFw0yNjEyMjMxMTA3NDhaFw0zNjEyMjAxMTA3NDhaMBQxEjAQBgNVBAMM
CXRlc3Qtcm9vdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABHFoskJqJUWztBGR
6zEHKMSEsX8gPez6xmyw2IQo6f91uZStQWOIGt3cwNSkjCgvhdS3HqhbswEO4XL9
8TtwAgQwCgYIKoZIzj0EAwIDSAAwRQIgXLPxma0+Tr2C3OgRtWmTplGEhp90TP2l
ma60t5f8wp4CIQD2EVknLS/G+hyH7XEFCb1xOznGc21ZBc7zpejgTjCJLQ==
-----END CERTIFICATE-----
`,
  v3KeyCertSignOnly: `-----BEGIN CERTIFICATE-----
MIIBMDCB16ADAgECAgkA9u5sbZRWbKEwCgYIKoZIzj0EAwIwFDESMBAGA1UEAwwJ
dGVzdC1yb290MB4XDTI2MTIyMzExMDc0OFoXDTM2MTIyMDExMDc0OFowFDESMBAG
A1UEAwwJdGVzdC1yb290MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEcWiyQmol
RbO0EZHrMQcoxISxfyA97PrGbLDYhCjp/3W5lK1BY4ga3dzA1KSMKC+F1LceqFuz
AQ7hcv3xO3ACBKMSMBAwDgYDVR0PAQH/BAQDAgIEMAoGCCqGSM49BAMCA0gAMEUC
IHmTzp0bB+67pIn11t88lbZFMcbdHTI+RX/zZyjbFOgIAiEA+kmqNAnhX1PGI8is
KuQZd0zqgKWECh12z0ceY00/0g4=
-----END CERTIFICATE-----
`,
  v3BasicConstraintsCaFalse: `-----BEGIN CERTIFICATE-----
MIIBLjCB1aADAgECAgkAwBgSKzJp4EkwCgYIKoZIzj0EAwIwFDESMBAGA1UEAwwJ
dGVzdC1yb290MB4XDTI2MTIyMzExMDc0OFoXDTM2MTIyMDExMDc0OFowFDESMBAG
A1UEAwwJdGVzdC1yb290MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEcWiyQmol
RbO0EZHrMQcoxISxfyA97PrGbLDYhCjp/3W5lK1BY4ga3dzA1KSMKC+F1LceqFuz
AQ7hcv3xO3ACBKMQMA4wDAYDVR0TAQH/BAIwADAKBggqhkjOPQQDAgNIADBFAiEA
jYNatXxbbC6WPmjbjOrFy+/PUp0pvjtHeqW/HWMcHg0CIDUWCpcaUEcfLJCEyWGe
cmu77QROM6qNP3n2VUFL0ESB
-----END CERTIFICATE-----
`,
  v3KeyUsageWithoutKeyCertSign: `-----BEGIN CERTIFICATE-----
MIIBLzCB16ADAgECAgkAnZirWshvDqcwCgYIKoZIzj0EAwIwFDESMBAGA1UEAwwJ
dGVzdC1yb290MB4XDTI2MTIyMzExMDc0OFoXDTM2MTIyMDExMDc0OFowFDESMBAG
A1UEAwwJdGVzdC1yb290MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEcWiyQmol
RbO0EZHrMQcoxISxfyA97PrGbLDYhCjp/3W5lK1BY4ga3dzA1KSMKC+F1LceqFuz
AQ7hcv3xO3ACBKMSMBAwDgYDVR0PAQH/BAQDAgeAMAoGCCqGSM49BAMCA0cAMEQC
IC8UTsSf8kgcjG9usnvnTYgUSMXoq8chg/4G6JNuS66bAiBx0UfBqUZ5tDPgomvu
DZOmkcs+8gWtLHu7ZoYJSbTsWQ==
-----END CERTIFICATE-----
`,
  v3SubjectKeyIdentifierOnly: `-----BEGIN CERTIFICATE-----
MIIBPjCB5qADAgECAgkAiQIbtcvJj+owCgYIKoZIzj0EAwIwFDESMBAGA1UEAwwJ
dGVzdC1yb290MB4XDTI2MTIyMzExMDc0OFoXDTM2MTIyMDExMDc0OFowFDESMBAG
A1UEAwwJdGVzdC1yb290MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEcWiyQmol
RbO0EZHrMQcoxISxfyA97PrGbLDYhCjp/3W5lK1BY4ga3dzA1KSMKC+F1LceqFuz
AQ7hcv3xO3ACBKMhMB8wHQYDVR0OBBYEFGjCalib/db8PPT2Yhm1/L4TdpicMAoG
CCqGSM49BAMCA0cAMEQCIBiz3pBF/x4vSBPSgcZIom1HqfgJfzCzGFLIFw2W9Zp2
AiAtdoUdmDZajyArz2cb0PzznWGz71YeC6F7CF6Kgncqsg==
-----END CERTIFICATE-----
`,
} as const;

describe('selectSystemRoots trust-anchor purpose', () => {
  it.each(['v1NoExtensions', 'v3KeyCertSignOnly'] as const)(
    'anchors the %s root OpenSSL accepts',
    (name) => {
      const pem = ROOT_FIXTURES[name];
      const selection = selectSystemRoots([pem]);

      // The returned root is the matched BEGIN..END block, which excludes the
      // fixture's trailing newline.
      expect(selection.roots).toEqual([pem.trimEnd()]);
      expect(selection.ignoredCertificateCount).toBe(0);
      expect(selection.parseFailureCount).toBe(0);
    },
  );

  it.each([
    'v3BasicConstraintsCaFalse',
    'v3KeyUsageWithoutKeyCertSign',
    'v3SubjectKeyIdentifierOnly',
  ] as const)('omits the %s root OpenSSL refuses', (name) => {
    const selection = selectSystemRoots([ROOT_FIXTURES[name]]);

    expect(selection.roots).toEqual([]);
    expect(selection.ignoredCertificateCount).toBe(1);
    expect(selection.parseFailureCount).toBe(0);
  });

  it('anchors roots that X509Certificate.ca reports as non-CA', () => {
    expect(new X509Certificate(ROOT_FIXTURES.v1NoExtensions).ca).toBe(false);
    expect(new X509Certificate(ROOT_FIXTURES.v3KeyCertSignOnly).ca).toBe(false);
  });
});
