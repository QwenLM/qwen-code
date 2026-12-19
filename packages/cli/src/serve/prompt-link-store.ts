/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  DaemonCreatePromptLinkRequest,
  DaemonPromptLinkActor,
  DaemonPromptLinkEvent,
  DaemonPromptLinkEventRequest,
  DaemonPromptLinkRecipientView,
  DaemonPromptLinkRecord,
  DaemonPromptLinkStatus,
  DaemonPromptLinkUsageStage,
} from '@qwen-code/sdk/daemon';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';

export const MAX_PROMPT_LINK_TEXT_LENGTH = 8000;
export const MAX_STORED_LINKS_PER_OWNER = 100;
export const MAX_STORED_PROMPT_LINKS = 500;
export const MAX_EVENTS_PER_LINK = 50;
export const DEFAULT_PROMPT_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_PROMPT_LINK_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_PROMPT_LINK_USES = 1000;
export const MAX_SENT_PROMPT_IDS_PER_LINK = MAX_PROMPT_LINK_USES;
export const PROMPT_LINK_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_SCOPE_ID_LENGTH = 200;
const SCHEMA_VERSION = 1;

export class PromptLinkValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PromptLinkValidationError';
    this.code = code;
  }
}

interface StoredPromptLink {
  id: string;
  text: string;
  workspaceId?: string;
  sessionId?: string;
  createdAt: number;
  expiresAt?: number;
  maxUses?: number;
  revokedAt?: number;
  createdBy: DaemonPromptLinkActor;
  createdByKey: string;
  openCount: number;
  applyCount: number;
  dismissCount: number;
  sentCount: number;
  lastEventAt?: number;
  events: DaemonPromptLinkEvent[];
  sentPromptIds?: string[];
}

interface StoredPromptLinksFile {
  schemaVersion: 1;
  links: StoredPromptLink[];
}

export type PromptLinkLookupFailureCode =
  | 'prompt_link_not_found'
  | 'prompt_link_revoked'
  | 'prompt_link_expired'
  | 'prompt_link_exhausted';

export type PromptLinkLookupResult =
  | { ok: true; link: DaemonPromptLinkRecipientView }
  | {
      ok: false;
      code: PromptLinkLookupFailureCode;
      status?: DaemonPromptLinkStatus;
    };

export type PromptLinkMutationFailureCode =
  | 'prompt_link_not_found'
  | 'prompt_link_forbidden';

export function promptLinkOwnerKey(actor: DaemonPromptLinkActor): string {
  if (actor.kind === 'oauth' && actor.providerId && actor.subject) {
    return `oauth:${actor.providerId}:${actor.subject}`;
  }
  return 'operator';
}

export function isValidPromptLinkId(value: unknown): value is string {
  return typeof value === 'string' && PROMPT_LINK_ID_RE.test(value);
}

function normalizePromptText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PromptLinkValidationError(
      'invalid_prompt_text',
      '`text` must be a non-empty string',
    );
  }
  const normalized = raw.replace(/\r\n?|\u2028|\u2029/g, '\n');
  if (normalized.length > MAX_PROMPT_LINK_TEXT_LENGTH) {
    throw new PromptLinkValidationError(
      'prompt_text_too_long',
      `\`text\` must be at most ${MAX_PROMPT_LINK_TEXT_LENGTH} characters`,
    );
  }
  const visibleStart = normalized.replace(
    /^[\s\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u{E0000}-\u{E0FFF}]+/u,
    '',
  );
  if (visibleStart.trim().length === 0) {
    throw new PromptLinkValidationError(
      'empty_prompt_text',
      '`text` must not be blank',
    );
  }
  if (visibleStart.startsWith('/') || visibleStart.startsWith('!')) {
    throw new PromptLinkValidationError(
      'command_prompt_rejected',
      'Prompt links cannot start with `/` or `!`',
    );
  }
  return normalized;
}

function normalizeOptionalScopeId(
  value: unknown,
  field: 'workspaceId' | 'sessionId',
): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (
    typeof value !== 'string' ||
    value.length > MAX_SCOPE_ID_LENGTH ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001F\u007F]/.test(value)
  ) {
    throw new PromptLinkValidationError(
      `invalid_${field}`,
      `\`${field}\` must be a valid string of at most ${MAX_SCOPE_ID_LENGTH} characters`,
    );
  }
  return value;
}

