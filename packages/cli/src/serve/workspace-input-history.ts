/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { atomicWriteFile } from '@qwen-code/qwen-code-core/atomicFileWrite';
import { parseAsyncUserReply } from '@qwen-code/qwen-code-core/utils/async-user-reply.js';
import {
  MAX_INPUT_HISTORY_ENTRIES,
  MAX_INPUT_HISTORY_ENTRY_CHARS,
  normalizeInputHistoryItems,
  pruneInputHistoryItems,
  type InputHistoryItem,
} from '@qwen-code/qwen-code-core/utils/input-history.js';
import {
  appendShellHistoryFile,
  readShellHistoryFile,
} from '@qwen-code/serve/support/utils/shell-history-file.js';

export type WorkspaceInputHistoryKind = 'prompt' | 'shell';

export const MAX_WORKSPACE_INPUT_HISTORY_ENTRIES = MAX_INPUT_HISTORY_ENTRIES;
export const MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS =
  MAX_INPUT_HISTORY_ENTRY_CHARS;

const PROMPT_HISTORY_FILENAME = 'input_history.json';
const PROMPT_HISTORY_FILE_VERSION = 2;
// Two legs of a single slash-command send (`session` prompt admission and
// `client` POST /workspace/input-history) normally land milliseconds apart.
// Pairing is time-windowed rather than submission-ID-keyed to keep the route
// contract minimal; if those two legs arrive >5 s apart (e.g. slow mobile
// POST), the token expires and both legs increment once.
const CLIENT_ECHO_DEDUPE_WINDOW_MS = 5_000;

export type WorkspaceInputHistoryAppendSource = 'session' | 'client';

export interface WorkspaceInputHistorySnapshot {
  kind: WorkspaceInputHistoryKind;
  entries: string[];
  items?: InputHistoryItem[];
  revision: string;
}

interface PersistedPromptHistoryV2 {
  version: typeof PROMPT_HISTORY_FILE_VERSION;
  items: InputHistoryItem[];
}

const writeQueueByPath = new Map<string, Promise<unknown>>();
const pendingEchoByPath = new Map<
  string,
  Map<string, Array<{ source: WorkspaceInputHistoryAppendSource; at: number }>>
>();

function pruneExpiredEchoes(
  byText: Map<
    string,
    Array<{ source: WorkspaceInputHistoryAppendSource; at: number }>
  >,
  now: number,
): void {
  for (const [text, entries] of byText) {
    const active = entries.filter(
      (entry) =>
        now - entry.at >= 0 && now - entry.at <= CLIENT_ECHO_DEDUPE_WINDOW_MS,
    );
    if (active.length === 0) {
      byText.delete(text);
    } else if (active.length !== entries.length) {
      byText.set(text, active);
    }
  }
}

// Echo tokens are only useful for a few seconds, but an idle workspace never
// calls back in to prune its own entry. Sweep every path so prompt text is not
// retained for the lifetime of the daemon.
function sweepExpiredEchoes(now: number): void {
  for (const [filePath, byText] of pendingEchoByPath) {
    pruneExpiredEchoes(byText, now);
    if (byText.size === 0) pendingEchoByPath.delete(filePath);
  }
}

function recordCrossSourceEcho(
  filePath: string,
  text: string,
  source: WorkspaceInputHistoryAppendSource,
  now: number,
): void {
  sweepExpiredEchoes(now);
  let byText = pendingEchoByPath.get(filePath);
  if (!byText) {
    byText = new Map();
    pendingEchoByPath.set(filePath, byText);
  }
  const existing = byText.get(text) ?? [];
  existing.push({ source, at: now });
  byText.set(text, existing);
}

function consumeCrossSourceEcho(
  filePath: string,
  text: string,
  source: WorkspaceInputHistoryAppendSource,
  now: number,
): boolean {
  sweepExpiredEchoes(now);
  const byText = pendingEchoByPath.get(filePath);
  if (!byText) return false;
  const entries = byText.get(text);
  if (!entries || entries.length === 0) {
    if (byText.size === 0) pendingEchoByPath.delete(filePath);
    return false;
  }
  const oppositeSource: WorkspaceInputHistoryAppendSource =
    source === 'session' ? 'client' : 'session';
  const matchIndex = entries.findIndex(
    (entry) => entry.source === oppositeSource,
  );
  if (matchIndex === -1) return false;
  entries.splice(matchIndex, 1);
  if (entries.length === 0) byText.delete(text);
  if (byText.size === 0) pendingEchoByPath.delete(filePath);
  return true;
}

