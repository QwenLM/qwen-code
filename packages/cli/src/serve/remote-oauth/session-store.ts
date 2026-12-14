/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { parseCookieHeader, sessionCookieName } from './csrf.js';
import type {
  AuthenticatedBrowserSession,
  OAuthBrowserSessionRecord,
  OAuthBrowserSessionView,
  VerifiedOAuthIdentity,
} from './types.js';

const PENDING_TX_TTL_MS = 10 * 60_000;
const MAX_PENDING_TRANSACTIONS = 64;
const TOUCH_PERSIST_INTERVAL_MS = 60_000;
const STORE_SCHEMA_VERSION = 1;
const MAX_USER_AGENT_LENGTH = 160;

export interface PendingOAuthTransaction {
  providerId: string;
  stateHash: string;
  txCookieHash: string;
  codeVerifier: string;
  nonce: string;
  returnTo: string;
  createdAt: number;
  expiresAt: number;
}

export interface CreatedOAuthTransaction {
  state: string;
  txCookieValue: string;
  codeChallenge: string;
  nonce: string;
  maxAgeSeconds: number;
}

export interface RemoteOAuthSessionStoreOptions {
  secureCookies: boolean;
  sessionTtlMs: number;
  sessionIdleTtlMs: number;
  maxSessions: number;
  stateFilePath?: string;
  now?: () => number;
  onWarning?: (message: string) => void;
}

interface PersistedSessionFile {
  version: number;
  sessions: OAuthBrowserSessionRecord[];
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function isControlCharCode(code: number): boolean {
  return (code >= 0 && code <= 0x1f) || code === 0x7f;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (isControlCharCode(text.charCodeAt(i))) return true;
  }
  return false;
}

