/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  INBOX_AGENT_EVENT_KINDS,
  INBOX_AGENT_PR_SIGNALS,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { z } from 'zod';

export const INBOX_EXPERIENCE_EVENT_KINDS = INBOX_AGENT_EVENT_KINDS;
export const INBOX_EXPERIENCE_PR_SIGNALS = INBOX_AGENT_PR_SIGNALS;

export const INBOX_EXPERIENCE_STATUSES = [
  'active',
  'stale',
  'disabled',
] as const;

export const MAX_EXPERIENCE_TITLE_BYTES = 256;
export const MAX_EXPERIENCE_GUIDANCE_BYTES = 4096;
export const MAX_EXPERIENCE_EVIDENCE_IDS = 200;
export const MAX_EXPERIENCE_ENTRIES = 1000;

const MAX_IDENTIFIER_LENGTH = 512;
const MAX_RAW_TEXT_CHARS = 16_384;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const CONTROL_CHAR_GLOBAL_RE = /\p{Cc}/gu;
const WHITESPACE_RE = /\s+/g;

export type InboxExperienceEventKind =
  (typeof INBOX_EXPERIENCE_EVENT_KINDS)[number];
export type InboxExperiencePrSignal =
  (typeof INBOX_EXPERIENCE_PR_SIGNALS)[number];
export type InboxExperienceStatus = (typeof INBOX_EXPERIENCE_STATUSES)[number];

