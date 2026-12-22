/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as nodeTls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { createDebugLogger } from './debugLogger.js';
import { isBunRuntime } from './runtime-info.js';

const debugLogger = createDebugLogger('TLS_CERT_STORE');

type CACertificateSource = 'default' | 'system' | 'bundled' | 'extra';

interface CertificateStore {
  getCACertificates?: (type?: CACertificateSource) => string[];
  setDefaultCACertificates?: (certs: readonly string[]) => void;
}

export interface CertificateTrustConfiguration {
  readonly authorities: readonly string[] | undefined;
  readonly defaultCertificateCount: number;
  /** Number of individual system certificate candidates after splitting PEM bundles. */
  readonly systemCertificateCount: number;
  /** Number of unique verified self-signed system roots added to authorities. */
  readonly systemRootCertificateCount: number;
  /** Number of valid candidates omitted as non-roots or duplicate roots. */
  readonly systemIgnoredCertificateCount: number;
  readonly systemCertificateParseFailureCount: number;
  readonly extraCertificateCount: number;
  readonly mergedCertificateCount: number;
  readonly defaultStoreUpdated: boolean;
  readonly reason:
    | 'explicit-system-trust'
    | 'bun-runtime-default'
    | 'certificate-api-unavailable'
    | 'system-store-empty'
    | 'system-store-no-trusted-roots'
    | 'certificate-store-read-failed';
}

const defaultCertificateStore = nodeTls as unknown as CertificateStore;
let runtimeConfiguration: CertificateTrustConfiguration | undefined;

function hasCustomOpenSslCertEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env['SSL_CERT_FILE']?.trim() || env['SSL_CERT_DIR']?.trim());
}

/**
 * Canonical deduplication key for a certificate entry.
 *
 * `default` and `system` sources can format the same X.509 certificate with
 * different line endings or whitespace, so deduplicate by SHA-256 DER
 * fingerprint when parseable and fall back to the raw string for synthetic
 * test fixtures.
 */
function certificateIdentity(certificate: string): string {
  try {
    return new X509Certificate(certificate).fingerprint256;
  } catch {
    return certificate;
  }
}

function uniqueCertificates(...sources: readonly string[][]): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const certificate of source) {
      const identity = certificateIdentity(certificate);
      if (seen.has(identity)) continue;
      seen.add(identity);
      merged.push(certificate);
    }
  }
  return merged;
}

const PEM_CERTIFICATE_PATTERN =
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

interface SystemRootSelection {
  readonly roots: string[];
  readonly rootIdentities: string[];
  readonly certificateCount: number;
  readonly ignoredCertificateCount: number;
  readonly parseFailureCount: number;
}

/**
 * System stores can expose chain material and leaf certificates in addition to
 * roots. Passing every entry through an explicit `ca` option can change TLS
 * chain selection, so only verified non-expired self-signed CA roots are added.
 */
export function selectSystemRoots(
  certificates: readonly string[],
  now: number = Date.now(),
): SystemRootSelection {
  const roots: string[] = [];
  const rootIdentities: string[] = [];
  const seenRoots = new Set<string>();
  let certificateCount = 0;
  let ignoredCertificateCount = 0;
  let parseFailureCount = 0;

  for (const bundle of certificates) {
    const pems = bundle.match(PEM_CERTIFICATE_PATTERN) ?? [bundle];
    for (const pem of pems) {
      certificateCount++;
      try {
        const certificate = new X509Certificate(pem);
        const notAfter = Date.parse(certificate.validTo);
        const expired = !Number.isFinite(notAfter) || notAfter <= now;
        const selfSigned =
          certificate.subject === certificate.issuer &&
          certificate.verify(certificate.publicKey);
        const identity = certificate.fingerprint256;
        // A stale root must not enter the trust set: an expired same-name CA
        // otherwise makes the handshake fail with CERT_HAS_EXPIRED.
        if (
          certificate.ca &&
          selfSigned &&
          !expired &&
          !seenRoots.has(identity)
        ) {
          seenRoots.add(identity);
          roots.push(pem);
          rootIdentities.push(identity);
        } else {
          ignoredCertificateCount++;
        }
      } catch {
        parseFailureCount++;
      }
    }
  }

  return {
    roots,
    rootIdentities,
    certificateCount,
    ignoredCertificateCount,
    parseFailureCount,
  };
}

