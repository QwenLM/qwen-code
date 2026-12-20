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

type PathEchoMap = Map<
  string,
  Array<{ source: WorkspaceInputHistoryAppendSource; at: number }>
>;

const writeQueueByPath = new Map<string, Promise<unknown>>();
const writeQueueWorkspaceByPath = new Map<string, string>();
const pendingEchoByPath = new Map<string, PathEchoMap>();

type PromptMutationOp =
  | {
      kind: 'append';
      trimmed: string;
      now: number;
      source: WorkspaceInputHistoryAppendSource;
      recordUsage: boolean;
      resolve: (snapshot: WorkspaceInputHistorySnapshot) => void;
      reject: (err: unknown) => void;
    }
  | {
      kind: 'pin';
      trimmed: string;
      pinned: boolean;
      now: number;
      resolve: (snapshot: WorkspaceInputHistorySnapshot) => void;
      reject: (err: unknown) => void;
    }
  | {
      kind: 'delete';
      trimmed: string;
      now: number;
      resolve: (snapshot: WorkspaceInputHistorySnapshot) => void;
      reject: (err: unknown) => void;
    };

interface PromptFileState {
  readonly workspaceCwd: string;
  baseLoaded: boolean;
  baseReadyPromise: Promise<void>;
  diskItems: InputHistoryItem[];
  diskFileExists: boolean;
  inFlightOps: PromptMutationOp[];
  inFlightItems: InputHistoryItem[];
  inFlightFileExists: boolean;
  inFlightEchoes: PathEchoMap | undefined;
  queuedOps: PromptMutationOp[];
  loopPromise: Promise<void>;
}

const activePromptStates = new Map<string, PromptFileState>();

