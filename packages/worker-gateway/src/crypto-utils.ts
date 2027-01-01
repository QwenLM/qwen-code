/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const DEVICE_TOKEN_PREFIX = 'qw_wrk_';
export const ENROLLMENT_TOKEN_PREFIX = 'qw_enr_';

const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function constantTimeEquals(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') {
    return false;
  }
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.byteLength !== rightBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}

export function constantTimeSecretEquals(
  candidate: string | null | undefined,
  expected: string | null | undefined,
): boolean {
  if (
    typeof candidate !== 'string' ||
    typeof expected !== 'string' ||
    candidate.length === 0 ||
    expected.length === 0
  ) {
    return false;
  }
  // Compare fixed-length SHA-256 digests so timing never leaks secret length.
  return constantTimeEquals(sha256Hex(candidate), sha256Hex(expected));
}

export function newNodeId(): string {
  return `pwn_${randomBytes(8).toString('hex')}`;
}

export function newPairingId(): string {
  return `pwp_${randomBytes(10).toString('hex')}`;
}

export function newRequestId(): string {
  return `pwr_${randomBytes(12).toString('hex')}`;
}

export function newWorkspaceId(): string {
  return `pw_${randomBytes(8).toString('hex')}`;
}

/**
 * Derives a deterministic workspace ID from the workspace's `physicalKey`.
 * Retrying registration for the same `(tenantId, actorId, nodeId, canonicalRoot)`
 * after a partial Java control-plane failure therefore reuses the exact same
 * `tenantWorkspaceId`, `mountRoot`, and default idempotency key instead of
 * triggering a permanent `409 alias_conflict` on `ma_storage_owner`.
 */
export function deriveWorkspaceId(
  physicalKey: string,
  registrationRevision = 1,
): string {
  const key =
    registrationRevision === 1
      ? `personal-worker-workspace/1\0${physicalKey}`
      : `personal-worker-workspace/2\0${physicalKey}\0${registrationRevision}`;
  return `pw_${sha256Hex(key).slice(0, 16)}`;
}

export function newHandleId(): string {
  return `pwg_${randomBytes(12).toString('hex')}`;
}

export function newChannelId(): string {
  return `pwt_${randomBytes(16).toString('hex')}`;
}

export function newDeviceCode(): string {
  return randomBytes(32).toString('base64url');
}

export function newEnrollmentToken(): string {
  return `${ENROLLMENT_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
}

export function newDeviceToken(nodeId: string): string {
  return `${DEVICE_TOKEN_PREFIX}${nodeId}.${randomBytes(32).toString('base64url')}`;
}

export function newUserCode(): string {
  // Alphabet length is 32 (power of 2), so masking 5 bits is bias-free.
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) {
      out += '-';
    }
    const idx = bytes[i]! & 0x1f;
    out += USER_CODE_ALPHABET[idx]!;
  }
  return out;
}

export function normalizeUserCode(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  let normalized = '';
  const upper = raw.trim().toUpperCase();
  for (const ch of upper) {
    if (ch === '-' || /\s/.test(ch)) {
      continue;
    }
    normalized += ch;
  }
  return normalized;
}

/**
 * Computes the deterministic external storage physical key for a registered
 * `(tenantId, actorId, nodeId, canonicalRoot)` tuple. Always matches Java's
 * `[A-Za-z0-9._-]{1,128}` identifier syntax.
 */
export function computePhysicalKey(
  tenantId: string,
  actorId: string,
  nodeId: string,
  canonicalRoot: string,
): string {
  return `pwk_${sha256Hex(
    `personal-worker-storage/1\0${tenantId}\0${actorId}\0${nodeId}\0${canonicalRoot}`,
  ).slice(0, 48)}`;
}

/**
 * Matches `ExternalWorkspaceProvisioner.storageRef(...)`: SHA-256 lowercase hex
 * of sorted-key canonical JSON over `{ physicalKey, providerId, registrationRevision }`.
 */
export function computeExternalStorageRef(
  providerId: string,
  physicalKey: string,
  registrationRevision: number,
): string {
  const canonicalJson = JSON.stringify({
    physicalKey,
    providerId,
    registrationRevision,
  });
  return sha256Hex(canonicalJson);
}
