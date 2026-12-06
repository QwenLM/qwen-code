/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { X509Certificate } from 'node:crypto';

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
 */
export function cannotIssueCertificates(cert: X509Certificate): boolean {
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

export function isSelfSignedCert(x509: X509Certificate): boolean {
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
 */
export function certIssuedBy(
  cert: X509Certificate,
  issuer: X509Certificate,
): boolean {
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
export function pathLengthConstraint(
  cert: X509Certificate,
): number | undefined {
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
