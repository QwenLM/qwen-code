/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { parseCookieHeader, sessionCookieName } from './csrf.js';
import {
  isRemoteOAuthProviderType,
  type AuthenticatedBrowserSession,
  type OAuthBrowserSessionRecord,
  type OAuthBrowserSessionView,
  type OAuthSessionRevokeListener,
  type VerifiedOAuthIdentity,
} from './types.js';

const PENDING_TX_TTL_MS = 10 * 60_000;
const MAX_PENDING_TRANSACTIONS = 64;
const TOUCH_PERSIST_INTERVAL_MS = 60_000;
const STORE_SCHEMA_VERSION = 1;
const MAX_USER_AGENT_LENGTH = 160;
const MAX_DISPLAY_NAME_LENGTH = 128;
const MAX_SUBJECT_LENGTH = 256;
const MAX_STATE_FILE_BYTES = 1024 * 1024;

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
  configFingerprint?: string;
  legacyConfigFingerprints?: readonly string[];
  now?: () => number;
  onWarning?: (message: string) => void;
  onSessionEvicted?: (evicted: OAuthBrowserSessionRecord) => void;
  onRevokeListenerError?: (
    sessionId: string,
    providerId: string | undefined,
    error: unknown,
    eviction: boolean,
  ) => void;
}

interface PersistedSessionFile {
  version: number;
  configFingerprint?: string;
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

function isUnsafeDisplayCode(code: number): boolean {
  return (
    (code >= 0 && code <= 0x1f) ||
    code === 0x7f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (isUnsafeDisplayCode(text.charCodeAt(i))) return true;
  }
  return false;
}

function sanitizeLabel(raw: string | undefined, maxLength: number): string {
  if (!raw) return '';
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < raw.length && out.length < maxLength; i++) {
    const ch = raw[i]!;
    if (isUnsafeDisplayCode(raw.charCodeAt(i))) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  return out.trim().slice(0, maxLength);
}

function sanitizeUserAgent(raw: string | undefined): string | undefined {
  const cleaned = sanitizeLabel(raw, MAX_USER_AGENT_LENGTH);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Restrict post-login redirect targets to safe same-origin relative paths.
 * Rejects protocol-relative URLs (`//evil.example`), backslashes, control
 * characters, OAuth endpoints (redirect loops), URL fragments (`#token=` /
 * `#pairing=` injection), and sensitive query overrides (`daemon`, `oauth_error`).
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
    if (parsed.pathname.startsWith('/auth/oauth/')) return '/';
    parsed.searchParams.delete('daemon');
    parsed.searchParams.delete('oauth_error');
    return `${parsed.pathname}${parsed.search}`;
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
  readonly #configFingerprint: string | undefined;
  readonly #legacyConfigFingerprints: ReadonlySet<string>;
  readonly #now: () => number;
  readonly #onWarning: ((message: string) => void) | undefined;
  readonly #onSessionEvicted:
    | ((evicted: OAuthBrowserSessionRecord) => void)
    | undefined;
  readonly #onRevokeListenerError:
    | ((
        sessionId: string,
        providerId: string | undefined,
        error: unknown,
        eviction: boolean,
      ) => void)
    | undefined;

  /** stateHash -> pending transaction */
  readonly #pending = new Map<string, PendingOAuthTransaction>();
  /** sessionHash -> session record (only SHA-256 hashes, never raw cookies) */
  readonly #sessions = new Map<string, OAuthBrowserSessionRecord>();
  /** public session id -> active connection revoke listeners */
  readonly #revokeListeners = new Map<
    string,
    Set<OAuthSessionRevokeListener>
  >();
  #lastPersistedAt = 0;
  /** Unref'd expiry sweep, alive only while a connection listener exists. */
  #sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: RemoteOAuthSessionStoreOptions) {
    this.#secureCookies = options.secureCookies;
    this.#sessionTtlMs = options.sessionTtlMs;
    this.#sessionIdleTtlMs = options.sessionIdleTtlMs;
    this.#maxSessions = options.maxSessions;
    this.#stateFilePath = options.stateFilePath;
    this.#configFingerprint = options.configFingerprint;
    this.#legacyConfigFingerprints = new Set(
      options.legacyConfigFingerprints ?? [],
    );
    this.#now = options.now ?? (() => Date.now());
    this.#onWarning = options.onWarning;
    this.#onSessionEvicted = options.onSessionEvicted;
    this.#onRevokeListenerError = options.onRevokeListenerError;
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

    // 64 lowercase hex chars keep full 256-bit entropy while satisfying WeChat's
    // documented `[a-zA-Z0-9]` <= 128-byte `state` constraint across all providers.
    const state = randomBytes(32).toString('hex');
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
    this.#notifySessionsRevoked(this.#pruneSessions(now));

