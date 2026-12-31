/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { OAuthToken } from './types.js';

const MAX_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

/**
 * True once a token is expired or within a buffer of its expiry. The buffer
 * accounts for clock skew and is capped at half the token's lifetime: with a
 * fixed one, a token that lives for less than the buffer would count as expired
 * from the moment it is issued and be refreshed on every request.
 */
export function isOAuthTokenExpired(token: OAuthToken): boolean {
  if (!token.expiresAt) {
    return false;
  }
  // Tokens stored before `issuedAt` was recorded keep the full buffer.
  const lifetimeMs =
    token.issuedAt === undefined ? Infinity : token.expiresAt - token.issuedAt;
  const bufferMs = Math.min(MAX_EXPIRY_BUFFER_MS, lifetimeMs / 2);
  return Date.now() + bufferMs >= token.expiresAt;
}