/**
 * Resolve explicit CA authorities when OS system or extra roots extend the
 * runtime's default store.
 *
 * Across Bun versions:
 * - Bun 1.4.4 omits OS roots absent from its Mozilla bundle, ignores
 *   `tls.setDefaultCACertificates()` in native `fetch()`, and omits
 *   `SSL_CERT_FILE`/`SSL_CERT_DIR` from `tls.getCACertificates('default')`.
 * - Bun 1.5.0 honors `tls.setDefaultCACertificates()` in native `fetch()` and
 *   already includes Linux OS roots in `default`; when `system` and `extra`
 *   add no distinct fingerprints beyond `default`, returning `undefined`
 *   avoids redundant per-request `tls.ca` overrides and store mutation.
 */
export function resolveCertificateTrust(
  tlsStore: CertificateStore,
  bunRuntime = false,
  env: NodeJS.ProcessEnv = process.env,
): CertificateTrustConfiguration {
  // Preserve explicit SSL_CERT_FILE / SSL_CERT_DIR overrides on Bun: Bun
  // native fetch honors them directly, while Bun 1.4.4 omits them from
  // tls.getCACertificates('default').
  if (bunRuntime && hasCustomOpenSslCertEnv(env)) {
    return {
      authorities: undefined,
      defaultCertificateCount: 0,
      systemCertificateCount: 0,
      systemRootCertificateCount: 0,
      systemIgnoredCertificateCount: 0,
      systemCertificateParseFailureCount: 0,
      extraCertificateCount: 0,
      mergedCertificateCount: 0,
      defaultStoreUpdated: false,
      reason: 'bun-runtime-default',
    };
  }

  const getCACertificates = tlsStore.getCACertificates;
  if (typeof getCACertificates !== 'function') {
    return {
      authorities: undefined,
      defaultCertificateCount: 0,
      systemCertificateCount: 0,
      systemRootCertificateCount: 0,
      systemIgnoredCertificateCount: 0,
      systemCertificateParseFailureCount: 0,
      extraCertificateCount: 0,
      mergedCertificateCount: 0,
      defaultStoreUpdated: false,
      reason: 'certificate-api-unavailable',
    };
  }

  let defaultCertificates: string[];
  let systemCertificates: string[];
  let extraCertificates: string[];
  try {
    defaultCertificates = getCACertificates('default');
    systemCertificates = getCACertificates('system');
    try {
      extraCertificates = getCACertificates('extra');
    } catch {
      extraCertificates = [];
    }
  } catch {
    return {
      authorities: undefined,
      defaultCertificateCount: 0,
      systemCertificateCount: 0,
      systemRootCertificateCount: 0,
      systemIgnoredCertificateCount: 0,
      systemCertificateParseFailureCount: 0,
      extraCertificateCount: 0,
      mergedCertificateCount: 0,
      defaultStoreUpdated: false,
      reason: 'certificate-store-read-failed',
    };
  }

  if (systemCertificates.length === 0) {
    return {
      authorities: undefined,
      defaultCertificateCount: defaultCertificates.length,
      systemCertificateCount: 0,
      systemRootCertificateCount: 0,
      systemIgnoredCertificateCount: 0,
      systemCertificateParseFailureCount: 0,
      extraCertificateCount: extraCertificates.length,
      mergedCertificateCount: 0,
      defaultStoreUpdated: false,
      reason: 'system-store-empty',
    };
  }

  const systemRoots = selectSystemRoots(systemCertificates);
  if (systemRoots.roots.length === 0) {
    return {
      authorities: undefined,
      defaultCertificateCount: defaultCertificates.length,
      systemCertificateCount: systemRoots.certificateCount,
      systemRootCertificateCount: 0,
      systemIgnoredCertificateCount: systemRoots.ignoredCertificateCount,
      systemCertificateParseFailureCount: systemRoots.parseFailureCount,
      extraCertificateCount: extraCertificates.length,
      mergedCertificateCount: 0,
      defaultStoreUpdated: false,
      reason: 'system-store-no-trusted-roots',
    };
  }

  if (bunRuntime) {
    const defaultIdentities = new Set(
      defaultCertificates.map(certificateIdentity),
    );
    const addsDistinctAnchors =
      systemRoots.rootIdentities.some(
        (identity) => !defaultIdentities.has(identity),
      ) ||
      extraCertificates.some(
        (cert) => !defaultIdentities.has(certificateIdentity(cert)),
      );
    if (!addsDistinctAnchors) {
      return {
        authorities: undefined,
        defaultCertificateCount: defaultCertificates.length,
        systemCertificateCount: systemRoots.certificateCount,
        systemRootCertificateCount: systemRoots.roots.length,
        systemIgnoredCertificateCount: systemRoots.ignoredCertificateCount,
        systemCertificateParseFailureCount: systemRoots.parseFailureCount,
        extraCertificateCount: extraCertificates.length,
        mergedCertificateCount: 0,
        defaultStoreUpdated: false,
        reason: 'bun-runtime-default',
      };
    }
  }

  const authorities = uniqueCertificates(
    defaultCertificates,
    systemRoots.roots,
    extraCertificates,
  );
  let defaultStoreUpdated = false;
  if (typeof tlsStore.setDefaultCACertificates === 'function') {
    try {
      tlsStore.setDefaultCACertificates(authorities);
      defaultStoreUpdated = true;
    } catch {
      // Explicit per-request CA authorities remain effective even if mutating
      // the process-wide default store is unsupported.
    }
  }

  return {
    authorities,
    defaultCertificateCount: defaultCertificates.length,
    systemCertificateCount: systemRoots.certificateCount,
    systemRootCertificateCount: systemRoots.roots.length,
    systemIgnoredCertificateCount: systemRoots.ignoredCertificateCount,
    systemCertificateParseFailureCount: systemRoots.parseFailureCount,
    extraCertificateCount: extraCertificates.length,
    mergedCertificateCount: authorities.length,
    defaultStoreUpdated,
    reason: 'explicit-system-trust',
  };
}