function sanitizeUserAgent(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < raw.length && out.length < MAX_USER_AGENT_LENGTH; i++) {
    const ch = raw[i]!;
    if (isControlCharCode(raw.charCodeAt(i))) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  const cleaned = out.trim().slice(0, MAX_USER_AGENT_LENGTH);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Restrict post-login redirect targets to safe same-origin relative paths.
 * Rejects protocol-relative URLs (`//evil.example`), backslashes, and control
 * characters.
 */
export function sanitizeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    hasControlChars(trimmed)
  ) {
    return '/';
  }
  try {
    const parsed = new URL(trimmed, 'https://daemon.invalid');
    if (parsed.origin !== 'https://daemon.invalid') return '/';
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

export class RemoteOAuthSessionStore {
  readonly #secureCookies: boolean;
  readonly #sessionTtlMs: number;
  readonly #sessionIdleTtlMs: number;
  readonly #maxSessions: number;
  readonly #stateFilePath: string | undefined;
  readonly #now: () => number;
  readonly #onWarning: ((message: string) => void) | undefined;

  /** stateHash -> pending transaction */
  readonly #pending = new Map<string, PendingOAuthTransaction>();
  /** sessionHash -> session record (only SHA-256 hashes, never raw cookies) */
  readonly #sessions = new Map<string, OAuthBrowserSessionRecord>();
  #lastPersistedAt = 0;

  constructor(options: RemoteOAuthSessionStoreOptions) {
    this.#secureCookies = options.secureCookies;
    this.#sessionTtlMs = options.sessionTtlMs;
    this.#sessionIdleTtlMs = options.sessionIdleTtlMs;
    this.#maxSessions = options.maxSessions;
    this.#stateFilePath = options.stateFilePath;
    this.#now = options.now ?? (() => Date.now());
    this.#onWarning = options.onWarning;
    this.#loadFromDisk();
  }

  get secureCookies(): boolean {
    return this.#secureCookies;
  }

  get sessionTtlSeconds(): number {
    return Math.floor(this.#sessionTtlMs / 1000);
  }

  createTransaction(
    providerId: string,
    returnTo?: unknown,
  ): CreatedOAuthTransaction {
    const now = this.#now();
    this.#prunePending(now);

    while (this.#pending.size >= MAX_PENDING_TRANSACTIONS) {
      const oldestKey = this.#pending.keys().next().value;
      if (oldestKey === undefined) break;
      this.#pending.delete(oldestKey);
    }

    const state = randomBytes(32).toString('base64url');
    const txCookieValue = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(codeVerifier, 'ascii')
      .digest('base64url');

    const stateHash = sha256Hex(state);
    this.#pending.set(stateHash, {
      providerId,
      stateHash,
      txCookieHash: sha256Hex(txCookieValue),
      codeVerifier,
      nonce,
      returnTo: sanitizeReturnTo(returnTo),
      createdAt: now,
      expiresAt: now + PENDING_TX_TTL_MS,
    });

    return {
      state,
      txCookieValue,
      codeChallenge,
      nonce,
      maxAgeSeconds: Math.floor(PENDING_TX_TTL_MS / 1000),
    };
  }

  /**
   * Single-use consumption of a pending transaction. Always deletes the entry
   * when found so authorization codes/states cannot be replayed.
   */
  consumeTransaction(
    providerId: string,
    state: string,
    txCookieValue: string | undefined,
  ): PendingOAuthTransaction | undefined {
    if (!state || !txCookieValue) return undefined;
    const now = this.#now();
    this.#prunePending(now);

    const stateHash = sha256Hex(state);
    const tx = this.#pending.get(stateHash);
    if (!tx) return undefined;
    this.#pending.delete(stateHash);

    if (tx.expiresAt <= now) return undefined;
    if (tx.providerId !== providerId) return undefined;
    const presentedTxHash = sha256Hex(txCookieValue);
    if (!constantTimeHexEqual(presentedTxHash, tx.txCookieHash)) {
      return undefined;
    }
    return tx;
  }

  createSession(
    identity: VerifiedOAuthIdentity,
    userAgent?: string,
  ): { cookieValue: string; session: OAuthBrowserSessionRecord } {
    const now = this.#now();
    this.#pruneSessions(now);

    while (this.#sessions.size >= this.#maxSessions) {
      let oldestHash: string | undefined;
      let oldestSeen = Number.POSITIVE_INFINITY;
      for (const [hash, record] of this.#sessions) {
        if (record.lastSeenAt < oldestSeen) {
          oldestSeen = record.lastSeenAt;
          oldestHash = hash;
        }
      }
      if (oldestHash === undefined) break;
      this.#sessions.delete(oldestHash);
    }

    const cookieValue = randomBytes(32).toString('base64url');
    const sessionHash = sha256Hex(cookieValue);
    const record: OAuthBrowserSessionRecord = {
      id: sessionHash.slice(0, 16),
      sessionHash,
      providerId: identity.providerId,
      providerType: identity.providerType,
      subject: identity.subject,
      displayName: identity.displayName,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + this.#sessionTtlMs,
      idleExpiresAt: Math.min(
        now + this.#sessionTtlMs,
        now + this.#sessionIdleTtlMs,
      ),
      ...(sanitizeUserAgent(userAgent)
        ? { userAgent: sanitizeUserAgent(userAgent) }
        : {}),
    };
    this.#sessions.set(sessionHash, record);
    this.#persistToDisk(true);
    return { cookieValue, session: record };
  }

  verifyCookieHeader(
    cookieHeader: string | undefined,
  ): AuthenticatedBrowserSession | undefined {
    const cookies = parseCookieHeader(cookieHeader);
    const rawToken = cookies.get(sessionCookieName(this.#secureCookies));
    if (!rawToken || rawToken.length < 32) return undefined;

    const now = this.#now();
    const candidateHash = sha256Hex(rawToken);
    let matched: OAuthBrowserSessionRecord | undefined;

    for (const [storedHash, record] of this.#sessions) {
      if (constantTimeHexEqual(candidateHash, storedHash)) {
        matched = record;
      }
    }
    if (!matched) return undefined;

    if (matched.expiresAt <= now || matched.idleExpiresAt <= now) {
      this.#sessions.delete(matched.sessionHash);
      this.#persistToDisk(true);
      return undefined;
    }

    matched.lastSeenAt = now;
    matched.idleExpiresAt = Math.min(
      matched.expiresAt,
      now + this.#sessionIdleTtlMs,
    );
    if (now - this.#lastPersistedAt >= TOUCH_PERSIST_INTERVAL_MS) {
      this.#persistToDisk(false);
    }

    return {
      id: matched.id,
      providerId: matched.providerId,
      providerType: matched.providerType,
      subject: matched.subject,
      displayName: matched.displayName,
      createdAt: matched.createdAt,
      lastSeenAt: matched.lastSeenAt,
      expiresAt: matched.expiresAt,
      idleExpiresAt: matched.idleExpiresAt,
      ...(matched.userAgent ? { userAgent: matched.userAgent } : {}),
    };
  }

  listSessions(currentSessionId?: string): OAuthBrowserSessionView[] {
    const now = this.#now();
    if (this.#pruneSessions(now)) {
      this.#persistToDisk(true);
    }
    return Array.from(this.#sessions.values())
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .map((record) => ({
        id: record.id,
        providerId: record.providerId,
        providerType: record.providerType,
        subject: record.subject,
        displayName: record.displayName,
        createdAt: record.createdAt,
        lastSeenAt: record.lastSeenAt,
        expiresAt: record.expiresAt,
        idleExpiresAt: record.idleExpiresAt,
        ...(record.userAgent ? { userAgent: record.userAgent } : {}),
        ...(currentSessionId !== undefined && record.id === currentSessionId
          ? { current: true }
          : {}),
      }));
  }

  revokeById(publicId: string): boolean {
    for (const [hash, record] of this.#sessions) {
      if (record.id === publicId) {
        this.#sessions.delete(hash);
        this.#persistToDisk(true);
        return true;
      }
    }
    return false;
  }

  revokeAll(exceptPublicId?: string): number {
    let removed = 0;
    for (const [hash, record] of this.#sessions) {
      if (exceptPublicId !== undefined && record.id === exceptPublicId) {
        continue;
      }
      this.#sessions.delete(hash);
      removed++;
    }
    if (removed > 0) {
      this.#persistToDisk(true);
    }
    return removed;
  }

  #prunePending(now: number): void {
    for (const [hash, tx] of this.#pending) {
      if (tx.expiresAt <= now) {
        this.#pending.delete(hash);
      }
    }
  }

  #pruneSessions(now: number): boolean {
    let changed = false;
    for (const [hash, record] of this.#sessions) {
      if (record.expiresAt <= now || record.idleExpiresAt <= now) {
        this.#sessions.delete(hash);
        changed = true;
      }
    }
    return changed;
  }

  #loadFromDisk(): void {
    if (!this.#stateFilePath || !existsSync(this.#stateFilePath)) return;
    try {
      const raw = readFileSync(this.#stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedSessionFile>;
      if (
        parsed.version !== STORE_SCHEMA_VERSION ||
        !Array.isArray(parsed.sessions)
      ) {
        return;
      }
      const now = this.#now();
      for (const entry of parsed.sessions) {
        if (
          typeof entry !== 'object' ||
          entry === null ||
          typeof entry.id !== 'string' ||
          typeof entry.sessionHash !== 'string' ||
          entry.sessionHash.length !== 64 ||
          typeof entry.providerId !== 'string' ||
          (entry.providerType !== 'github' && entry.providerType !== 'oidc') ||
          typeof entry.subject !== 'string' ||
          typeof entry.displayName !== 'string' ||
          typeof entry.createdAt !== 'number' ||
          typeof entry.lastSeenAt !== 'number' ||
          typeof entry.expiresAt !== 'number' ||
          typeof entry.idleExpiresAt !== 'number'
        ) {
          continue;
        }
        if (entry.expiresAt <= now || entry.idleExpiresAt <= now) continue;
        this.#sessions.set(entry.sessionHash, {
          ...entry,
          ...(typeof entry.userAgent === 'string'
            ? { userAgent: sanitizeUserAgent(entry.userAgent) }
            : {}),
        });
        if (this.#sessions.size >= this.#maxSessions) break;
      }
    } catch (err) {
      this.#onWarning?.(
        `Failed to load persisted OAuth sessions from ${this.#stateFilePath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  #persistToDisk(force: boolean): void {
    if (!this.#stateFilePath) return;
    const now = this.#now();
    if (!force && now - this.#lastPersistedAt < TOUCH_PERSIST_INTERVAL_MS) {
      return;
    }
    this.#lastPersistedAt = now;
    try {
      mkdirSync(dirname(this.#stateFilePath), { recursive: true, mode: 0o700 });
      const payload: PersistedSessionFile = {
        version: STORE_SCHEMA_VERSION,
        sessions: Array.from(this.#sessions.values()),
      };
      const tmpPath = `${this.#stateFilePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      writeFileSync(tmpPath, JSON.stringify(payload), {
        encoding: 'utf8',
        mode: 0o600,
      });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Best effort on non-POSIX filesystems.
      }
      renameSync(tmpPath, this.#stateFilePath);
    } catch (err) {
      this.#onWarning?.(
        `Failed to persist OAuth sessions to ${this.#stateFilePath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
