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

const SEQUENCE_TAG = 0x30;
const BOOLEAN_TAG = 0x01;
const VERSION_TAG = 0xa0;
const EXTENSIONS_TAG = 0xa3;
const BASIC_CONSTRAINTS_OID = Buffer.from([0x55, 0x1d, 0x13]);
const KEY_USAGE_OID = Buffer.from([0x55, 0x1d, 0x0f]);
const KEY_CERT_SIGN_MASK = 0x04;

interface DerElement {
  readonly tag: number;
  readonly start: number;
  readonly end: number;
}

/** The tag of the DER element at `at`, and the `[start, end)` of its contents. */
function derElementAt(der: Buffer, at: number): DerElement | undefined {
  const tag = der[at];
  const header = der[at + 1];
  if (tag === undefined || header === undefined) return undefined;
  let start = at + 2;
  let length = header & 0x7f;
  if ((header & 0x80) !== 0) {
    // Long form: the low bits count the length's own bytes. Certificates use
    // neither the indefinite form (zero bytes) nor more than four.
    if (length === 0 || length > 4) return undefined;
    let value = 0;
    for (let index = 0; index < length; index += 1) {
      const byte = der[start + index];
      if (byte === undefined) return undefined;
      value = value * 0x100 + byte;
    }
    start += length;
    length = value;
  }
  const end = start + length;
  return end <= der.length ? { tag, start, end } : undefined;
}

/** The TBSCertificate of `cert`: the first member of the outer SEQUENCE. */
function tbsCertificateOf(cert: X509Certificate): DerElement | undefined {
  const certificate = derElementAt(cert.raw, 0);
  if (certificate?.tag !== SEQUENCE_TAG) return undefined;
  const tbs = derElementAt(cert.raw, certificate.start);
  return tbs?.tag === SEQUENCE_TAG ? tbs : undefined;
}

/**
 * The value bytes of `cert`'s `oid` extension, or `undefined` when it carries
 * none. Searching `cert.raw` for the OID bytes instead also matches them inside
 * a signature or a key.
 */
function certificateExtension(
  cert: X509Certificate,
  oid: Buffer,
): Buffer | undefined {
  const der = cert.raw;
  const tbs = tbsCertificateOf(cert);
  if (!tbs) return undefined;
  let at = tbs.start;
  while (at < tbs.end) {
    const member = derElementAt(der, at);
    if (!member) return undefined;
    if (member.tag !== EXTENSIONS_TAG) {
      at = member.end;
      continue;
    }
    const list = derElementAt(der, member.start);
    if (list?.tag !== SEQUENCE_TAG) return undefined;
    let entry = list.start;
    while (entry < list.end) {
      // Extension ::= SEQUENCE { extnID OID, critical BOOLEAN DEFAULT FALSE,
      // extnValue OCTET STRING }.
      const extension = derElementAt(der, entry);
      if (extension?.tag !== SEQUENCE_TAG) return undefined;
      const id = derElementAt(der, extension.start);
      if (!id) return undefined;
      let valueAt = id.end;
      const critical = derElementAt(der, valueAt);
      if (critical?.tag === BOOLEAN_TAG) valueAt = critical.end;
      const value = derElementAt(der, valueAt);
      if (!value) return undefined;
      if (der.subarray(id.start, id.end).equals(oid)) {
        return der.subarray(value.start, value.end);
      }
      entry = extension.end;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Whether a keyUsage extension whose value is `der` allows `keyCertSign`. The
 * value wraps `BIT STRING { unusedBits, bits… }`; a certificate that encodes no
 * bit at all cannot allow it.
 */
function keyUsageAllowsCertSign(der: Buffer): boolean {
  const bits = derElementAt(der, 0);
  if (!bits) return false;
  const first = der[bits.start + 1];
  return first !== undefined && (first & KEY_CERT_SIGN_MASK) !== 0;
}

/**
 * Whether `cert` is an X.509 v1 certificate. `version` is `[0] EXPLICIT …
 * DEFAULT v1`, and DER omits a member at its default, so a v1 certificate's
 * TBSCertificate opens straight on the serial number.
 */
function isV1Certificate(cert: X509Certificate): boolean {
  const tbs = tbsCertificateOf(cert);
  return tbs !== undefined && cert.raw[tbs.start] !== VERSION_TAG;
}

/**
 * Whether OpenSSL would refuse to let the self-signed `cert` anchor a chain —
 * `check_ca()` in `v3_purp.c`, in the same order. `X509Certificate.ca` alone is
 * not that answer: it is `false` for an X.509 v1 root and for a v3 root carrying
 * only `keyUsage keyCertSign`, and OpenSSL accepts both as trust anchors.
 */
function cannotIssueCertificates(cert: X509Certificate): boolean {
  const keyUsage = certificateExtension(cert, KEY_USAGE_OID);
  // keyUsage, where present, must allow certificate signing whatever
  // basicConstraints goes on to say.
  if (keyUsage !== undefined && !keyUsageAllowsCertSign(keyUsage)) return true;
  if (certificateExtension(cert, BASIC_CONSTRAINTS_OID) !== undefined) {
    return !cert.ca;
  }
  // No basicConstraints: a self-signed v1 root is still a CA, and so is a
  // certificate whose keyUsage allows certificate signing. Nothing else is.
  return !isV1Certificate(cert) && keyUsage === undefined;
}

function isSelfSignedCertificate(cert: X509Certificate): boolean {
  if (cert.subject !== cert.issuer) return false;
  try {
    return cert.verify(cert.publicKey);
  } catch {
    // Unsupported key type: treat as self-signed rather than drop a real root.
    return true;
  }
}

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
 * chain selection, so only verified non-expired self-signed certificates that
 * OpenSSL would accept as a trust anchor are added.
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
        const selfSigned = isSelfSignedCertificate(certificate);
        const identity = certificate.fingerprint256;
        // A stale root must not enter the trust set: an expired same-name CA
        // otherwise makes the handshake fail with CERT_HAS_EXPIRED.
        if (
          selfSigned &&
          !cannotIssueCertificates(certificate) &&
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
