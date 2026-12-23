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
const systemRoot = liveRoots[0];
const secondRoot = liveRoots[1];

describe('resolveCertificateTrust', () => {
  it('merges a verified system root with default and extra certificates', () => {
    const setDefaultCACertificates = vi.fn();

    const configuration = resolveCertificateTrust({
      getCACertificates: (source) => {
        if (source === 'default') return ['bundled-ca', systemRoot];
        if (source === 'system') return [systemRoot];
        if (source === 'extra') return ['extra-ca'];
        return [];
      },
      setDefaultCACertificates,
    });

    expect(configuration).toEqual({
      authorities: ['bundled-ca', systemRoot, 'extra-ca'],
      defaultCertificateCount: 2,
      systemCertificateCount: 1,
      systemRootCertificateCount: 1,
      systemIgnoredCertificateCount: 0,
      systemCertificateParseFailureCount: 0,
      extraCertificateCount: 1,
      mergedCertificateCount: 3,
      defaultStoreUpdated: true,
      reason: 'explicit-system-trust',
    });
    expect(setDefaultCACertificates).toHaveBeenCalledWith([
      'bundled-ca',
      systemRoot,
      'extra-ca',
    ]);
  });

  it('returns connector authorities when the default store is immutable', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) => {
        if (source === 'default') return ['bundled-ca'];
        if (source === 'system') return [systemRoot];
        return [];
      },
    });

    expect(configuration.authorities).toEqual(['bundled-ca', systemRoot]);
    expect(configuration.defaultStoreUpdated).toBe(false);
    expect(configuration.reason).toBe('explicit-system-trust');
  });

  it('keeps connector authorities when the runtime rejects default mutation', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) =>
        source === 'system' ? [systemRoot] : ['bundled-ca'],
      setDefaultCACertificates: () => {
        throw new Error('immutable');
      },
    });

    expect(configuration.authorities).toEqual(['bundled-ca', systemRoot]);
    expect(configuration.defaultStoreUpdated).toBe(false);
  });

  it('uses runtime defaults when the system store has no verified roots', () => {
    const setDefaultCACertificates = vi.fn();
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) => {
        if (source === 'default') return ['bundled-ca'];
        if (source === 'system') return ['not-a-certificate'];
        return [];
      },
      setDefaultCACertificates,
    });

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.systemRootCertificateCount).toBe(0);
    expect(configuration.systemCertificateParseFailureCount).toBe(1);
    expect(configuration.reason).toBe('system-store-no-trusted-roots');
    expect(setDefaultCACertificates).not.toHaveBeenCalled();
  });

  it('counts duplicate system roots as ignored candidates', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) =>
        source === 'system' ? [systemRoot, systemRoot] : [],
    });

    expect(configuration.authorities).toEqual([systemRoot]);
    expect(configuration.systemCertificateCount).toBe(2);
    expect(configuration.systemRootCertificateCount).toBe(1);
    expect(configuration.systemIgnoredCertificateCount).toBe(1);
    expect(configuration.systemCertificateParseFailureCount).toBe(0);
  });

  it('uses runtime defaults when the system store is empty', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) =>
        source === 'default' ? ['bundled-ca'] : [],
      setDefaultCACertificates: vi.fn(),
    });

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.reason).toBe('system-store-empty');
  });

  it('uses runtime defaults when certificate APIs are unavailable', () => {
    const configuration = resolveCertificateTrust({});

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.reason).toBe('certificate-api-unavailable');
  });

  it('uses runtime defaults when reading the certificate store fails', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: () => {
        throw new Error('unavailable');
      },
    });

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.reason).toBe('certificate-store-read-failed');
  });

  it('merges verified system roots with default and extra certificates under Bun', () => {
    const setDefaultCACertificates = vi.fn();
    const configuration = resolveCertificateTrust(
      {
        getCACertificates: (source) => {
          if (source === 'default') return ['bundled-ca'];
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
      'bundled-ca',
      systemRoot,
      'extra-ca',
    ]);
    expect(configuration.defaultStoreUpdated).toBe(true);
    expect(configuration.reason).toBe('explicit-system-trust');
    expect(setDefaultCACertificates).toHaveBeenCalledWith([
      'bundled-ca',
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

  it('skips explicit override on Bun when default already includes all OS and extra roots', () => {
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
  ])(
    'preserves Bun runtime TLS defaults when %s is set',
    (_name, env) => {
      const getCACertificates = vi.fn();
      const configuration = resolveCertificateTrust(
        { getCACertificates },
        true,
        env,
      );

      expect(configuration.authorities).toBeUndefined();
      expect(configuration.reason).toBe('bun-runtime-default');
      expect(getCACertificates).not.toHaveBeenCalled();
    },
  );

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
});

describe('selectSystemRoots', () => {
  it('omits an expired root instead of trusting it', () => {
    const selection = selectSystemRoots(
      [systemRoot],
      Date.now() + 200 * 365 * 24 * 60 * 60 * 1000,
    );

    expect(selection.roots).toEqual([]);
    expect(selection.ignoredCertificateCount).toBe(1);
  });
});