/**
 * Number of workspace history files still holding cross-source echo tokens.
 * Expired tokens must not survive an idle workspace, so this stays bounded by
 * recent activity rather than by every workspace the daemon ever served.
 */
export function getPendingInputHistoryEchoPathCountForTesting(): number {
  return pendingEchoByPath.size;
}

export function resetPendingInputHistoryEchoesForTesting(): void {
  pendingEchoByPath.clear();
}

export function isWorkspaceInputHistoryKind(
  value: unknown,
): value is WorkspaceInputHistoryKind {
  return value === 'prompt' || value === 'shell';
}

export function getWorkspaceInputHistoryFilePath(
  workspaceCwd: string,
  kind: WorkspaceInputHistoryKind,
): string {
  const storage = new Storage(workspaceCwd);
  if (kind === 'shell') {
    return storage.getHistoryFilePath();
  }
  return path.join(storage.getProjectTempDir(), PROMPT_HISTORY_FILENAME);
}

function computeRevision(payload: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')
    .slice(0, 16);
}

function buildPromptSnapshot(
  items: InputHistoryItem[],
): WorkspaceInputHistorySnapshot {
  return {
    kind: 'prompt',
    entries: items.map((item) => item.text),
    items,
    revision: computeRevision(items),
  };
}

function isPersistedPromptItemShape(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  if (typeof record['text'] !== 'string') return false;
  if (
    record['count'] !== undefined &&
    (typeof record['count'] !== 'number' ||
      !Number.isInteger(record['count']) ||
      record['count'] < 1)
  ) {
    return false;
  }
  if (
    record['lastUsedAt'] !== undefined &&
    (typeof record['lastUsedAt'] !== 'number' ||
      !Number.isFinite(record['lastUsedAt']) ||
      record['lastUsedAt'] < 0)
  ) {
    return false;
  }
  if (record['pinned'] !== undefined && typeof record['pinned'] !== 'boolean') {
    return false;
  }
  if (
    record['pinnedAt'] !== undefined &&
    (typeof record['pinnedAt'] !== 'number' ||
      !Number.isFinite(record['pinnedAt']) ||
      record['pinnedAt'] < 0)
  ) {
    return false;
  }
  return true;
}

async function readPromptItemsOldestFirst(
  filePath: string,
  now: number,
): Promise<{ items: InputHistoryItem[]; fileExists: boolean }> {
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return { items: [], fileExists: false };
    }
    throw error;
  }

  const parsed = JSON.parse(content) as unknown;
  if (Array.isArray(parsed)) {
    if (!parsed.every((entry) => typeof entry === 'string')) {
      throw new Error(`Invalid workspace input history file: ${filePath}`);
    }
    return {
      items: normalizeInputHistoryItems(
        parsed,
        now,
        MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
      ),
      fileExists: true,
    };
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const candidate = parsed as Record<string, unknown>;
    if (
      candidate['version'] === PROMPT_HISTORY_FILE_VERSION &&
      Array.isArray(candidate['items']) &&
      candidate['items'].every(isPersistedPromptItemShape)
    ) {
      return {
        items: normalizeInputHistoryItems(
          candidate['items'],
          now,
          MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
        ),
        fileExists: true,
      };
    }
  }

  throw new Error(`Invalid workspace input history file: ${filePath}`);
}

async function readShellEntriesOldestFirst(
  filePath: string,
): Promise<{ entries: string[]; fileExists: boolean }> {
  try {
    await fs.access(filePath);
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return { entries: [], fileExists: false };
    }
    throw error;
  }
  return { entries: await readShellHistoryFile(filePath), fileExists: true };
}

async function writeAtomicPromptJson(
  filePath: string,
  items: InputHistoryItem[],
): Promise<void> {
  const payload: PersistedPromptHistoryV2 = {
    version: PROMPT_HISTORY_FILE_VERSION,
    items,
  };
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await atomicWriteFile(filePath, JSON.stringify(payload, null, 2), {
    mode: 0o600,
    forceMode: true,
  });
}

function serializeByPath<T>(
  filePath: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = writeQueueByPath.get(filePath) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  writeQueueByPath.set(filePath, next);
  void next.then(
    () => {
      if (writeQueueByPath.get(filePath) === next) {
        writeQueueByPath.delete(filePath);
      }
    },
    () => {
      if (writeQueueByPath.get(filePath) === next) {
        writeQueueByPath.delete(filePath);
      }
    },
  );
  return next;
}