    while (this.#sessions.size >= this.#maxSessions) {
      let oldestHash: string | undefined;
      let oldestRecord: OAuthBrowserSessionRecord | undefined;
      let oldestSeen = Number.POSITIVE_INFINITY;
      for (const [hash, record] of this.#sessions) {
        if (record.lastSeenAt < oldestSeen) {
          oldestSeen = record.lastSeenAt;
          oldestHash = hash;
          oldestRecord = record;
        }
      }
      if (oldestHash === undefined || oldestRecord === undefined) break;
      this.#sessions.delete(oldestHash);
      this.#notifySessionRevoked(
        oldestRecord.id,
        oldestRecord.providerId,
        true,
      );
      this.#onSessionEvicted?.(oldestRecord);
    }

    const cookieValue = randomBytes(32).toString('base64url');
    const sessionHash = sha256Hex(cookieValue);
    const subject = sanitizeLabel(identity.subject, MAX_SUBJECT_LENGTH);
    const displayName =
      sanitizeLabel(identity.displayName, MAX_DISPLAY_NAME_LENGTH) || subject;
    const record: OAuthBrowserSessionRecord = {
      id: sessionHash.slice(0, 16),
      sessionHash,
      providerId: identity.providerId,
      providerType: identity.providerType,
      subject,
      displayName,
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
      this.#notifySessionRevoked(matched.id, matched.providerId);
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
    const pruned = this.#pruneSessions(now);
    if (pruned.length > 0) {
      this.#notifySessionsRevoked(pruned);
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

  registerSessionConnection(
    sessionId: string,
    onRevoke: OAuthSessionRevokeListener,
  ): () => void {
    let listeners = this.#revokeListeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      this.#revokeListeners.set(sessionId, listeners);
    }
    const entry = listeners;
    entry.add(onRevoke);
    this.#syncSweep();
    let unregistered = false;
    return () => {
      if (unregistered) return;
      unregistered = true;
      entry.delete(onRevoke);
      if (entry.size === 0 && this.#revokeListeners.get(sessionId) === entry) {
        this.#revokeListeners.delete(sessionId);
      }
      this.#syncSweep();
    };
  }

  revokeById(publicId: string): boolean {
    for (const [hash, record] of this.#sessions) {
      if (record.id === publicId) {
        this.#sessions.delete(hash);
        this.#notifySessionRevoked(record.id, record.providerId);
        this.#persistToDisk(true);
        return true;
      }
    }
    return false;
  }

  revokeAll(exceptPublicId?: string): number {
    const removed: Array<{ id: string; providerId: string }> = [];
    for (const [hash, record] of this.#sessions) {
      if (exceptPublicId !== undefined && record.id === exceptPublicId) {
        continue;
      }
      this.#sessions.delete(hash);
      removed.push({ id: record.id, providerId: record.providerId });
    }
    this.#notifySessionsRevoked(removed);
    if (removed.length > 0) {
      this.#persistToDisk(true);
    }
    return removed.length;
  }

  #notifySessionRevoked(
    sessionId: string,
    providerId?: string,
    eviction = false,
  ): void {
    const listeners = this.#revokeListeners.get(sessionId);
    if (!listeners) return;
    this.#revokeListeners.delete(sessionId);
    this.#syncSweep();
    let firstError: unknown;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (err) {
        if (firstError === undefined) {
          firstError = err;
        }
        // A failing connection teardown must not block other connections,
        // but it must not vanish silently either: the session is already
        // gone, so surface it through the same sink as persistence failures.
        this.#onWarning?.(
          `OAuth session revocation listener failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    if (firstError !== undefined) {
      this.#onRevokeListenerError?.(
        sessionId,
        providerId,
        firstError,
        eviction,
      );
    }
  }

  #notifySessionsRevoked(
    sessions: ReadonlyArray<{ id: string; providerId: string }>,
  ): void {
    for (const session of sessions) {
      this.#notifySessionRevoked(session.id, session.providerId);
    }
  }

  /**
   * Keep an unref'd expiry sweep alive only while a connection listener
   * exists, so an open WS/SSE stream cannot outlive its session just because
   * no unrelated store call happens to prune. The interval reads the
   * configured TTLs and the injectable clock, and stops itself once the last
   * listener unregisters; being unref'd it never keeps the process alive.
   */
  #syncSweep(): void {
    if (this.#revokeListeners.size === 0) {
      if (this.#sweepTimer !== undefined) {
        clearInterval(this.#sweepTimer);
        this.#sweepTimer = undefined;
      }
      return;
    }
    if (this.#sweepTimer !== undefined) return;
    const intervalMs = Math.min(
      60_000,
      Math.max(
        1_000,
        Math.floor(Math.min(this.#sessionIdleTtlMs, this.#sessionTtlMs) / 2),
      ),
    );
    const timer = setInterval(() => {
      const removed = this.#pruneSessions(this.#now());
      if (removed.length > 0) {
        this.#notifySessionsRevoked(removed);
        this.#persistToDisk(true);
      }
    }, intervalMs);
    timer.unref?.();
    this.#sweepTimer = timer;
  }

  #prunePending(now: number): void {
    for (const [hash, tx] of this.#pending) {
      if (tx.expiresAt <= now) {
        this.#pending.delete(hash);
      }
    }
  }

  #pruneSessions(now: number): Array<{ id: string; providerId: string }> {
    const removed: Array<{ id: string; providerId: string }> = [];
    for (const [hash, record] of this.#sessions) {
      if (record.expiresAt <= now || record.idleExpiresAt <= now) {
        this.#sessions.delete(hash);
        removed.push({ id: record.id, providerId: record.providerId });
      }
    }
    return removed;
  }

  #loadFromDisk(): void {
    if (!this.#stateFilePath) return;
    let fd: number | undefined;
    let migratedFromLegacyFingerprint = false;
    try {
      const noFollow = fsConstants.O_NOFOLLOW ?? 0;
      const nonBlocking = fsConstants.O_NONBLOCK ?? 0;
      if (noFollow === 0) {
        const lstat = lstatSync(this.#stateFilePath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) return;
      }
      // O_NONBLOCK keeps a FIFO planted at the state path from hanging daemon
      // startup; the fstat check below rejects it as non-regular.
      fd = openSync(
        this.#stateFilePath,
        fsConstants.O_RDONLY | noFollow | nonBlocking,
      );
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_STATE_FILE_BYTES) {
        this.#onWarning?.(
          `Refused to load OAuth session store ${this.#stateFilePath}: non-regular or oversized file.`,
        );
        return;
      }
      const raw = readFileSync(fd, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedSessionFile>;
      if (
        parsed.version !== STORE_SCHEMA_VERSION ||
        !Array.isArray(parsed.sessions)
      ) {
        return;
      }
      if (this.#configFingerprint !== undefined) {
        const matchesCurrent =
          parsed.configFingerprint === this.#configFingerprint;
        const matchesLegacy =
          typeof parsed.configFingerprint === 'string' &&
          this.#legacyConfigFingerprints.has(parsed.configFingerprint);
        if (!matchesCurrent && !matchesLegacy) {
          return;
        }
        migratedFromLegacyFingerprint = !matchesCurrent && matchesLegacy;
      }
      const now = this.#now();
      for (const entry of parsed.sessions) {
        if (
          typeof entry !== 'object' ||
          entry === null ||
          typeof entry.id !== 'string' ||
          typeof entry.sessionHash !== 'string' ||
          !/^[0-9a-f]{64}$/.test(entry.sessionHash) ||
          entry.id !== entry.sessionHash.slice(0, 16) ||
          typeof entry.providerId !== 'string' ||
          !isRemoteOAuthProviderType(entry.providerType) ||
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
        const subject = sanitizeLabel(entry.subject, MAX_SUBJECT_LENGTH);
        const displayName =
          sanitizeLabel(entry.displayName, MAX_DISPLAY_NAME_LENGTH) || subject;
        if (!subject) continue;
        this.#sessions.set(entry.sessionHash, {
          ...entry,
          subject,
          displayName,
          ...(typeof entry.userAgent === 'string'
            ? { userAgent: sanitizeUserAgent(entry.userAgent) }
            : {}),
        });
        if (this.#sessions.size >= this.#maxSessions) break;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return;
      this.#onWarning?.(
        `Failed to load persisted OAuth sessions from ${this.#stateFilePath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Best-effort descriptor close.
        }
      }
    }
    if (migratedFromLegacyFingerprint) {
      this.#persistToDisk(true);
    }
  }

  #persistToDisk(force: boolean): void {
    if (!this.#stateFilePath) return;
    const now = this.#now();
    if (!force && now - this.#lastPersistedAt < TOUCH_PERSIST_INTERVAL_MS) {
      return;
    }
    this.#lastPersistedAt = now;
    const tmpPath = `${this.#stateFilePath}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`;
    try {
      mkdirSync(dirname(this.#stateFilePath), { recursive: true, mode: 0o700 });
      const payload: PersistedSessionFile = {
        version: STORE_SCHEMA_VERSION,
        ...(this.#configFingerprint !== undefined
          ? { configFingerprint: this.#configFingerprint }
          : {}),
        sessions: Array.from(this.#sessions.values()),
      };
      writeFileSync(tmpPath, JSON.stringify(payload), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Best effort on non-POSIX filesystems.
      }
      renameSync(tmpPath, this.#stateFilePath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup.
      }
      this.#onWarning?.(
        `Failed to persist OAuth sessions to ${this.#stateFilePath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
