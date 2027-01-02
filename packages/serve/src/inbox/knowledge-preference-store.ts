/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, readSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { openSyncNoFollow } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import { z } from 'zod';
import {
  knowledgePreviewSchema,
  type InboxKnowledgeDraft,
} from './knowledge-capture.js';

export class InboxKnowledgePreferencesUnavailableError extends Error {
  constructor() {
    super('Inbox knowledge preferences unavailable');
    this.name = 'InboxKnowledgePreferencesUnavailableError';
  }
}

export type InboxKnowledgePreference = Pick<
  InboxKnowledgeDraft,
  'workspaceId' | 'eventKind' | 'prSignal'
> & {
  routine: NonNullable<InboxKnowledgeDraft['routine']>;
  preference: NonNullable<InboxKnowledgeDraft['preference']>;
};

const { workspaceId, eventKind, prSignal } = knowledgePreviewSchema.shape;
export const knowledgePreferenceSchema = z
  .strictObject({
    workspaceId,
    eventKind,
    prSignal,
    routine: z.enum(['development', 'maintenance']),
    preference: z.enum(['high_capability', 'flash', 'low_cost']),
  })
  .refine((row) => !row.prSignal || row.eventKind === 'pr_attention');

const maxBytes = 512 * 1024;
const snapshotSchema = z.strictObject({
  version: z.literal(1),
  revision: z.uuid(),
  items: z.array(knowledgePreferenceSchema).max(1000),
});

function key(row: InboxKnowledgePreference) {
  return JSON.stringify([
    row.workspaceId,
    row.eventKind,
    row.prSignal,
    row.routine,
  ]);
}

function readSnapshot(file: string) {
  let fd: number;
  try {
    fd = openSyncNoFollow(file, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { revision: 'empty', items: [] };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > maxBytes ||
      (process.platform !== 'win32' &&
        ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))
    )
      throw new Error('Unsafe knowledge snapshot');
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, stat.size, 0) !== stat.size)
      throw new Error('Incomplete knowledge snapshot');
    const snapshot = snapshotSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (new Set(snapshot.items.map(key)).size !== snapshot.items.length)
      throw new Error('Duplicate knowledge scope');
    return snapshot;
  } finally {
    closeSync(fd);
  }
}

export function createInboxKnowledgePreferenceStore({
  file,
  canAccess,
}: {
  file: string;
  canAccess: (workspaceId: string) => boolean;
}) {
  function read(id: string) {
    if (!canAccess(id)) throw new Error('Knowledge unavailable');
    return readSnapshot(file);
  }
  function list(id: string) {
    const { revision, items } = read(id);
    return { revision, items: items.filter((row) => row.workspaceId === id) };
  }
  function persist(items: InboxKnowledgePreference[]) {
    const payload = JSON.stringify(
      snapshotSchema.parse({ version: 1, revision: randomUUID(), items }),
    );
    if (Buffer.byteLength(payload) > maxBytes)
      throw new Error('Knowledge snapshot too large');
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(file, payload, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
  }
  return {
    list,
    listForWorkspace(id: string): InboxKnowledgePreference[] {
      return canAccess(id) ? list(id).items : [];
    },
    save(id: string, choices: InboxKnowledgePreference[], revision: string) {
      const current = read(id);
      if (current.revision !== revision || !choices.length) return false;
      const rows = new Map(current.items.map((row) => [key(row), row]));
      for (const choice of choices) {
        const existing = rows.get(key(choice));
        if (
          choice.workspaceId !== id ||
          (existing && existing.preference !== choice.preference)
        )
          return false;
        rows.set(key(choice), choice);
      }
      if (rows.size !== current.items.length) persist([...rows.values()]);
      return true;
    },
    revoke(item: InboxKnowledgePreference, revision: string) {
      const current = read(item.workspaceId);
      if (current.revision !== revision) return false;
      const remaining = current.items.filter(
        (row) => key(row) !== key(item) || row.preference !== item.preference,
      );
      if (remaining.length === current.items.length) return false;
      persist(remaining);
      return true;
    },
  };
}

export type InboxKnowledgePreferenceStore = ReturnType<
  typeof createInboxKnowledgePreferenceStore
>;