function getRuntimeConfiguration(): CertificateTrustConfiguration {
  if (runtimeConfiguration) return runtimeConfiguration;
  runtimeConfiguration = resolveCertificateTrust(
    defaultCertificateStore,
    isBunRuntime(),
    process.env,
  );
  const configuration = runtimeConfiguration;
  if (configuration.reason === 'explicit-system-trust') {
    debugLogger.debug(
      `[tls] Certificate trust initialized: mode=explicit-system, ` +
        `defaultCertificates=${configuration.defaultCertificateCount}, ` +
        `systemCertificates=${configuration.systemCertificateCount}, ` +
        `systemRoots=${configuration.systemRootCertificateCount}, ` +
        `systemIgnored=${configuration.systemIgnoredCertificateCount}, ` +
        `systemParseFailures=${configuration.systemCertificateParseFailureCount}, ` +
        `extraCertificates=${configuration.extraCertificateCount}, ` +
        `mergedCertificates=${configuration.mergedCertificateCount}, ` +
        `defaultStoreUpdated=${configuration.defaultStoreUpdated}`,
    );
  } else if (configuration.reason === 'bun-runtime-default') {
    const detail =
      configuration.systemRootCertificateCount > 0
        ? 'default store already includes verified OS roots'
        : 'preserving SSL_CERT_FILE/SSL_CERT_DIR';
    debugLogger.debug(
      `[tls] Certificate trust initialized: mode=bun-runtime-default (${detail})`,
    );
  } else {
    debugLogger.warn(
      `[tls] Certificate trust uses runtime defaults: reason=${configuration.reason}, ` +
        `systemCertificates=${configuration.systemCertificateCount}, ` +
        `systemRoots=${configuration.systemRootCertificateCount}, ` +
        `systemIgnored=${configuration.systemIgnoredCertificateCount}, ` +
        `systemParseFailures=${configuration.systemCertificateParseFailureCount}`,
    );
  }
  return configuration;
}

/** Return the explicit CA collection when OS/extra roots extend the default store. */
export function getCertificateAuthorities(): readonly string[] | undefined {
  return getRuntimeConfiguration().authorities;
}

interface BunTlsRequestInit extends RequestInit {
  tls?: unknown;
}

/**
 * Attach resolved CA authorities to Bun native `fetch` init options unless the
 * caller already provided an explicit `tls.ca`. Preserves other `tls` fields.
 */
export function withBunCertificateAuthorities(
  init: RequestInit | undefined,
): RequestInit | undefined {
  const authorities = getCertificateAuthorities();
  if (!authorities) return init;
  const bunInit = init as BunTlsRequestInit | undefined;
  const existingTls =
    bunInit?.tls &&
    typeof bunInit.tls === 'object' &&
    !Array.isArray(bunInit.tls)
      ? (bunInit.tls as Record<string, unknown>)
      : undefined;
  if (existingTls?.['ca'] !== undefined) {
    return init;
  }
  return {
    ...(bunInit ?? {}),
    tls: {
      ...(existingTls ?? {}),
      ca: [...authorities],
    },
  } as RequestInit;
}

/** @internal test-only */
export function _resetCertificateTrustForTesting(): void {
  runtimeConfiguration = undefined;
}