function deriveStatus(
  entry: StoredPromptLink,
  now: number,
): DaemonPromptLinkStatus {
  if (entry.revokedAt !== undefined) return 'revoked';
  if (entry.expiresAt !== undefined && now >= entry.expiresAt) return 'expired';
  if (entry.maxUses !== undefined && entry.sentCount >= entry.maxUses) {
    return 'exhausted';
  }
  return 'active';
}

function deriveUsageStage(entry: StoredPromptLink): DaemonPromptLinkUsageStage {
  if (entry.sentCount > 0) return 'sent';
  if (entry.applyCount > 0) return 'applied';
  if (entry.openCount > 0 && entry.dismissCount >= entry.openCount) {
    return 'dismissed';
  }
  if (entry.openCount > 0) return 'opened';
  return 'unused';
}

const STATUS_FAILURE_CODES: Record<
  Exclude<DaemonPromptLinkStatus, 'active'>,
  Exclude<PromptLinkLookupFailureCode, 'prompt_link_not_found'>
> = {
  revoked: 'prompt_link_revoked',
  expired: 'prompt_link_expired',
  exhausted: 'prompt_link_exhausted',
};

function statusToFailureCode(
  status: Exclude<DaemonPromptLinkStatus, 'active'>,
): Exclude<PromptLinkLookupFailureCode, 'prompt_link_not_found'> {
  return STATUS_FAILURE_CODES[status];
}

function toRecord(
  entry: StoredPromptLink,
  now: number,
): DaemonPromptLinkRecord {
  return {
    id: entry.id,
    text: entry.text,
    ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    createdAt: entry.createdAt,
    ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
    ...(entry.maxUses !== undefined ? { maxUses: entry.maxUses } : {}),
    ...(entry.revokedAt !== undefined ? { revokedAt: entry.revokedAt } : {}),
    createdBy: { ...entry.createdBy },
    status: deriveStatus(entry, now),
    usageStage: deriveUsageStage(entry),
    openCount: entry.openCount,
    applyCount: entry.applyCount,
    dismissCount: entry.dismissCount,
    sentCount: entry.sentCount,
    ...(entry.lastEventAt !== undefined
      ? { lastEventAt: entry.lastEventAt }
      : {}),
    events: entry.events.map((event) => ({
      ...event,
      actor: { ...event.actor },
    })),
  };
}

function toRecipientView(
  entry: StoredPromptLink,
): DaemonPromptLinkRecipientView {
  return {
    id: entry.id,
    text: entry.text,
    ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    createdAt: entry.createdAt,
    ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
    ...(entry.maxUses !== undefined ? { maxUses: entry.maxUses } : {}),
    sentCount: entry.sentCount,
    createdBy: { ...entry.createdBy },
  };
}

export type PromptLinkEventFailureCode =
  | PromptLinkLookupFailureCode
  | 'prompt_link_scope_mismatch';

const VALID_STORED_EVENT_KINDS = new Set([
  'opened',
  'applied',
  'dismissed',
  'sent',
]);

function isStoredEvent(value: unknown): value is DaemonPromptLinkEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const raw = value as Record<string, unknown>;
  return (
    typeof raw['kind'] === 'string' &&
    VALID_STORED_EVENT_KINDS.has(raw['kind']) &&
    typeof raw['at'] === 'number' &&
    Number.isFinite(raw['at']) &&
    isActor(raw['actor'])
  );
}

function isActor(value: unknown): value is DaemonPromptLinkActor {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const kind = (value as Record<string, unknown>)['kind'];
  return kind === 'oauth' || kind === 'local' || kind === 'bearer';
}

function isStoredEntry(value: unknown): value is StoredPromptLink {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const raw = value as Record<string, unknown>;
  return (
    isValidPromptLinkId(raw['id']) &&
    typeof raw['text'] === 'string' &&
    typeof raw['createdAt'] === 'number' &&
    isActor(raw['createdBy']) &&
    typeof raw['createdByKey'] === 'string' &&
    typeof raw['openCount'] === 'number' &&
    typeof raw['applyCount'] === 'number' &&
    typeof raw['dismissCount'] === 'number' &&
    typeof raw['sentCount'] === 'number' &&
    Array.isArray(raw['events']) &&
    raw['events'].every(isStoredEvent) &&
    (raw['sentPromptIds'] === undefined ||
      (Array.isArray(raw['sentPromptIds']) &&
        raw['sentPromptIds'].every((item) => typeof item === 'string')))
  );
}

