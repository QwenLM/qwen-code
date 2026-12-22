/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { rootCertificates } from 'node:tls';
import {
  resolveCertificateTrust,
  selectSystemRoots,
} from './certificate-store.js';

const systemRoot = rootCertificates[0]!;
const secondRoot = rootCertificates[1]!;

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