export async function readWorkspaceInputHistory(
  workspaceCwd: string,
  kind: WorkspaceInputHistoryKind,
  limit?: number,
  waitForPendingWrite = false,
): Promise<WorkspaceInputHistorySnapshot> {
  const effectiveLimit =
    limit === undefined
      ? undefined
      : Math.max(
          1,
          Math.min(MAX_WORKSPACE_INPUT_HISTORY_ENTRIES, Math.floor(limit)),
        );
  const filePath = getWorkspaceInputHistoryFilePath(workspaceCwd, kind);
  if (waitForPendingWrite) {
    const pendingWrite = writeQueueByPath.get(filePath);
    await pendingWrite?.catch(() => {});
  }
  if (kind === 'shell') {
    const { entries } = await readShellEntriesOldestFirst(filePath);
    const maxEntries = effectiveLimit ?? MAX_WORKSPACE_INPUT_HISTORY_ENTRIES;
    const bounded =
      entries.length > maxEntries
        ? entries.slice(entries.length - maxEntries)
        : entries;
    return {
      kind,
      entries: bounded,
      revision: computeRevision(bounded),
    };
  }

  const { items } = await readPromptItemsOldestFirst(filePath, Date.now());
  const boundedItems =
    effectiveLimit !== undefined && items.length > effectiveLimit
      ? items.slice(items.length - effectiveLimit)
      : items;
  return buildPromptSnapshot(boundedItems);
}

export async function appendWorkspaceInputHistory(
  workspaceCwd: string,
  kind: WorkspaceInputHistoryKind,
  rawEntry: string,
  now = Date.now(),
  source: WorkspaceInputHistoryAppendSource = 'session',
  recordUsage = true,
): Promise<WorkspaceInputHistorySnapshot | null> {
  const trimmed = rawEntry.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS ||
    (kind === 'prompt' && source === 'session' && parseAsyncUserReply(trimmed))
  ) {
    return null;
  }

  const filePath = getWorkspaceInputHistoryFilePath(workspaceCwd, kind);
  return serializeByPath(filePath, async () => {
    if (kind === 'shell') {
      const entries = await appendShellHistoryFile(filePath, trimmed);
      return { kind, entries, revision: computeRevision(entries) };
    }
    const { items } = await readPromptItemsOldestFirst(filePath, now);
    if (recordUsage && consumeCrossSourceEcho(filePath, trimmed, source, now)) {
      // Consume a matching opposite-source echo (`session` <-> `client`) so
      // slash commands sent to the daemon are counted once regardless of
      // whether `/workspace/input-history` or `/session/:id/prompt` lands first.
      return buildPromptSnapshot(items);
    }
    const existing = items.find((item) => item.text === trimmed);
    const nextItems = items.filter((item) => item.text !== trimmed);
    const updated: InputHistoryItem = existing
      ? recordUsage
        ? {
            text: trimmed,
            // An entry that has never been submitted carries `lastUsedAt === 0`
            // whether it was seeded by pinning an unstored prompt or by a
            // `recordUsage: false` draft preservation; its first genuine
            // submission counts as 1, not 2.
            count:
              existing.lastUsedAt === 0 && existing.count <= 1
                ? 1
                : existing.count + 1,
            lastUsedAt: now,
            ...(existing.pinned ? { pinned: true } : {}),
            ...(existing.pinned && existing.pinnedAt !== undefined
              ? { pinnedAt: existing.pinnedAt }
              : {}),
          }
        : {
            text: trimmed,
            count: existing.count,
            lastUsedAt: existing.lastUsedAt,
            ...(existing.pinned ? { pinned: true } : {}),
            ...(existing.pinned && existing.pinnedAt !== undefined
              ? { pinnedAt: existing.pinnedAt }
              : {}),
          }
      : {
          text: trimmed,
          count: 1,
          lastUsedAt: recordUsage ? now : 0,
        };
    nextItems.push(updated);
    const bounded = pruneInputHistoryItems(
      nextItems,
      now,
      MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
    );
    await writeAtomicPromptJson(filePath, bounded);
    if (recordUsage) {
      recordCrossSourceEcho(filePath, trimmed, source, now);
    }
    return buildPromptSnapshot(bounded);
  });
}