function hydrateSentPromptIds(entry: StoredPromptLink): void {
  const seen = new Set<string>(entry.sentPromptIds ?? []);
  for (const event of entry.events) {
    if (event.kind === 'sent' && typeof event.promptId === 'string') {
      seen.add(event.promptId);
    }
  }
  if (seen.size > 0) {
    const ids = Array.from(seen);
    entry.sentPromptIds =
      ids.length > MAX_SENT_PROMPT_IDS_PER_LINK
        ? ids.slice(ids.length - MAX_SENT_PROMPT_IDS_PER_LINK)
        : ids;
  }
}

export interface PromptLinkStoreOptions {
  storagePath?: string;
  now?: () => number;
  onWarn?: (message: string, detail?: Record<string, unknown>) => void;
}

export function defaultPromptLinksStoragePath(): string {
  return path.join(getGlobalQwenDirLite(), 'serve', 'prompt-links.json');
}

export class PromptLinkStore {
  private readonly storagePath: string;
  private readonly now: () => number;
  private readonly onWarn?: (
    message: string,
    detail?: Record<string, unknown>,
  ) => void;
  private entries = new Map<string, StoredPromptLink>();
  private loaded = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: PromptLinkStoreOptions = {}) {
    this.storagePath = options.storagePath ?? defaultPromptLinksStoragePath();
    this.now = options.now ?? (() => Date.now());
    this.onWarn = options.onWarn;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await fs.readFile(this.storagePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed) ||
        (parsed as Record<string, unknown>)['schemaVersion'] !==
          SCHEMA_VERSION ||
        !Array.isArray((parsed as Record<string, unknown>)['links'])
      ) {
        this.onWarn?.('ignoring malformed prompt-links store file', {
          storagePath: this.storagePath,
        });
        return;
      }
      for (const item of (parsed as StoredPromptLinksFile).links) {
        if (isStoredEntry(item)) {
          hydrateSentPromptIds(item);
          this.entries.set(item.id, item);
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        this.onWarn?.('failed to load prompt-links store', {
          storagePath: this.storagePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async persist(): Promise<void> {
    const dir = path.dirname(this.storagePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const payload: StoredPromptLinksFile = {
      schemaVersion: SCHEMA_VERSION,
      links: Array.from(this.entries.values()),
    };
    const tmpPath = `${this.storagePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await fs.rename(tmpPath, this.storagePath);
    } catch (error) {
      await fs.unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  private makeRoomForCreate(now: number, creatingOwnerKey: string): void {
    const toDelete = new Set<string>();
    const byInactiveThenOldest = (a: StoredPromptLink, b: StoredPromptLink) => {
      const aInactive = deriveStatus(a, now) !== 'active' ? 0 : 1;
      const bInactive = deriveStatus(b, now) !== 'active' ? 0 : 1;
      if (aInactive !== bInactive) return aInactive - bInactive;
      return a.createdAt - b.createdAt;
    };

    const ownerEntries = Array.from(this.entries.values())
      .filter((entry) => entry.createdByKey === creatingOwnerKey)
      .sort(byInactiveThenOldest);
    const ownerExcess = ownerEntries.length - (MAX_STORED_LINKS_PER_OWNER - 1);
    for (let i = 0; i < ownerExcess; i += 1) {
      toDelete.add(ownerEntries[i].id);
    }

    const remainingAfterOwnerPrune = this.entries.size - toDelete.size;
    const globalExcess =
      remainingAfterOwnerPrune - (MAX_STORED_PROMPT_LINKS - 1);
    if (globalExcess > 0) {
      // Globally, evict inactive entries from any owner first, then older
      // active entries belonging to the creating owner — never evict another
      // owner's active link and never silently drop the new link.
      const globalCandidates = Array.from(this.entries.values())
        .filter(
          (entry) =>
            !toDelete.has(entry.id) &&
            (deriveStatus(entry, now) !== 'active' ||
              entry.createdByKey === creatingOwnerKey),
        )
        .sort(byInactiveThenOldest);
      if (globalCandidates.length < globalExcess) {
        throw new PromptLinkValidationError(
          'prompt_link_capacity_reached',
          'Prompt link storage capacity is reached; remove an existing prompt link first',
        );
      }
      for (let i = 0; i < globalExcess; i += 1) {
        toDelete.add(globalCandidates[i].id);
      }
    }

    for (const id of toDelete) {
      this.entries.delete(id);
    }
  }

  private pushEvent(
    entry: StoredPromptLink,
    event: DaemonPromptLinkEvent,
  ): void {
    entry.events.push(event);
    if (entry.events.length > MAX_EVENTS_PER_LINK) {
      entry.events.splice(0, entry.events.length - MAX_EVENTS_PER_LINK);
    }
    entry.lastEventAt = event.at;
  }

  async list(actor: DaemonPromptLinkActor): Promise<DaemonPromptLinkRecord[]> {
    return this.runSerialized(async () => {
      await this.ensureLoaded();
      const now = this.now();
      const ownerKey = promptLinkOwnerKey(actor);
      return Array.from(this.entries.values())
        .filter((entry) => entry.createdByKey === ownerKey)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((entry) => toRecord(entry, now));
    });
  }

  async create(
    input: DaemonCreatePromptLinkRequest,
    actor: DaemonPromptLinkActor,
  ): Promise<DaemonPromptLinkRecord> {
    return this.runSerialized(async () => {
      await this.ensureLoaded();
      const text = normalizePromptText(input.text);
      const workspaceId = normalizeOptionalScopeId(
        input.workspaceId,
        'workspaceId',
      );
      const sessionId = normalizeOptionalScopeId(input.sessionId, 'sessionId');

      let expiresInMs: number | undefined;
      if (input.expiresInMs === null) {
        expiresInMs = undefined;
      } else if (input.expiresInMs === undefined) {
        expiresInMs = DEFAULT_PROMPT_LINK_TTL_MS;
      } else if (
        typeof input.expiresInMs !== 'number' ||
        !Number.isFinite(input.expiresInMs) ||
        !Number.isInteger(input.expiresInMs) ||
        input.expiresInMs <= 0 ||
        input.expiresInMs > MAX_PROMPT_LINK_TTL_MS
      ) {
        throw new PromptLinkValidationError(
          'invalid_expires_in_ms',
          `\`expiresInMs\` must be an integer between 1 and ${MAX_PROMPT_LINK_TTL_MS}`,
        );
      } else {
        expiresInMs = input.expiresInMs;
      }

      let maxUses: number | undefined;
      if (input.maxUses === null || input.maxUses === undefined) {
        maxUses = undefined;
      } else if (
        typeof input.maxUses !== 'number' ||
        !Number.isFinite(input.maxUses) ||
        !Number.isInteger(input.maxUses) ||
        input.maxUses < 1 ||
        input.maxUses > MAX_PROMPT_LINK_USES
      ) {
        throw new PromptLinkValidationError(
          'invalid_max_uses',
          `\`maxUses\` must be an integer between 1 and ${MAX_PROMPT_LINK_USES}`,
        );
      } else {
        maxUses = input.maxUses;
      }

      const now = this.now();
      let id = randomBytes(16).toString('base64url');
      while (this.entries.has(id)) {
        id = randomBytes(16).toString('base64url');
      }

      const entry: StoredPromptLink = {
        id,
        text,
        ...(workspaceId ? { workspaceId } : {}),
        ...(sessionId ? { sessionId } : {}),
        createdAt: now,
        ...(expiresInMs !== undefined ? { expiresAt: now + expiresInMs } : {}),
        ...(maxUses !== undefined ? { maxUses } : {}),
        createdBy: { ...actor },
        createdByKey: promptLinkOwnerKey(actor),
        openCount: 0,
        applyCount: 0,
        dismissCount: 0,
        sentCount: 0,
        events: [],
      };

      this.makeRoomForCreate(now, entry.createdByKey);
      this.entries.set(id, entry);
      await this.persist();
      return toRecord(entry, now);
    });
  }

  async getForRecipient(id: string): Promise<PromptLinkLookupResult> {
    return this.runSerialized(async () => {
      await this.ensureLoaded();
      if (!isValidPromptLinkId(id)) {
        return { ok: false, code: 'prompt_link_not_found' };
      }
      const entry = this.entries.get(id);
      if (!entry) {
        return { ok: false, code: 'prompt_link_not_found' };
      }
      const status = deriveStatus(entry, this.now());
      if (status !== 'active') {
        return { ok: false, code: statusToFailureCode(status), status };
      }
      return { ok: true, link: toRecipientView(entry) };
    });
  }

  async recordClientEvent(
    id: string,
    input: DaemonPromptLinkEventRequest,
    actor: DaemonPromptLinkActor,
  ): Promise<
    | { ok: true }
    | {
        ok: false;
        code: PromptLinkEventFailureCode;
        status?: DaemonPromptLinkStatus;
      }
  > {
    return this.runSerialized(async () => {
      await this.ensureLoaded();
      if (!isValidPromptLinkId(id)) {
        return { ok: false, code: 'prompt_link_not_found' };
      }
      const entry = this.entries.get(id);
      if (!entry) {
        return { ok: false, code: 'prompt_link_not_found' };
      }
      const now = this.now();
      const status = deriveStatus(entry, now);
      if (
        status !== 'active' &&
        !(input.kind === 'dismissed' && status === 'exhausted')
      ) {
        return { ok: false, code: statusToFailureCode(status), status };
      }
      const sessionId = normalizeOptionalScopeId(input.sessionId, 'sessionId');
      const workspaceId = normalizeOptionalScopeId(
        input.workspaceId,
        'workspaceId',
      );
      if (
        (entry.workspaceId && workspaceId !== entry.workspaceId) ||
        (entry.sessionId && sessionId !== entry.sessionId)
      ) {
        return { ok: false, code: 'prompt_link_scope_mismatch' };
      }
      if (input.kind === 'opened') entry.openCount += 1;
      else if (input.kind === 'applied') entry.applyCount += 1;
      else entry.dismissCount += 1;
      this.pushEvent(entry, {
        kind: input.kind,
        at: now,
        actor: { ...actor },
        ...(sessionId ? { sessionId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
      });
      await this.persist();
      return { ok: true };
    });
  }

  async recordSent(input: {
    id: string;
    actor: DaemonPromptLinkActor;
    sessionId: string;
    workspaceId?: string;
    workspaceCwd?: string;
    promptId?: string;
    edited?: boolean;
  }): Promise<boolean> {
    return this.runSerialized(async () => {
      await this.ensureLoaded();
      if (!isValidPromptLinkId(input.id)) return false;
      const entry = this.entries.get(input.id);
      if (!entry) return false;
      if (
        input.promptId &&
        (entry.sentPromptIds?.includes(input.promptId) ||
          entry.events.some(
            (event) =>
              event.kind === 'sent' && event.promptId === input.promptId,
          ))
      ) {
        return true;
      }
      const now = this.now();
      if (deriveStatus(entry, now) !== 'active') return false;
      if (
        (entry.workspaceId && input.workspaceId !== entry.workspaceId) ||
        (entry.sessionId && input.sessionId !== entry.sessionId)
      ) {
        return false;
      }
      entry.sentCount += 1;
      if (input.promptId) {
        entry.sentPromptIds ??= [];
        entry.sentPromptIds.push(input.promptId);
        if (entry.sentPromptIds.length > MAX_SENT_PROMPT_IDS_PER_LINK) {
          entry.sentPromptIds.splice(
            0,
            entry.sentPromptIds.length - MAX_SENT_PROMPT_IDS_PER_LINK,
          );
        }
      }
      this.pushEvent(entry, {
        kind: 'sent',
        at: now,
        actor: { ...input.actor },
        sessionId: input.sessionId,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.workspaceCwd ? { workspaceCwd: input.workspaceCwd } : {}),
        ...(input.promptId ? { promptId: input.promptId } : {}),
        ...(input.edited !== undefined ? { edited: input.edited } : {}),
      });
      await this.persist();
      return true;
    });
  }

  async revoke(
    id: string,
    actor: DaemonPromptLinkActor,
  ): Promise<
    | { ok: true; link: DaemonPromptLinkRecord }
    | { ok: false; code: PromptLinkMutationFailureCode }
  > {
    return this.runSerialized(async () => {
      await this.ensureLoaded();
      if (!isValidPromptLinkId(id)) {
        return { ok: false, code: 'prompt_link_not_found' };
      }
      const entry = this.entries.get(id);
      if (!entry) {
        return { ok: false, code: 'prompt_link_not_found' };
      }
      if (entry.createdByKey !== promptLinkOwnerKey(actor)) {
        return { ok: false, code: 'prompt_link_forbidden' };
      }
      const now = this.now();
      if (entry.revokedAt === undefined) {
        entry.revokedAt = now;
        await this.persist();
      }
      return { ok: true, link: toRecord(entry, now) };
    });
  }

  async remove(
    id: string,
    actor: DaemonPromptLinkActor,
  ): Promise<
    { ok: true } | { ok: false; code: PromptLinkMutationFailureCode }
  > {
    return this.runSerialized(async () => {
      await this.ensureLoaded();
      if (!isValidPromptLinkId(id)) {
        return { ok: false, code: 'prompt_link_not_found' };
      }
      const entry = this.entries.get(id);
      if (!entry) {
        return { ok: false, code: 'prompt_link_not_found' };
      }
      if (entry.createdByKey !== promptLinkOwnerKey(actor)) {
        return { ok: false, code: 'prompt_link_forbidden' };
      }
      this.entries.delete(id);
      await this.persist();
      return { ok: true };
    });
  }
}