export function sanitizeExperienceText(raw: string): string {
  return raw
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

function dedupePreserveOrder<T>(items: readonly T[]): T[] {
  return Array.from(new Set(items));
}

const identifierSchema = z
  .string()
  .min(1)
  .max(MAX_IDENTIFIER_LENGTH)
  .refine((value) => value === value.trim() && !CONTROL_CHAR_RE.test(value));

const experienceIdSchema = identifierSchema.refine(
  (value) => value !== '.' && value !== '..' && !/\p{Cs}/u.test(value),
);

const timestampSchema = z.int().nonnegative();

export const inboxExperienceEventKindSchema = z.enum(
  INBOX_EXPERIENCE_EVENT_KINDS,
);
export const inboxExperiencePrSignalSchema = z.enum(
  INBOX_EXPERIENCE_PR_SIGNALS,
);
export const inboxExperienceStatusSchema = z.enum(INBOX_EXPERIENCE_STATUSES);

function boundedSanitizedText(maxBytes: number) {
  return z
    .string()
    .max(MAX_RAW_TEXT_CHARS)
    .transform(sanitizeExperienceText)
    .refine(
      (value) =>
        value.length > 0 && Buffer.byteLength(value, 'utf8') <= maxBytes,
    );
}

function storedText(maxBytes: number) {
  return z
    .string()
    .min(1)
    .refine(
      (value) =>
        value === value.trim() &&
        !CONTROL_CHAR_RE.test(value) &&
        Buffer.byteLength(value, 'utf8') <= maxBytes,
    );
}

export const inboxExperienceUpsertSchema = z
  .strictObject({
    id: experienceIdSchema.optional(),
    workspaceId: identifierSchema,
    eventKinds: z
      .array(inboxExperienceEventKindSchema)
      .min(1)
      .transform(dedupePreserveOrder),
    prSignals: z
      .array(inboxExperiencePrSignalSchema)
      .min(1)
      .transform(dedupePreserveOrder)
      .optional(),
    title: boundedSanitizedText(MAX_EXPERIENCE_TITLE_BYTES),
    guidance: boundedSanitizedText(MAX_EXPERIENCE_GUIDANCE_BYTES),
    evidenceEpisodeIds: z
      .array(identifierSchema)
      .min(1)
      .max(MAX_EXPERIENCE_EVIDENCE_IDS)
      .transform(dedupePreserveOrder),
    status: inboxExperienceStatusSchema.optional(),
  })
  .refine(
    (entry) => !entry.prSignals || entry.eventKinds.includes('pr_attention'),
    'prSignals requires pr_attention in eventKinds',
  );

const storedExperienceEntrySchema = z
  .strictObject({
    id: experienceIdSchema,
    workspaceId: identifierSchema,
    eventKinds: z
      .array(inboxExperienceEventKindSchema)
      .min(1)
      .refine((values) => new Set(values).size === values.length),
    prSignals: z
      .array(inboxExperiencePrSignalSchema)
      .min(1)
      .refine((values) => new Set(values).size === values.length)
      .optional(),
    title: storedText(MAX_EXPERIENCE_TITLE_BYTES),
    guidance: storedText(MAX_EXPERIENCE_GUIDANCE_BYTES),
    evidenceEpisodeIds: z
      .array(identifierSchema)
      .min(1)
      .max(MAX_EXPERIENCE_EVIDENCE_IDS)
      .refine((values) => new Set(values).size === values.length),
    status: inboxExperienceStatusSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .refine((entry) => entry.updatedAt >= entry.createdAt)
  .refine(
    (entry) => !entry.prSignals || entry.eventKinds.includes('pr_attention'),
  );

export const inboxExperienceFilterSchema = z.strictObject({
  workspaceId: identifierSchema.optional(),
  status: inboxExperienceStatusSchema.optional(),
});

export type InboxExperienceUpsertInput = z.input<
  typeof inboxExperienceUpsertSchema
>;
export type InboxExperienceFilter = z.input<typeof inboxExperienceFilterSchema>;
export type InboxExperienceEntry = z.infer<typeof storedExperienceEntrySchema>;

export class ExperienceStoreError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 503,
    message: string,
  ) {
    super(message);
  }
}

export interface InboxExperienceStoreDeps {
  file: string;
  isWorkspaceAuthorized: (workspaceId: string) => boolean;
  now?: () => number;
}

function assertPrivateRegularFile(filePath: string): boolean {
  try {
    const fileStat = lstatSync(filePath);
    if (
      !fileStat.isFile() ||
      fileStat.nlink !== 1 ||
      (process.getuid &&
        (fileStat.uid !== process.getuid() || (fileStat.mode & 0o077) !== 0))
    ) {
      throw new Error('Unsafe inbox experience store');
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function compareEntries(
  left: InboxExperienceEntry,
  right: InboxExperienceEntry,
): number {
  return (
    right.updatedAt - left.updatedAt ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

export function createInboxExperienceStore(deps: InboxExperienceStoreDeps) {
  const rows = new Map<string, InboxExperienceEntry>();
  const getNow = deps.now ?? Date.now;

  if (assertPrivateRegularFile(deps.file)) {
    const parsed = z
      .array(storedExperienceEntrySchema)
      .max(MAX_EXPERIENCE_ENTRIES)
      .parse(JSON.parse(readFileSync(deps.file, 'utf8')));
    for (const item of parsed) {
      if (rows.has(item.id)) {
        throw new Error('Duplicate inbox experience entry id');
      }
      rows.set(item.id, item);
    }
  }

  function persist(next: Map<string, InboxExperienceEntry>): void {
    mkdirSync(dirname(deps.file), { recursive: true, mode: 0o700 });
    assertPrivateRegularFile(deps.file);
    const tmp = `${deps.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify([...next.values()]), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      renameSync(tmp, deps.file);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  function requireAuthorizedWorkspace(workspaceId: string): void {
    if (!deps.isWorkspaceAuthorized(workspaceId)) {
      throw new ExperienceStoreError(403, 'Workspace not authorized');
    }
  }

  function requireVisibleEntry(rawId: string): InboxExperienceEntry {
    const parsedId = experienceIdSchema.safeParse(rawId);
    if (!parsedId.success) {
      throw new ExperienceStoreError(400, 'Invalid experience id');
    }
    const found = rows.get(parsedId.data);
    if (!found || !deps.isWorkspaceAuthorized(found.workspaceId)) {
      throw new ExperienceStoreError(404, 'Inbox experience not found');
    }
    return found;
  }

  return {
    list(filter: unknown = {}): InboxExperienceEntry[] {
      const parsed = inboxExperienceFilterSchema.safeParse(filter);
      if (!parsed.success) {
        throw new ExperienceStoreError(400, 'Invalid experience filter');
      }
      const { workspaceId, status } = parsed.data;
      if (workspaceId !== undefined) {
        requireAuthorizedWorkspace(workspaceId);
      }
      const authorization = new Map<string, boolean>();
      const isAuthorized = (id: string) => {
        let allowed = authorization.get(id);
        if (allowed === undefined) {
          allowed = deps.isWorkspaceAuthorized(id);
          authorization.set(id, allowed);
        }
        return allowed;
      };
      const result: InboxExperienceEntry[] = [];
      for (const row of rows.values()) {
        if (workspaceId !== undefined && row.workspaceId !== workspaceId) {
          continue;
        }
        if (status !== undefined && row.status !== status) {
          continue;
        }
        if (workspaceId === undefined && !isAuthorized(row.workspaceId)) {
          continue;
        }
        result.push(structuredClone(row));
      }
      return result.sort(compareEntries);
    },

    listForWorkspace(workspaceId: string): InboxExperienceEntry[] {
      const parsedId = identifierSchema.safeParse(workspaceId);
      if (!parsedId.success || !deps.isWorkspaceAuthorized(parsedId.data)) {
        return [];
      }
      const result: InboxExperienceEntry[] = [];
      for (const row of rows.values()) {
        if (row.workspaceId === parsedId.data) {
          result.push(structuredClone(row));
        }
      }
      return result.sort(compareEntries);
    },

    get(id: string): InboxExperienceEntry {
      return structuredClone(requireVisibleEntry(id));
    },

    upsert(input: unknown): InboxExperienceEntry {
      const parsed = inboxExperienceUpsertSchema.safeParse(input);
      if (!parsed.success) {
        throw new ExperienceStoreError(400, 'Invalid experience entry');
      }
      const data = parsed.data;
      requireAuthorizedWorkspace(data.workspaceId);

      const existing = data.id !== undefined ? rows.get(data.id) : undefined;
      if (existing) {
        if (!deps.isWorkspaceAuthorized(existing.workspaceId)) {
          throw new ExperienceStoreError(404, 'Inbox experience not found');
        }
        if (existing.workspaceId !== data.workspaceId) {
          throw new ExperienceStoreError(
            403,
            'Cannot move experience across workspaces',
          );
        }
      } else if (rows.size >= MAX_EXPERIENCE_ENTRIES) {
        throw new ExperienceStoreError(400, 'Experience entry limit reached');
      }

      const now = getNow();
      const entry: InboxExperienceEntry = storedExperienceEntrySchema.parse({
        id: existing ? existing.id : (data.id ?? randomUUID()),
        workspaceId: data.workspaceId,
        eventKinds: data.eventKinds,
        ...(data.prSignals !== undefined ? { prSignals: data.prSignals } : {}),
        title: data.title,
        guidance: data.guidance,
        evidenceEpisodeIds: data.evidenceEpisodeIds,
        status: data.status ?? existing?.status ?? 'active',
        createdAt: existing ? existing.createdAt : now,
        updatedAt: existing ? Math.max(existing.updatedAt, now) : now,
      });

      const next = new Map(rows).set(entry.id, entry);
      persist(next);
      rows.set(entry.id, entry);
      return structuredClone(entry);
    },

    setStatus(id: string, status: unknown): InboxExperienceEntry {
      const parsedStatus = inboxExperienceStatusSchema.safeParse(status);
      if (!parsedStatus.success) {
        throw new ExperienceStoreError(400, 'Invalid experience status');
      }
      const existing = requireVisibleEntry(id);
      const now = getNow();
      const updated: InboxExperienceEntry = storedExperienceEntrySchema.parse({
        ...existing,
        status: parsedStatus.data,
        updatedAt: Math.max(existing.updatedAt, now),
      });
      const next = new Map(rows).set(updated.id, updated);
      persist(next);
      rows.set(updated.id, updated);
      return structuredClone(updated);
    },

    delete(id: string): { deleted: true } {
      const existing = requireVisibleEntry(id);
      const next = new Map(rows);
      next.delete(existing.id);
      persist(next);
      rows.delete(existing.id);
      return { deleted: true };
    },
  };
}

export type InboxExperienceStore = ReturnType<
  typeof createInboxExperienceStore
>;