export async function setWorkspaceInputHistoryPinned(
  workspaceCwd: string,
  rawEntry: string,
  pinned: boolean,
  now = Date.now(),
): Promise<WorkspaceInputHistorySnapshot | null> {
  const trimmed = rawEntry.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS
  ) {
    return null;
  }

  const filePath = getWorkspaceInputHistoryFilePath(workspaceCwd, 'prompt');
  return serializeByPath(filePath, async () => {
    const { items, fileExists } = await readPromptItemsOldestFirst(
      filePath,
      now,
    );
    const index = items.findIndex((item) => item.text === trimmed);
    if (!pinned) {
      if (!fileExists || index === -1 || items[index]!.pinned !== true) {
        return buildPromptSnapshot(items);
      }
      const existing = items[index]!;
      const nextItems = items.slice();
      // Demoting never reorders the array: the entry was already there, so its
      // position is exactly the one the merge base reported. Re-sorting here
      // would move a never-stamped entry off the newest tail to the oldest
      // slot, where `ArrowUp` recalls it last and the cap prune drops it first.
      // Only the pin path may place a text that was absent.
      nextItems[index] = {
        text: existing.text,
        count: existing.count,
        lastUsedAt: existing.lastUsedAt,
      };
      const bounded = pruneInputHistoryItems(
        nextItems,
        now,
        MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
        undefined,
        undefined,
        trimmed,
      );
      await writeAtomicPromptJson(filePath, bounded);
      return buildPromptSnapshot(bounded);
    }

    const nextItems = items.slice();
    if (index !== -1) {
      const existing = nextItems[index]!;
      nextItems[index] = {
        text: existing.text,
        count: existing.count,
        lastUsedAt: existing.lastUsedAt,
        pinned: true,
        pinnedAt: now,
      };
    } else {
      const seeded: InputHistoryItem = {
        text: trimmed,
        count: 1,
        lastUsedAt: 0,
        pinned: true,
        pinnedAt: now,
      };
      // A text pinned while absent has no recency of its own, so it belongs at
      // the oldest end, not the newest tail: appending it there would make an
      // unsubmitted prompt the first `ArrowUp` recall, and demoting it later
      // could not undo that without reordering the rest.
      let insertAt = nextItems.findIndex(
        (item) => item.lastUsedAt >= seeded.lastUsedAt,
      );
      if (insertAt === -1) insertAt = nextItems.length;
      nextItems.splice(insertAt, 0, seeded);
    }
    const bounded = pruneInputHistoryItems(
      nextItems,
      now,
      MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
    );
    await writeAtomicPromptJson(filePath, bounded);
    return buildPromptSnapshot(bounded);
  });
}

export async function deleteWorkspaceInputHistoryEntry(
  workspaceCwd: string,
  rawEntry: string,
  now = Date.now(),
): Promise<WorkspaceInputHistorySnapshot | null> {
  const trimmed = rawEntry.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS
  ) {
    return null;
  }

  const filePath = getWorkspaceInputHistoryFilePath(workspaceCwd, 'prompt');
  return serializeByPath(filePath, async () => {
    const { items, fileExists } = await readPromptItemsOldestFirst(
      filePath,
      now,
    );
    if (!fileExists) {
      return buildPromptSnapshot(items);
    }
    const nextItems = items.filter((item) => item.text !== trimmed);
    if (nextItems.length === items.length) {
      return buildPromptSnapshot(items);
    }
    // Keep any in-flight echo token intact so a trailing opposite-source leg
    // from the just-deleted send is absorbed rather than re-creating the entry.
    await writeAtomicPromptJson(filePath, nextItems);
    return buildPromptSnapshot(nextItems);
  });
}

export function extractPromptHistoryText(
  prompt: readonly unknown[],
  submittedPrompt?: string,
): string | undefined {
  if (typeof submittedPrompt === 'string') {
    const trimmedSubmitted = submittedPrompt.trim();
    if (trimmedSubmitted.length > 0) {
      return trimmedSubmitted;
    }
  }
  // Only a leading text block can be what the user typed. Later blocks can
  // carry @-imported file contents, so a non-text lead-in means there is no
  // user text to record. This is intentionally stricter than the first-text
  // read in session-prompt-admission.ts: history is shared across devices.
  const firstBlock = prompt[0];
  const text =
    firstBlock !== null &&
    typeof firstBlock === 'object' &&
    !Array.isArray(firstBlock) &&
    (firstBlock as Record<string, unknown>)['type'] === 'text' &&
    typeof (firstBlock as Record<string, unknown>)['text'] === 'string'
      ? ((firstBlock as Record<string, unknown>)['text'] as string).trim()
      : '';
  return text.length > 0 ? text : undefined;
}
