/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';

/** basicConstraints, 2.5.29.19, as the contents of its OBJECT IDENTIFIER. */
const BASIC_CONSTRAINTS_OID = Buffer.from([0x55, 0x1d, 0x13]);
/** keyUsage, 2.5.29.15, likewise. */
const KEY_USAGE_OID = Buffer.from([0x55, 0x1d, 0x0f]);
/** `keyCertSign` is bit 5 of the keyUsage BIT STRING, counted from the MSB. */
const KEY_CERT_SIGN_MASK = 0x04;
/** TLS server key usages: digitalSignature, keyEncipherment, keyAgreement. */
const TLS_SERVER_KEY_USAGE_MASK = 0xa8;
export const TLS_SERVER_AUTH_OID = '1.3.6.1.5.5.7.3.1';
/** `[0] EXPLICIT Version DEFAULT v1` — the first TBSCertificate member. */
const VERSION_TAG = 0xa0;
/** `[3] EXPLICIT Extensions OPTIONAL` — the last one. */
const EXTENSIONS_TAG = 0xa3;
const SEQUENCE_TAG = 0x30;
const BOOLEAN_TAG = 0x01;
const INTEGER_TAG = 0x02;

/** The tag of the DER element at `at`, and the `[start, end)` of its contents. */
function derElementAt(
  der: Buffer,
  at: number,
): { tag: number; start: number; end: number } | undefined {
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
function tbsCertificateOf(
  cert: X509Certificate,
): { tag: number; start: number; end: number } | undefined {
  const certificate = derElementAt(cert.raw, 0);
  if (certificate?.tag !== SEQUENCE_TAG) return undefined;
  const tbs = derElementAt(cert.raw, certificate.start);
  return tbs?.tag === SEQUENCE_TAG ? tbs : undefined;
}

/**
 * The value bytes of `cert`'s `oid` extension, or `undefined` when it carries
 * none. Searching `cert.raw` for the OID bytes instead — what this file did
 * for basicConstraints — also matches them inside a signature or a key.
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
 * Whether a keyUsage extension whose value is `der` allows `keyCertSign`.
 * The value wraps `BIT STRING { unusedBits, bits… }`; a certificate that
 * encodes no bit at all cannot allow it.
 */
function keyUsageAllowsCertSign(der: Buffer): boolean {
  const bits = derElementAt(der, 0);
  if (!bits) return false;
  const first = der[bits.start + 1];
  return first !== undefined && (first & KEY_CERT_SIGN_MASK) !== 0;
}

export function tlsServerPurposeDefect(
  cert: X509Certificate,
): string | undefined {
  const keyUsage = certificateExtension(cert, KEY_USAGE_OID);
  if (keyUsage !== undefined) {
    const bits = derElementAt(keyUsage, 0);
    const first = bits ? keyUsage[bits.start + 1] : undefined;
    if (first === undefined || (first & TLS_SERVER_KEY_USAGE_MASK) === 0) {
      return 'its keyUsage permits none of digitalSignature, keyEncipherment, or keyAgreement';
    }
  }
  if (cert.keyUsage && !cert.keyUsage.includes(TLS_SERVER_AUTH_OID)) {
    return 'its extendedKeyUsage does not include serverAuth';
  }
  return undefined;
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
 * Whether OpenSSL would refuse to let the SELF-SIGNED `cert` issue the
 * certificate below it — `check_ca()` in `v3_purp.c`, in the same order.
 *
 * `X509Certificate.ca` alone is not that answer: it is `false` for an explicit
 * `basicConstraints CA:FALSE`, for an X.509 v1 / no-extension root (old
 * internal PKIs, `openssl x509 -req -signkey`) that OpenSSL accepts, and for a
 * v3 root carrying only `keyUsage keyCertSign` that OpenSSL also accepts.
 * Reading basicConstraints' presence alone is not it either: a v3 root with
 * other extensions but no basicConstraints and no keyCertSign is one OpenSSL
 * refuses, and this diagnostic reported it anchored.
 *
 * Every branch is measured on Node v22.23.0 / OpenSSL 3.0.13 as a real
 * `tls.connect` against a server holding a leaf the root signed, with the
 * fullchain as the trust store — the shape a channel worker gets:
 *
 * - v3, subjectKeyIdentifier only …………………… INVALID_PURPOSE  (refused)
 * - v3, keyUsage keyCertSign, no basicConstraints … authorized (accepted)
 * - v3, basicConstraints CA:TRUE + keyCertSign …… authorized (accepted)
 * - v1, no extensions ……………………………………… authorized (accepted)
 * - v3, CA:TRUE but keyUsage WITHOUT keyCertSign … refused (keyUsage first)
 * - v3, CA:FALSE but keyUsage WITH keyCertSign …… INVALID_PURPOSE (refused)
 */
function cannotIssueCertificates(cert: X509Certificate): boolean {
  const keyUsage = certificateExtension(cert, KEY_USAGE_OID);
  // keyUsage, where present, must allow certificate signing whatever
  // basicConstraints goes on to say.
  if (keyUsage !== undefined && !keyUsageAllowsCertSign(keyUsage)) return true;
  if (certificateExtension(cert, BASIC_CONSTRAINTS_OID) !== undefined) {
    return !cert.ca;
  }
  // No basicConstraints: a self-signed v1 root is still a CA (`X509_check_ca`
  // returns 3), and so is a certificate whose keyUsage allows certificate
  // signing (4). Nothing else is.
  return !isV1Certificate(cert) && keyUsage === undefined;
}

/** Whether `cert`'s validity window contains `now`. */
export function certValidAt(cert: X509Certificate, now: number): boolean {
  return (
    new Date(cert.validFrom).getTime() <= now &&
    new Date(cert.validTo).getTime() >= now
  );
}

/**
 * Fail loud at daemon boot on an unparseable, expired, or not-yet-valid
 * serving certificate. Node's `https.createServer` starts cleanly with a bad
 * cert and then fails every TLS handshake client-side while `/health` stays
 * green, so surface it here with an actionable message before any socket is
 * created.
 */
export function bootValidateServingCert(cert: Buffer, certPath: string): void {
  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(cert);
  } catch (err) {
    throw new Error(
      `--tls-cert "${certPath}" is not a valid certificate: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const now = Date.now();
  if (new Date(x509.validTo).getTime() < now) {
    throw new Error(
      `--tls-cert "${certPath}" expired on ${x509.validTo}. ` +
        `Renew the certificate and restart.`,
    );
  }
  // Symmetric to the expiry guard: a cert whose validity window hasn't started
  // yet also boots cleanly but fails every handshake client-side.
  if (new Date(x509.validFrom).getTime() > now) {
    throw new Error(
      `--tls-cert "${certPath}" is not yet valid (validFrom: ` +
        `${x509.validFrom}). Check the certificate's notBefore date or ` +
        `the system clock.`,
    );
  }
}

function isSelfSignedCert(x509: X509Certificate): boolean {
  if (x509.subject !== x509.issuer) return false;
  try {
    return x509.verify(x509.publicKey);
  } catch {
    // Unsupported key type: assume self-signed rather than warn on a guess.
    return true;
  }
}

// Base64 never contains `-`, so the body match cannot run past its own
// end marker and cannot backtrack.
const PEM_CERTIFICATE_BLOCK =
  /-----BEGIN CERTIFICATE-----[^-]*-----END CERTIFICATE-----/g;

/**
 * Every certificate in a PEM serving file, leaf first. `X509Certificate` reads
 * only the first block of a bundle, so a fullchain file has to be split before
 * any of it past the leaf can be reasoned about. A non-PEM (DER) buffer has no
 * blocks to split and is handed over whole.
 */
export function parseCertChain(cert: Buffer): X509Certificate[] {
  const blocks = cert.toString('utf8').match(PEM_CERTIFICATE_BLOCK);
  if (!blocks) {
    try {
      return [new X509Certificate(cert)];
    } catch {
      return [];
    }
  }
  const chain: X509Certificate[] = [];
  for (const block of blocks) {
    try {
      chain.push(new X509Certificate(block));
    } catch {
      // One malformed block does not make the rest of the file unusable.
    }
  }
  return chain;
}

/**
 * The leaf boot validation and the workers' loader both read out of a serving
 * file: `X509Certificate` takes the FIRST column-0 block and nothing else.
 * `parseCertChain` deliberately reads more loosely so the rest of the chain can
 * be reasoned about; only this is the certificate the daemon actually serves.
 */
export function bootParsedLeaf(cert: Buffer): X509Certificate | undefined {
  try {
    return new X509Certificate(cert);
  } catch {
    return undefined;
  }
}

/**
 * Whether `issuer` signed `cert` — name match plus signature, the two questions
 * OpenSSL asks before it asks whether the issuer is ALLOWED to issue.
 *
 * `X509Certificate.checkIssued` folds the third question in: it enforces the
 * issuer's keyUsage and returns false for an issuer whose keyUsage lacks
 * `keyCertSign`. Using it as the search predicate meant such an issuer was
 * never FOUND, so the walk fell through to the generic unanchored gap, whose
 * cause, predicted error code and remedy are all wrong for that shape (the
 * issuing chain IS in the bundle, the handshake fails `key usage does not
 * include certificate signing`, and no NODE_EXTRA_CA_CERTS change can fix it).
 * Splitting the questions lets `cannotIssueAsIntermediate` name it instead.
 */
function certIssuedBy(cert: X509Certificate, issuer: X509Certificate): boolean {
  try {
    return cert.issuer === issuer.subject && cert.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

/**
 * Why OpenSSL refuses to let `cert` issue the certificate below it — the two
 * causes `X509Certificate.ca === false` folds together, which the gap message
 * has to tell apart because they take different fixes.
 *
 * Measured on Node v22.23.0 / OpenSSL 3.0.13 as real worker-shape handshakes:
 * a CA:TRUE intermediate whose keyUsage omits `keyCertSign` reports
 * `ca === false` and fails `invalid CA certificate` — reissuing it "with
 * CA:TRUE", what this message used to advise, changes nothing.
 */
export function issuerRefusedForKeyUsage(cert: X509Certificate): boolean {
  const keyUsage = certificateExtension(cert, KEY_USAGE_OID);
  return keyUsage !== undefined && !keyUsageAllowsCertSign(keyUsage);
}

/**
 * The `pathLenConstraint` of `cert`'s basicConstraints, or `undefined` when it
 * carries none. `BasicConstraints ::= SEQUENCE { cA BOOLEAN DEFAULT FALSE,
 * pathLenConstraint INTEGER (0..MAX) OPTIONAL }`, and DER omits `cA` at its
 * default — so the INTEGER is either the first member or the second.
 */
function pathLengthConstraint(cert: X509Certificate): number | undefined {
  const value = certificateExtension(cert, BASIC_CONSTRAINTS_OID);
  if (!value) return undefined;
  const sequence = derElementAt(value, 0);
  if (sequence?.tag !== SEQUENCE_TAG) return undefined;
  let at = sequence.start;
  const first = derElementAt(value, at);
  if (!first) return undefined;
  if (first.tag === BOOLEAN_TAG) at = first.end;
  const integer = derElementAt(value, at);
  if (integer?.tag !== INTEGER_TAG) return undefined;
  let length = 0;
  for (let index = integer.start; index < integer.end; index += 1) {
    const byte = value[index];
    if (byte === undefined) return undefined;
    length = length * 0x100 + byte;
  }
  return length;
}

/**
 * Walks the leaf up through the certificates the workers actually hold, and
 * reports both whether the walk terminated on a self-signed anchor and the
 * certificates it relied on. Workers get the whole bundle as their trust
 * store, so a fullchain that walks up to a self-signed root anchors fine even
 * though the leaf never could alone — and every member the walk leaned on is
 * a member whose own validity window the handshake will enforce.
 */
export function walkWorkerAnchorPath(
  leaf: X509Certificate,
  chain: readonly X509Certificate[],
  /**
   * The instant the report samples trust at. The issuer preference must judge
   * the same clock the caller's per-member validity flags do, or the walk can
   * anchor through a certificate the report then contradicts.
   */
  now: number,
  /**
   * Whether `leaf` is a certificate the workers' loader actually hands them.
   * It is not when the caller had to PREPEND the boot-parsed leaf because the
   * serving file's own block is not one the loader takes.
   */
  leafHeldByWorkers = true,
): {
  anchored: boolean;
  path: readonly X509Certificate[];
  /** Set when the walk terminated on a self-signed cert that is not a CA. */
  nonCaTerminator?: X509Certificate;
  /** Set when the walk reached an issuer OpenSSL will not let issue. */
  incapableIssuer?: X509Certificate;
  /** Set when a CA's basicConstraints pathLenConstraint is exceeded. */
  pathLengthViolation?: { cert: X509Certificate; constraint: number };
  /**
   * Set when the walk would have terminated on a self-signed LEAF the workers
   * do not hold — an anchor that exists only in this model.
   */
  unheldSelfSignedLeaf?: X509Certificate;
} {
  let next: X509Certificate | undefined = leaf;
  const walked = new Set<string>();
  const path: X509Certificate[] = [];
  let pathLengthViolation:
    | { cert: X509Certificate; constraint: number }
    | undefined;
  while (next) {
    const current: X509Certificate = next;
    path.push(current);
    // `pathLenConstraint` caps how many intermediates may sit BELOW this CA.
    // It rides inside the same basicConstraints value the capability checks
    // already read, and went unread: a `pathlen:0` root over one intermediate
    // walked to `anchored: true` with zero gaps while every worker handshake
    // failed PATH_LENGTH_EXCEEDED (measured, exact worker shape).
    if (path.length > 1 && pathLengthViolation === undefined) {
      const constraint = pathLengthConstraint(current);
      const intermediatesBelow = path.length - 2;
      if (constraint !== undefined && intermediatesBelow > constraint) {
        pathLengthViolation = { cert: current, constraint };
      }
    }
    if (isSelfSignedCert(current)) {
      // OpenSSL applies its CA test to certificates that sign OTHER
      // certificates, not to a self-signed leaf trusted at depth 0. Measured
      // on Node 22: a CA:FALSE self-signed leaf in its own trust store
      // handshakes fine, while the same shape used as an issuer fails
      // INVALID_PURPOSE — so the constraint binds only past the leaf.
      if (path.length > 1 && cannotIssueCertificates(current)) {
        return { anchored: false, path, nonCaTerminator: current };
      }
      // R8-1: a self-signed certificate verifies only when it is ITSELF in
      // the trust store, so a leaf the workers never receive cannot terminate
      // their walk — however completely it terminates this one. The
      // fingerprint check upstream only decides whether to prepend it; once
      // prepended it self-anchored at path length 1 and boot reported zero
      // gaps. Measured on Node v22.23.0: a self-signed loopback leaf exported
      // with `openssl x509 -trustout` (a `TRUSTED CERTIFICATE` block, which
      // `createSecureContext` accepts and the loader skips) plus an unrelated
      // root is served green while every worker handshake fails
      // DEPTH_ZERO_SELF_SIGNED_CERT with an EMPTY stderr — the silent-green
      // outage this diagnostic exists to catch.
      if (path.length === 1 && !leafHeldByWorkers) {
        return { anchored: false, path, unheldSelfSignedLeaf: current };
      }
      return pathLengthViolation
        ? { anchored: false, path, pathLengthViolation }
        : { anchored: true, path };
    }
    walked.add(current.fingerprint256);
    const issuers = chain.filter(
      (candidate) =>
        !walked.has(candidate.fingerprint256) &&
        certIssuedBy(current, candidate),
    );
    // A renewed CA leaves two certificates in the bundle that share a subject
    // AND a key, so both verify what they issued. Taking whichever one came
    // first reported the expired copy as the path the handshake depends on and
    // told the operator to renew a CA they had already renewed, while the
    // merged bundle authorizes through the renewed copy. OpenSSL may use
    // either, so prefer the copy that is usable now.
    const issuer: X509Certificate | undefined =
      issuers.find((candidate) => certValidAt(candidate, now)) ?? issuers[0];
    // `certIssuedBy` asks only "did this sign that": name match plus signature.
    // OpenSSL asks a second question of every certificate it uses AS an issuer,
    // and answering only the first is how a chain that walks THROUGH an
    // incapable intermediate got reported anchored while every worker
    // handshake failed. Measured on Node 22 / OpenSSL 3 with real handshakes:
    // an explicit CA:FALSE intermediate and a v3 intermediate with no
    // basicConstraints both fail INVALID_PURPOSE, and a keyCertSign-only v3
    // intermediate fails INVALID_CA.
    if (issuer && !isSelfSignedCert(issuer) && !issuer.ca) {
      return { anchored: false, path, incapableIssuer: issuer };
    }
    next = issuer;
  }
  return pathLengthViolation
    ? { anchored: false, path, pathLengthViolation }
    : { anchored: false, path };
}

/**
 * WHATWG `URL.hostname` keeps the brackets on an IPv6 literal (`[::1]`), and
 * `isIP` does not recognise the bracketed form — so an unstripped host falls
 * through to the DNS-name branch of the SAN check, where it can never match
 * the iPAddress SAN such a certificate actually carries.
 */
export function workerDialHost(daemonUrl: string): string | undefined {
  try {
    const hostname = new URL(daemonUrl).hostname;
    if (!hostname) return undefined;
    return hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
  } catch {
    return undefined;
  }
}

export function certCoversHost(x509: X509Certificate, host: string): boolean {
  try {
    // IP literals need an iPAddress SAN — checkServerIdentity has no CN
    // fallback for them — while names go through the normal host match.
    return isIP(host)
      ? Boolean(x509.checkIP(host))
      : Boolean(x509.checkHost(host));
  } catch {
    return true;
  }
}