function pruneExpiredEchoes(byText: PathEchoMap, now: number): void {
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

function clonePathEchoMap(source: PathEchoMap | undefined): PathEchoMap {
  const cloned: PathEchoMap = new Map();
  if (!source) return cloned;
  for (const [text, entries] of source) {
    cloned.set(
      text,
      entries.map((entry) => ({ ...entry })),
    );
  }
  return cloned;
}

function recordEchoInMap(
  byText: PathEchoMap,
  text: string,
  source: WorkspaceInputHistoryAppendSource,
  now: number,
): void {
  pruneExpiredEchoes(byText, now);
  const existing = byText.get(text) ?? [];
  existing.push({ source, at: now });
  byText.set(text, existing);
}

function consumeEchoInMap(
  byText: PathEchoMap,
  text: string,
  source: WorkspaceInputHistoryAppendSource,
  now: number,
): boolean {
  pruneExpiredEchoes(byText, now);
  const entries = byText.get(text);
  if (!entries || entries.length === 0) {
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
  return true;
}

function commitPathEchoMap(
  filePath: string,
  workingEchoes: PathEchoMap,
  sweepNow: number | undefined,
): void {
  if (workingEchoes.size === 0) {
    pendingEchoByPath.delete(filePath);
  } else {
    pendingEchoByPath.set(filePath, workingEchoes);
  }
  if (sweepNow !== undefined) {
    sweepExpiredEchoes(sweepNow);
  }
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

export async function flushWorkspaceInputHistoryWritesForTesting(
  workspaceCwd?: string,
): Promise<void> {
  if (workspaceCwd !== undefined) {
    const targetWorkspace = path.resolve(workspaceCwd);
    while (true) {
      const pending: Array<Promise<unknown>> = [];
      for (const state of activePromptStates.values()) {
        if (state.workspaceCwd === targetWorkspace) {
          pending.push(state.loopPromise.catch(() => {}));
        }
      }
      for (const [filePath, pendingWrite] of writeQueueByPath.entries()) {
        if (writeQueueWorkspaceByPath.get(filePath) === targetWorkspace) {
          pending.push(pendingWrite.catch(() => {}));
        }
      }
      if (pending.length === 0) return;
      await Promise.all(pending);
    }
  }
  while (activePromptStates.size > 0 || writeQueueByPath.size > 0) {
    await Promise.all([
      ...[...activePromptStates.values()].map((state) =>
        state.loopPromise.catch(() => {}),
      ),
      ...[...writeQueueByPath.values()].map((pending) =>
        pending.catch(() => {}),
      ),
    ]);
  }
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
  items: readonly InputHistoryItem[],
): WorkspaceInputHistorySnapshot {
  const clonedItems = items.map((item) => ({ ...item }));
  return {
    kind: 'prompt',
    entries: clonedItems.map((item) => item.text),
    items: clonedItems,
    revision: computeRevision(clonedItems),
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
  // Preserve atomic temp+rename to prevent torn JSON while skipping per-prompt
  // fsync spikes on auxiliary input history.
  await atomicWriteFile(filePath, JSON.stringify(payload, null, 2), {
    mode: 0o600,
    forceMode: true,
    flush: false,
  });
}

function serializeByPath<T>(
  filePath: string,
  workspaceCwd: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = writeQueueByPath.get(filePath) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  writeQueueByPath.set(filePath, next);
  writeQueueWorkspaceByPath.set(filePath, path.resolve(workspaceCwd));
  const cleanup = () => {
    if (writeQueueByPath.get(filePath) === next) {
      writeQueueByPath.delete(filePath);
      writeQueueWorkspaceByPath.delete(filePath);
    }
  };
  void next.then(cleanup, cleanup);
  return next;
}

interface AppliedPromptOpResult {
  items: InputHistoryItem[];
  fileExists: boolean;
  changed: boolean;
  sweepNow?: number;
}

function applyPromptOp(
  items: InputHistoryItem[],
  fileExists: boolean,
  workingEchoes: PathEchoMap,
  op: PromptMutationOp,
): AppliedPromptOpResult {
  if (op.kind === 'append') {
    const { trimmed, now, source, recordUsage } = op;
    if (recordUsage && consumeEchoInMap(workingEchoes, trimmed, source, now)) {
      // Consume a matching opposite-source echo (`session` <-> `client`) so
      // slash commands sent to the daemon are counted once regardless of
      // whether `/workspace/input-history` or `/session/:id/prompt` lands first.
      return { items, fileExists, changed: false, sweepNow: now };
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
    if (recordUsage) {
      recordEchoInMap(workingEchoes, trimmed, source, now);
    }
    return {
      items: bounded,
      fileExists: true,
      changed: true,
      ...(recordUsage ? { sweepNow: now } : {}),
    };
  }

  if (op.kind === 'pin') {
    const { trimmed, pinned, now } = op;
    const index = items.findIndex((item) => item.text === trimmed);
    if (!pinned) {
      if (!fileExists || index === -1 || items[index]!.pinned !== true) {
        return { items, fileExists, changed: false };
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
      return { items: bounded, fileExists: true, changed: true };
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
    return { items: bounded, fileExists: true, changed: true };
  }

  const { trimmed } = op;
  if (!fileExists) {
    return { items, fileExists, changed: false };
  }
  const nextItems = items.filter((item) => item.text !== trimmed);
  if (nextItems.length === items.length) {
    return { items, fileExists, changed: false };
  }
  // Keep any in-flight echo token intact so a trailing opposite-source leg
  // from the just-deleted send is absorbed rather than re-creating the entry.
  return { items: nextItems, fileExists: true, changed: true };
}

function projectPromptItems(
  filePath: string,
  state: PromptFileState,
): InputHistoryItem[] {
  let items =
    state.inFlightOps.length > 0 ? state.inFlightItems : state.diskItems;
  if (state.queuedOps.length === 0) {
    return items;
  }
  let fileExists =
    state.inFlightOps.length > 0
      ? state.inFlightFileExists
      : state.diskFileExists;
  const workingEchoes = clonePathEchoMap(
    state.inFlightOps.length > 0
      ? state.inFlightEchoes
      : pendingEchoByPath.get(filePath),
  );
  for (const op of state.queuedOps) {
    const applied = applyPromptOp(items, fileExists, workingEchoes, op);
    items = applied.items;
    fileExists = applied.fileExists;
  }
  return items;
}

async function runPromptStateLoop(
  filePath: string,
  state: PromptFileState,
): Promise<void> {
  try {
    while (state.queuedOps.length > 0) {
      if (!state.baseLoaded) {
        const baseNow = state.queuedOps[0]!.now;
        const loadPromise = readPromptItemsOldestFirst(filePath, baseNow);
        state.baseReadyPromise = loadPromise.then((loaded) => {
          state.diskItems = loaded.items;
          state.diskFileExists = loaded.fileExists;
          state.baseLoaded = true;
        });
        try {
          await state.baseReadyPromise;
        } catch (err) {
          const failedOps = state.queuedOps.splice(0);
          if (activePromptStates.get(filePath) === state) {
            activePromptStates.delete(filePath);
          }
          for (const op of failedOps) {
            op.reject(err);
          }
          return;
        }
      }

      if (state.queuedOps.length === 0) break;

      const batch = state.queuedOps.splice(0);
      const workingEchoes = clonePathEchoMap(pendingEchoByPath.get(filePath));
      let items = state.diskItems;
      let fileExists = state.diskFileExists;
      let anyChanged = false;
      let sweepNow: number | undefined;
      const results: WorkspaceInputHistorySnapshot[] = [];

      for (const op of batch) {
        const applied = applyPromptOp(items, fileExists, workingEchoes, op);
        items = applied.items;
        fileExists = applied.fileExists;
        if (applied.changed) anyChanged = true;
        if (applied.sweepNow !== undefined) {
          sweepNow =
            sweepNow === undefined
              ? applied.sweepNow
              : Math.max(sweepNow, applied.sweepNow);
        }
        results.push(buildPromptSnapshot(items));
      }

      state.inFlightOps = batch;
      state.inFlightItems = items;
      state.inFlightFileExists = fileExists;
      state.inFlightEchoes = workingEchoes;

      try {
        if (anyChanged) {
          await writeAtomicPromptJson(filePath, items);
        }
      } catch (err) {
        state.inFlightOps = [];
        state.inFlightItems = [];
        state.inFlightEchoes = undefined;
        state.baseLoaded = false;
        if (state.queuedOps.length === 0) {
          if (activePromptStates.get(filePath) === state) {
            activePromptStates.delete(filePath);
          }
        }
        for (const op of batch) {
          op.reject(err);
        }
        continue;
      }

      state.diskItems = items;
      state.diskFileExists = fileExists;
      state.inFlightOps = [];
      state.inFlightItems = [];
      state.inFlightEchoes = undefined;
      commitPathEchoMap(filePath, workingEchoes, sweepNow);

      const isIdle = state.queuedOps.length === 0;
      if (isIdle && activePromptStates.get(filePath) === state) {
        activePromptStates.delete(filePath);
      }
      for (let i = 0; i < batch.length; i++) {
        batch[i]!.resolve(results[i]!);
      }
      if (isIdle) return;
    }
  } finally {
    if (
      state.queuedOps.length === 0 &&
      state.inFlightOps.length === 0 &&
      activePromptStates.get(filePath) === state
    ) {
      activePromptStates.delete(filePath);
    }
  }
}

function enqueuePromptMutation(
  filePath: string,
  workspaceCwd: string,
  opSpec:
    | Omit<Extract<PromptMutationOp, { kind: 'append' }>, 'resolve' | 'reject'>
    | Omit<Extract<PromptMutationOp, { kind: 'pin' }>, 'resolve' | 'reject'>
    | Omit<Extract<PromptMutationOp, { kind: 'delete' }>, 'resolve' | 'reject'>,
): Promise<WorkspaceInputHistorySnapshot> {
  return new Promise<WorkspaceInputHistorySnapshot>((resolve, reject) => {
    const op = { ...opSpec, resolve, reject } as PromptMutationOp;
    const existing = activePromptStates.get(filePath);
    if (existing) {
      existing.queuedOps.push(op);
      return;
    }
    const state: PromptFileState = {
      workspaceCwd: path.resolve(workspaceCwd),
      baseLoaded: false,
      baseReadyPromise: Promise.resolve(),
      diskItems: [],
      diskFileExists: false,
      inFlightOps: [],
      inFlightItems: [],
      inFlightFileExists: false,
      inFlightEchoes: undefined,
      queuedOps: [op],
      loopPromise: Promise.resolve(),
    };
    activePromptStates.set(filePath, state);
    state.loopPromise = runPromptStateLoop(filePath, state);
  });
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
  if (kind === 'shell') {
    if (waitForPendingWrite) {
      const pendingWrite = writeQueueByPath.get(filePath);
      await pendingWrite?.catch(() => {});
    }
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

  for (let attempt = 0; attempt < 2; attempt++) {
    const activeState = activePromptStates.get(filePath);
    if (!activeState) break;
    if (!activeState.baseLoaded) {
      await activeState.baseReadyPromise.catch(() => {});
    }
    if (
      activePromptStates.get(filePath) === activeState &&
      activeState.baseLoaded
    ) {
      const items = projectPromptItems(filePath, activeState);
      const boundedItems =
        effectiveLimit !== undefined && items.length > effectiveLimit
          ? items.slice(items.length - effectiveLimit)
          : items;
      return buildPromptSnapshot(boundedItems);
    }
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
  if (kind === 'shell') {
    return serializeByPath(filePath, workspaceCwd, async () => {
      const entries = await appendShellHistoryFile(filePath, trimmed);
      return { kind, entries, revision: computeRevision(entries) };
    });
  }

  return enqueuePromptMutation(filePath, workspaceCwd, {
    kind: 'append',
    trimmed,
    now,
    source,
    recordUsage,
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
  return enqueuePromptMutation(filePath, workspaceCwd, {
    kind: 'pin',
    trimmed,
    pinned,
    now,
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
  return enqueuePromptMutation(filePath, workspaceCwd, {
    kind: 'delete',
    trimmed,
    now,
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
  const textParts: string[] = [];
  for (const block of prompt) {
    if (
      block &&
      typeof block === 'object' &&
      !Array.isArray(block) &&
      (block as Record<string, unknown>)['type'] === 'text' &&
      typeof (block as Record<string, unknown>)['text'] === 'string'
    ) {
      const part = (
        (block as Record<string, unknown>)['text'] as string
      ).trim();
      if (part.length > 0) {
        textParts.push(part);
      }
    }
  }
  const joined = textParts.join('\n').trim();
  return joined.length > 0 ? joined : undefined;
}
