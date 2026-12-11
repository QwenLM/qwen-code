import { useCallback, useEffect, useRef } from 'react';
import {
  MAX_INPUT_HISTORY_ENTRIES,
  MAX_INPUT_HISTORY_ENTRY_CHARS,
  MAX_PINNED_INPUT_HISTORY_ENTRIES,
  pruneInputHistoryItems,
  rankInputHistoryMatches,
  sanitizeInputHistoryItem,
} from '@qwen-code/qwen-code-core/utils/input-history.js';
import type {
  InputHistoryItem,
  RankedInputHistoryMatch,
  RankInputHistoryOptions,
} from '../utils/inputHistoryTypes';

const DEFAULT_STORAGE_KEY = 'qwen-web-shell-history';
const DEFAULT_SHELL_STORAGE_KEY = 'qwen-web-shell-command-history';
const MAX_HISTORY = MAX_INPUT_HISTORY_ENTRIES;
const MAX_TOTAL_WITH_PINS = MAX_HISTORY + MAX_PINNED_INPUT_HISTORY_ENTRIES;
const MAX_PENDING_REMOTE_ENTRIES = MAX_HISTORY;
const MAX_MISSED_SNAPSHOTS = 2;

export interface InputHistoryEntryMeta {
  count: number;
  lastUsedAt: number;
  pinned?: boolean;
  pinnedAt?: number;
}

type InputHistoryMetaMap = Record<string, InputHistoryEntryMeta>;

export function getPromptHistoryStorageKey(workspaceCwd?: string): string {
  return workspaceCwd
    ? `${DEFAULT_STORAGE_KEY}:${encodeURIComponent(workspaceCwd)}`
    : DEFAULT_STORAGE_KEY;
}

export function getShellHistoryStorageKey(workspaceCwd?: string): string {
  return workspaceCwd
    ? `${DEFAULT_SHELL_STORAGE_KEY}:${encodeURIComponent(workspaceCwd)}`
    : DEFAULT_SHELL_STORAGE_KEY;
}

/**
 * Merges local entries with authoritative daemon entries (both oldest-to-newest).
 * Keeps unique local-only entries first so pre-existing browser history is not
 * lost, then appends canonical server entries at the newest tail.
 */
export function mergeRemoteInputHistory(
  localEntries: readonly string[],
  remoteEntries: readonly string[],
  previousRemoteEntries: readonly string[] | null = [],
): string[] {
  const remoteSeen = new Set<string>();
  const remoteNewestFirst: string[] = [];
  for (let i = remoteEntries.length - 1; i >= 0; i--) {
    const entry = remoteEntries[i];
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      remoteSeen.has(entry)
    )
      continue;
    remoteSeen.add(entry);
    remoteNewestFirst.push(entry);
    if (remoteNewestFirst.length >= MAX_HISTORY) break;
  }
  const normalizedRemote = remoteNewestFirst.reverse();
  // Missing provenance makes the old window ambiguous. Never infer that all
  // its entries were remote and discard independent local history from text
  // overlap alone.
  for (const entry of previousRemoteEntries ?? []) remoteSeen.add(entry);

  const localOnlyNewestFirst: string[] = [];
  for (let i = localEntries.length - 1; i >= 0; i--) {
    const entry = localEntries[i];
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      remoteSeen.has(entry)
    ) {
      continue;
    }
    remoteSeen.add(entry);
    localOnlyNewestFirst.push(entry);
    if (localOnlyNewestFirst.length >= MAX_HISTORY) break;
  }

  const local = localOnlyNewestFirst.reverse();
  const retainedLocals =
    normalizedRemote.length === 0
      ? local
      : local.slice(-Math.min(local.length, MAX_HISTORY - 1));
  const remoteSlots = MAX_HISTORY - retainedLocals.length;
  // Preserve independent local entries ahead of older remote entries, but
  // keep an incoming remote item visible when local history fills the window.
  return [
    ...retainedLocals,
    ...normalizedRemote.slice(
      Math.max(0, normalizedRemote.length - remoteSlots),
    ),
  ];
}

function readHistoryState(
  storageKey: string,
): { exists: boolean; entries: string[] } | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw === null) return { exists: false, entries: [] };
    if (!raw) return { exists: true, entries: [] };
    const parsed: unknown = JSON.parse(raw);
    return {
      exists: true,
      entries: Array.isArray(parsed)
        ? parsed.filter((v) => typeof v === 'string')
        : [],
    };
  } catch {
    return null;
  }
}

function readHistory(storageKey: string): string[] | null {
  const state = readHistoryState(storageKey);
  return state === null ? null : state.entries;
}

interface PendingRemoteEntry {
  text: string;
  seenRemoteRevision?: string;
  missedRemoteSnapshots: number;
  hadLocalBefore?: boolean;
}

function getPendingRemoteStorageKey(storageKey: string): string {
  return `${storageKey}:pending-remote`;
}

function getRemoteSourceStorageKey(storageKey: string): string {
  return `${storageKey}:remote-source`;
}

function getMetaStorageKey(storageKey: string): string {
  return `${storageKey}:meta`;
}

function getDeletedTombstoneStorageKey(storageKey: string): string {
  return `${storageKey}:deleted`;
}

function loadDeletedTombstones(storageKey: string): Set<string> {
  const entries = readHistory(getDeletedTombstoneStorageKey(storageKey));
  if (!entries) return new Set();
  const out = new Set<string>();
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (trimmed.length > 0 && trimmed.length <= MAX_INPUT_HISTORY_ENTRY_CHARS) {
      out.add(trimmed);
    }
  }
  return out;
}

function saveDeletedTombstones(
  storageKey: string,
  tombstones: ReadonlySet<string>,
): void {
  const key = getDeletedTombstoneStorageKey(storageKey);
  try {
    if (tombstones.size === 0) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(
      key,
      JSON.stringify([...tombstones].slice(-MAX_TOTAL_WITH_PINS)),
    );
  } catch {
    // Best-effort tombstone persistence when storage is unavailable.
  }
}

function emptyMetaMap(): InputHistoryMetaMap {
  return Object.create(null) as InputHistoryMetaMap;
}

function cloneMetaMap(meta: InputHistoryMetaMap): InputHistoryMetaMap {
  return Object.assign(emptyMetaMap(), meta);
}

function readMeta(storageKey: string): InputHistoryMetaMap | null {
  try {
    const raw = localStorage.getItem(getMetaStorageKey(storageKey));
    if (!raw) return emptyMetaMap();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return emptyMetaMap();
    }
    // Prompt text is the key, so prototype names (`__proto__`, `toString`,
    // `constructor`) must stay own properties on a null-prototype map.
    const out = emptyMetaMap();
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        continue;
      }
      const sanitized = sanitizeInputHistoryItem({
        ...(value as Record<string, unknown>),
        text: key,
      });
      if (!sanitized) continue;
      out[sanitized.text] = {
        count: sanitized.count,
        lastUsedAt: sanitized.lastUsedAt,
        ...(sanitized.pinned ? { pinned: true } : {}),
        ...(sanitized.pinned && sanitized.pinnedAt !== undefined
          ? { pinnedAt: sanitized.pinnedAt }
          : {}),
      };
    }
    return out;
  } catch {
    return null;
  }
}

function loadHistoryAndMeta(
  storageKey: string,
  fallbackStorageKey?: string,
  skipMetaRead = false,
): {
  entries: string[] | null;
  meta: InputHistoryMetaMap | null;
  usedFallback: boolean;
} {
  const primary = readHistoryState(storageKey);
  if (primary !== null && !primary.exists && fallbackStorageKey) {
    return {
      entries: readHistory(fallbackStorageKey),
      meta: skipMetaRead ? null : readMeta(fallbackStorageKey),
      usedFallback: true,
    };
  }
  return {
    entries: primary === null ? null : primary.entries,
    meta: skipMetaRead ? null : readMeta(storageKey),
    usedFallback: false,
  };
}

function saveMeta(storageKey: string, meta: InputHistoryMetaMap): boolean {
  try {
    if (Object.keys(meta).length === 0) {
      localStorage.removeItem(getMetaStorageKey(storageKey));
      return true;
    }
    localStorage.setItem(getMetaStorageKey(storageKey), JSON.stringify(meta));
    return true;
  } catch {
    return false;
  }
}

function metaMapsEqual(
  a: InputHistoryMetaMap,
  b: InputHistoryMetaMap,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const left = a[key];
    const right = b[key];
    if (!left || !right) return false;
    if (
      left.count !== right.count ||
      left.lastUsedAt !== right.lastUsedAt ||
      (left.pinned === true) !== (right.pinned === true) ||
      left.pinnedAt !== right.pinnedAt
    ) {
      return false;
    }
  }
  return true;
}

function buildItemsFromEntriesAndMeta(
  entries: readonly string[],
  meta: InputHistoryMetaMap,
): InputHistoryItem[] {
  const seen = new Set<string>();
  const newestFirst: InputHistoryItem[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const raw = entries[i];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_INPUT_HISTORY_ENTRY_CHARS ||
      seen.has(trimmed)
    ) {
      continue;
    }
    seen.add(trimmed);
    const info = meta[trimmed];
    newestFirst.push({
      text: trimmed,
      count: info?.count ?? 1,
      lastUsedAt: info?.lastUsedAt ?? 0,
      ...(info?.pinned ? { pinned: true } : {}),
      ...(info?.pinned && info.pinnedAt !== undefined
        ? { pinnedAt: info.pinnedAt }
        : {}),
    });
  }
  newestFirst.reverse();

  // Keep any pinned items stored in meta even if the bounded string[] dropped them.
  const extras: InputHistoryItem[] = [];
  for (const [text, info] of Object.entries(meta)) {
    if (info.pinned !== true || seen.has(text)) continue;
    seen.add(text);
    extras.push({
      text,
      count: info.count,
      lastUsedAt: info.lastUsedAt,
      pinned: true,
      ...(info.pinnedAt !== undefined ? { pinnedAt: info.pinnedAt } : {}),
    });
  }
  return extras.length > 0 ? [...extras, ...newestFirst] : newestFirst;
}

function pruneEntriesWithMeta(
  entries: readonly string[],
  meta: InputHistoryMetaMap,
  now: number,
  protectedText?: string,
): { entries: string[]; meta: InputHistoryMetaMap } {
  const items = buildItemsFromEntriesAndMeta(entries, meta);
  const prunedItems = pruneInputHistoryItems(
    items,
    now,
    MAX_HISTORY,
    undefined,
    undefined,
    protectedText,
  );
  const keptTextSet = new Set(prunedItems.map((item) => item.text));
  const keptPinnedSet = new Set(
    prunedItems.filter((item) => item.pinned).map((item) => item.text),
  );

  // Preserve original entries ordering for kept items while keeping existing
  // string[] expectations intact when there are no duplicates or pinned items.
  const nextEntries: string[] = [];
  const emitted = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const raw = entries[i]!;
    const trimmed = raw.trim();
    if (!keptTextSet.has(trimmed) || emitted.has(trimmed)) continue;
    emitted.add(trimmed);
    nextEntries.push(raw);
  }
  nextEntries.reverse();
  for (const item of prunedItems) {
    if (!emitted.has(item.text)) {
      emitted.add(item.text);
      nextEntries.unshift(item.text);
    }
  }

  const nextMeta = emptyMetaMap();
  for (const item of prunedItems) {
    if (!Object.prototype.hasOwnProperty.call(meta, item.text)) continue;
    const existing = meta[item.text];
    if (existing) {
      nextMeta[item.text] = {
        count: existing.count,
        lastUsedAt: existing.lastUsedAt,
        ...(keptPinnedSet.has(item.text) ? { pinned: true } : {}),
        ...(keptPinnedSet.has(item.text) && existing.pinnedAt !== undefined
          ? { pinnedAt: existing.pinnedAt }
          : {}),
      };
    }
  }

  return { entries: nextEntries, meta: nextMeta };
}

function loadRemoteSource(storageKey: string): Set<string> | null {
  const sourceKey = getRemoteSourceStorageKey(storageKey);
  try {
    if (localStorage.getItem(sourceKey) === null) return null;
    const entries = readHistory(sourceKey);
    return entries === null ? null : new Set(entries);
  } catch {
    // Do not discard local history just because provenance cannot be read.
    return new Set();
  }
}

function loadPendingRemoteHistory(storageKey: string): PendingRemoteEntry[] {
  try {
    const raw = localStorage.getItem(getPendingRemoteStorageKey(storageKey));
    if (!raw) return [];
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    const entries: PendingRemoteEntry[] = [];
    for (const value of data) {
      let entry: PendingRemoteEntry;
      if (typeof value === 'string') {
        entry = {
          text: value,
          missedRemoteSnapshots: 0,
          hadLocalBefore: true,
        };
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const candidate = value as Record<string, unknown>;
        if (typeof candidate['text'] !== 'string') continue;
        const missed = candidate['missedRemoteSnapshots'];
        entry = {
          text: candidate['text'],
          ...(candidate['hadLocalBefore'] === true
            ? { hadLocalBefore: true }
            : {}),
          ...(typeof candidate['seenRemoteRevision'] === 'string'
            ? { seenRemoteRevision: candidate['seenRemoteRevision'] }
            : {}),
          missedRemoteSnapshots:
            typeof missed === 'number' && Number.isFinite(missed)
              ? Math.min(
                  MAX_MISSED_SNAPSHOTS - 1,
                  Math.max(0, Math.floor(missed)),
                )
              : 0,
        };
      } else {
        continue;
      }
      const text = entry.text.trim();
      if (text.length === 0 || text.length > MAX_INPUT_HISTORY_ENTRY_CHARS) {
        continue;
      }
      const duplicate = entries.findIndex(
        (candidate) => candidate.text.trim() === text,
      );
      if (duplicate !== -1) entries.splice(duplicate, 1);
      if (entry.hadLocalBefore !== true) delete entry.hadLocalBefore;
      entries.push({ ...entry, text });
    }
    return entries.slice(-MAX_PENDING_REMOTE_ENTRIES);
  } catch {
    return [];
  }
}

function savePendingRemoteHistory(
  storageKey: string,
  pending: readonly PendingRemoteEntry[],
): void {
  try {
    localStorage.setItem(
      getPendingRemoteStorageKey(storageKey),
      JSON.stringify(pending.slice(-MAX_PENDING_REMOTE_ENTRIES)),
    );
  } catch {
    // Remote confirmation remains best-effort when browser storage is unavailable.
  }
}

function loadHistory(
  storageKey: string,
  fallbackStorageKey?: string,
): string[] | null {
  const primary = readHistoryState(storageKey);
  if (primary !== null && !primary.exists && fallbackStorageKey) {
    return readHistory(fallbackStorageKey);
  }
  return primary === null ? null : primary.entries;
}

function saveHistory(
  storageKey: string,
  history: string[],
  maxEntries = MAX_HISTORY,
) {
  try {
    localStorage.setItem(
      storageKey,
      JSON.stringify(history.slice(-maxEntries)),
    );
    return true;
  } catch {
    // Ignore storage failures in private browsing or restricted contexts.
    return false;
  }
}

function recordMetaUsage(
  meta: InputHistoryMetaMap,
  text: string,
  now: number,
): InputHistoryMetaMap {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_INPUT_HISTORY_ENTRY_CHARS) {
    return meta;
  }
  const previous = Object.prototype.hasOwnProperty.call(meta, trimmed)
    ? meta[trimmed]
    : undefined;
  const next = cloneMetaMap(meta);
  next[trimmed] = {
    // Mirror the daemon's clamp: an entry that has never been submitted
    // (pin-seeded, draft-preserved, or read from a v1 file) counts its first
    // genuine send as 1. Without it the badge shows ×2 until the authoritative
    // snapshot lands, and stays ×2 offline. An unstamped entry that already
    // carries count > 1 still increments.
    count:
      previous && previous.lastUsedAt === 0 && previous.count <= 1
        ? 1
        : (previous?.count ?? 0) + 1,
    lastUsedAt: now,
    ...(previous?.pinned ? { pinned: true } : {}),
    ...(previous?.pinned && previous.pinnedAt !== undefined
      ? { pinnedAt: previous.pinnedAt }
      : {}),
  };
  return next;
}

export function pushInputHistoryEntry(
  storageKey: string,
  text: string,
  fallbackStorageKey?: string,
  now = Date.now(),
): void {
  const loaded = loadHistoryAndMeta(storageKey, fallbackStorageKey);
  const history = loaded.entries ?? [];
  const meta = recordMetaUsage(loaded.meta ?? emptyMetaMap(), text, now);
  if (history[history.length - 1] === text) {
    if (loaded.usedFallback) {
      saveHistory(storageKey, history, MAX_TOTAL_WITH_PINS);
    }
    saveMeta(storageKey, meta);
    return;
  }
  history.push(text);
  const pruned =
    history.length > MAX_HISTORY
      ? pruneEntriesWithMeta(history, meta, now)
      : { entries: history, meta };
  saveHistory(storageKey, pruned.entries, MAX_TOTAL_WITH_PINS);
  saveMeta(storageKey, pruned.meta);
}

export function useInputHistory(
  storageKey = DEFAULT_STORAGE_KEY,
  fallbackStorageKey?: string,
  remoteHistoryEnabled = false,
) {
  const storageKeyRef = useRef(storageKey);
  const fallbackStorageKeyRef = useRef(fallbackStorageKey);
  const loadedStorageKeyRef = useRef(storageKey);
  const loadedFallbackStorageKeyRef = useRef(fallbackStorageKey);
  storageKeyRef.current = storageKey;
  fallbackStorageKeyRef.current = fallbackStorageKey;
  const historyRef = useRef<string[]>([]);
  const metaRef = useRef<InputHistoryMetaMap>(emptyMetaMap());
  const historyLoadedRef = useRef(false);
  const unsavedHistoryRef = useRef(false);
  const unsavedMetaRef = useRef(false);
  const pendingRemoteEntriesRef = useRef<PendingRemoteEntry[]>([]);
  const remoteSourceRef = useRef<Set<string> | null>(null);
  const deletedTombstonesRef = useRef<Set<string>>(new Set());
  if (!historyLoadedRef.current) {
    const loaded = loadHistoryAndMeta(storageKey, fallbackStorageKey);
    historyRef.current = loaded.entries ?? [];
    metaRef.current = loaded.meta ?? emptyMetaMap();
    pendingRemoteEntriesRef.current = loadPendingRemoteHistory(storageKey);
    remoteSourceRef.current = loadRemoteSource(storageKey);
    deletedTombstonesRef.current = loadDeletedTombstones(storageKey);
    historyLoadedRef.current = true;
  }
  const indexRef = useRef<number>(-1);
  const draftRef = useRef<string>('');
  const mutationVersionRef = useRef<number>(0);
  const remoteHistoryEnabledRef = useRef(remoteHistoryEnabled);
  remoteHistoryEnabledRef.current = remoteHistoryEnabled;
  const seenRemoteRevisionRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (
      loadedStorageKeyRef.current === storageKey &&
      loadedFallbackStorageKeyRef.current === fallbackStorageKey
    ) {
      return;
    }
    loadedStorageKeyRef.current = storageKey;
    loadedFallbackStorageKeyRef.current = fallbackStorageKey;
    const loaded = loadHistoryAndMeta(storageKey, fallbackStorageKey);
    historyRef.current = loaded.entries ?? [];
    metaRef.current = loaded.meta ?? emptyMetaMap();
    unsavedHistoryRef.current = false;
    unsavedMetaRef.current = false;
    indexRef.current = -1;
    draftRef.current = '';
    mutationVersionRef.current++;
    pendingRemoteEntriesRef.current = loadPendingRemoteHistory(storageKey);
    remoteSourceRef.current = loadRemoteSource(storageKey);
    deletedTombstonesRef.current = loadDeletedTombstones(storageKey);
    seenRemoteRevisionRef.current = undefined;
  }, [fallbackStorageKey, storageKey]);

  const readCurrentHistory = useCallback(() => {
    if (unsavedHistoryRef.current) return historyRef.current;
    return (
      loadHistory(storageKeyRef.current, fallbackStorageKeyRef.current) ??
      historyRef.current
    );
  }, []);

  const readCurrentSnapshot = useCallback(() => {
    if (unsavedHistoryRef.current && unsavedMetaRef.current) {
      return {
        entries: historyRef.current,
        meta: metaRef.current,
        usedFallback: false,
      };
    }
    if (unsavedHistoryRef.current) {
      const loaded = loadHistoryAndMeta(
        storageKeyRef.current,
        fallbackStorageKeyRef.current,
      );
      return {
        entries: historyRef.current,
        meta: loaded.meta ?? metaRef.current,
        usedFallback: false,
      };
    }
    const loaded = loadHistoryAndMeta(
      storageKeyRef.current,
      fallbackStorageKeyRef.current,
      unsavedMetaRef.current,
    );
    return {
      entries: loaded.entries ?? historyRef.current,
      meta: unsavedMetaRef.current
        ? metaRef.current
        : (loaded.meta ?? metaRef.current),
      usedFallback: loaded.usedFallback,
    };
  }, []);

  const getMutationVersion = useCallback(() => mutationVersionRef.current, []);

  const push = useCallback(
    (
      text: string,
      { keepLocalOnRemoteMiss = false, recordUsage = true } = {},
    ) => {
      const now = Date.now();
      const snapshot = readCurrentSnapshot();
      const h = snapshot.entries;
      const nextMeta = recordUsage
        ? recordMetaUsage(snapshot.meta, text, now)
        : snapshot.meta;
      const normalized = text.trim();
      if (
        normalized.length > 0 &&
        deletedTombstonesRef.current.delete(normalized)
      ) {
        saveDeletedTombstones(
          storageKeyRef.current,
          deletedTombstonesRef.current,
        );
      }
      mutationVersionRef.current++;
      if (remoteHistoryEnabledRef.current) {
        const previous = pendingRemoteEntriesRef.current.find(
          (entry) => entry.text === normalized,
        );
        const next = pendingRemoteEntriesRef.current.filter(
          (entry) => entry.text !== normalized,
        );
        if (
          normalized.length > 0 &&
          normalized.length <= MAX_INPUT_HISTORY_ENTRY_CHARS
        ) {
          next.push({
            ...previous,
            text: normalized,
            ...(keepLocalOnRemoteMiss ||
            (previous === undefined &&
              h.some((entry) => entry.trim() === normalized) &&
              remoteSourceRef.current?.has(normalized) !== true)
              ? { hadLocalBefore: true }
              : {}),
            seenRemoteRevision: seenRemoteRevisionRef.current,
            missedRemoteSnapshots: 0,
          });
        }
        pendingRemoteEntriesRef.current = next.slice(
          -MAX_PENDING_REMOTE_ENTRIES,
        );
        savePendingRemoteHistory(
          storageKeyRef.current,
          pendingRemoteEntriesRef.current,
        );
      }
      if (h[h.length - 1] === text) {
        metaRef.current = nextMeta;
        if (unsavedHistoryRef.current || snapshot.usedFallback) {
          unsavedHistoryRef.current = !saveHistory(
            storageKeyRef.current,
            h,
            MAX_TOTAL_WITH_PINS,
          );
        }
        unsavedMetaRef.current = !saveMeta(storageKeyRef.current, nextMeta);
        return;
      }
      h.push(text);
      const pruned =
        h.length > MAX_HISTORY
          ? pruneEntriesWithMeta(h, nextMeta, now)
          : { entries: h, meta: nextMeta };
      historyRef.current = pruned.entries;
      metaRef.current = pruned.meta;
      unsavedHistoryRef.current = !saveHistory(
        storageKeyRef.current,
        pruned.entries,
        MAX_TOTAL_WITH_PINS,
      );
      unsavedMetaRef.current = !saveMeta(storageKeyRef.current, pruned.meta);
      indexRef.current = -1;
    },
    [readCurrentSnapshot],
  );

  const setPinned = useCallback(
    (text: string, pinned: boolean, now = Date.now()): boolean => {
      const trimmed = text.trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > MAX_INPUT_HISTORY_ENTRY_CHARS
      ) {
        return false;
      }
      const { entries: rawEntries, meta: currentMeta } = readCurrentSnapshot();
      let h = rawEntries.slice();
      const existing = Object.prototype.hasOwnProperty.call(
        currentMeta,
        trimmed,
      )
        ? currentMeta[trimmed]
        : undefined;
      const nextMeta = cloneMetaMap(currentMeta);

      if (pinned) {
        if (deletedTombstonesRef.current.delete(trimmed)) {
          saveDeletedTombstones(
            storageKeyRef.current,
            deletedTombstonesRef.current,
          );
        }
        nextMeta[trimmed] = {
          count: existing?.count ?? 1,
          lastUsedAt: existing?.lastUsedAt ?? 0,
          pinned: true,
          pinnedAt: now,
        };
        if (!h.some((entry) => entry.trim() === trimmed)) {
          // A text pinned while absent has no recency of its own, so it goes to
          // the oldest end rather than the newest tail — otherwise an
          // unsubmitted prompt becomes the first ArrowUp recall, and demoting
          // it later could not undo that without reordering everything else.
          const seededLastUsedAt = existing?.lastUsedAt ?? 0;
          const recencyOf = (entry: string): number => {
            const key = entry.trim();
            return Object.prototype.hasOwnProperty.call(nextMeta, key)
              ? nextMeta[key]!.lastUsedAt
              : 0;
          };
          let insertAt = h.findIndex(
            (entry) => recencyOf(entry) >= seededLastUsedAt,
          );
          if (insertAt === -1) insertAt = h.length;
          h = [...h.slice(0, insertAt), trimmed, ...h.slice(insertAt)];
        }
      } else {
        if (!existing?.pinned) return false;
        nextMeta[trimmed] = {
          count: existing.count,
          lastUsedAt: existing.lastUsedAt,
        };
        // Demoting never reorders the array: the entry was already there, so its
        // position is the one it had before it was pinned. Re-sorting would move
        // a never-stamped entry off the newest tail to the oldest slot, where
        // ArrowUp recalls it last and the cap prune drops it first.
      }

      mutationVersionRef.current++;
      const pruned = pruneEntriesWithMeta(
        h,
        nextMeta,
        now,
        pinned ? undefined : trimmed,
      );
      historyRef.current = pruned.entries;
      metaRef.current = pruned.meta;
      unsavedHistoryRef.current = !saveHistory(
        storageKeyRef.current,
        pruned.entries,
        MAX_TOTAL_WITH_PINS,
      );
      unsavedMetaRef.current = !saveMeta(storageKeyRef.current, pruned.meta);
      return true;
    },
    [readCurrentSnapshot],
  );

  const remove = useCallback(
    (text: string): boolean => {
      const trimmed = text.trim();
      if (trimmed.length === 0) return false;
      const { entries: current, meta: currentMeta } = readCurrentSnapshot();
      const nextEntries = current.filter((entry) => entry.trim() !== trimmed);
      const hadMeta = Object.prototype.hasOwnProperty.call(
        currentMeta,
        trimmed,
      );
      if (nextEntries.length === current.length && !hadMeta) {
        return false;
      }

      mutationVersionRef.current++;
      const nextMeta = cloneMetaMap(currentMeta);
      delete nextMeta[trimmed];

      deletedTombstonesRef.current.add(trimmed);
      saveDeletedTombstones(
        storageKeyRef.current,
        deletedTombstonesRef.current,
      );

      if (pendingRemoteEntriesRef.current.length > 0) {
        pendingRemoteEntriesRef.current =
          pendingRemoteEntriesRef.current.filter(
            (entry) => entry.text.trim() !== trimmed,
          );
        savePendingRemoteHistory(
          storageKeyRef.current,
          pendingRemoteEntriesRef.current,
        );
      }
      if (remoteSourceRef.current?.delete(trimmed)) {
        saveHistory(
          getRemoteSourceStorageKey(storageKeyRef.current),
          [...remoteSourceRef.current],
          MAX_TOTAL_WITH_PINS,
        );
      }

      historyRef.current = nextEntries;
      metaRef.current = nextMeta;
      indexRef.current = -1;
      unsavedHistoryRef.current = !saveHistory(
        storageKeyRef.current,
        nextEntries,
        MAX_TOTAL_WITH_PINS,
      );
      unsavedMetaRef.current = !saveMeta(storageKeyRef.current, nextMeta);
      return true;
    },
    [readCurrentSnapshot],
  );

  const applyRemoteEntries = useCallback(
    (
      remoteEntries: readonly string[],
      expectedMutationVersion?: number,
      remoteRevision?: string,
      remoteItems?: readonly InputHistoryItem[],
    ): boolean => {
      if (
        expectedMutationVersion !== undefined &&
        expectedMutationVersion !== mutationVersionRef.current
      ) {
        return false;
      }
      const { entries: current, meta: currentMeta } = readCurrentSnapshot();
      const normalizedRevision =
        typeof remoteRevision === 'string' ? remoteRevision.trim() : undefined;
      if (normalizedRevision) {
        seenRemoteRevisionRef.current = normalizedRevision;
      }
      const rawRemoteSet = new Set(remoteEntries.map((entry) => entry.trim()));
      const tombstones = deletedTombstonesRef.current;
      if (tombstones.size > 0) {
        let tombstonesChanged = false;
        for (const text of [...tombstones]) {
          if (!rawRemoteSet.has(text)) {
            // Remote snapshot confirmed absence -> retire the tombstone.
            tombstones.delete(text);
            tombstonesChanged = true;
          }
        }
        if (tombstonesChanged) {
          saveDeletedTombstones(storageKeyRef.current, tombstones);
        }
      }
      const visibleRemoteEntries =
        tombstones.size > 0
          ? remoteEntries.filter((entry) => !tombstones.has(entry.trim()))
          : remoteEntries;
      const visibleRemoteItems =
        remoteItems && tombstones.size > 0
          ? remoteItems.filter((item) => !tombstones.has(item.text))
          : remoteItems;
      const remoteSet = new Set(visibleRemoteEntries);
      const previouslyPendingSet = new Set(
        (remoteHistoryEnabledRef.current
          ? pendingRemoteEntriesRef.current
          : []
        ).map((entry) => entry.text),
      );
      const confirmedPending = new Set<string>();
      const expiredPending = new Set<string>();
      const preservedLocalExpired = new Set<string>();
      const pending: PendingRemoteEntry[] = [];
      if (remoteHistoryEnabledRef.current) {
        for (const entry of pendingRemoteEntriesRef.current) {
          if (remoteSet.has(entry.text)) {
            confirmedPending.add(entry.text);
            continue;
          }
          const entryLength = entry.text.trim().length;
          if (
            entryLength === 0 ||
            entryLength > MAX_INPUT_HISTORY_ENTRY_CHARS
          ) {
            if (!entry.hadLocalBefore) expiredPending.add(entry.text);
            else preservedLocalExpired.add(entry.text);
            continue;
          }
          if (
            !normalizedRevision ||
            !entry.seenRemoteRevision ||
            entry.seenRemoteRevision === normalizedRevision
          ) {
            pending.push({
              ...entry,
              seenRemoteRevision:
                entry.seenRemoteRevision || normalizedRevision,
            });
            continue;
          }
          if (entry.missedRemoteSnapshots + 1 < MAX_MISSED_SNAPSHOTS) {
            pending.push({
              ...entry,
              seenRemoteRevision: normalizedRevision,
              missedRemoteSnapshots: entry.missedRemoteSnapshots + 1,
            });
          } else if (!entry.hadLocalBefore) {
            expiredPending.add(entry.text);
          } else {
            preservedLocalExpired.add(entry.text);
          }
        }
        pendingRemoteEntriesRef.current = pending;
        savePendingRemoteHistory(storageKeyRef.current, pending);
      }
      const beforeMerge = current.filter(
        (entry) =>
          (!confirmedPending.has(entry.trim()) &&
            !expiredPending.has(entry.trim()) &&
            !previouslyPendingSet.has(entry.trim())) ||
          preservedLocalExpired.has(entry.trim()),
      );

      // Preserve exact chronological order for entries inside the recent
      // MAX_HISTORY window; only prepend older authoritative pinned entries
      // that would otherwise be sliced off beyond MAX_HISTORY.
      const remotePinnedTexts = new Set<string>();
      const remoteMetaByText = new Map<string, InputHistoryItem>();
      if (visibleRemoteItems) {
        for (const item of visibleRemoteItems) {
          remoteMetaByText.set(item.text, item);
          if (item.pinned === true) {
            remotePinnedTexts.add(item.text);
          }
        }
      }

      let merged = [
        ...mergeRemoteInputHistory(
          beforeMerge,
          visibleRemoteEntries,
          remoteSourceRef.current === null
            ? null
            : [...remoteSourceRef.current],
        ),
        ...pending.map((entry) => entry.text),
      ].slice(-MAX_HISTORY);

      if (remotePinnedTexts.size > 0) {
        const mergedSet = new Set(merged.map((entry) => entry.trim()));
        const missingPinned = visibleRemoteEntries.filter(
          (entry) =>
            remotePinnedTexts.has(entry) && !mergedSet.has(entry.trim()),
        );
        if (missingPinned.length > 0) {
          merged = [...missingPinned, ...merged].slice(-MAX_TOTAL_WITH_PINS);
        }
      }

      // Build authoritative metadata map for retained entries.
      const pendingTextSet = new Set(pending.map((entry) => entry.text));
      const mergedTrimmedSet = new Set(merged.map((entry) => entry.trim()));
      const nextMeta = emptyMetaMap();
      const rescuedLocalPins: string[] = [];
      let pinnedCount = 0;
      if (visibleRemoteItems) {
        for (const text of mergedTrimmedSet) {
          const remoteItem = remoteMetaByText.get(text);
          const localInfo = currentMeta[text];
          if (remoteItem) {
            const count =
              pendingTextSet.has(text) && localInfo
                ? Math.max(remoteItem.count, localInfo.count)
                : remoteItem.count;
            const lastUsedAt =
              pendingTextSet.has(text) && localInfo
                ? Math.max(remoteItem.lastUsedAt, localInfo.lastUsedAt)
                : remoteItem.lastUsedAt;
            if (remoteItem.pinned) pinnedCount++;
            nextMeta[text] = {
              count,
              lastUsedAt,
              ...(remoteItem.pinned ? { pinned: true } : {}),
              ...(remoteItem.pinned && remoteItem.pinnedAt !== undefined
                ? { pinnedAt: remoteItem.pinnedAt }
                : {}),
            };
          } else if (localInfo) {
            if (localInfo.pinned) pinnedCount++;
            nextMeta[text] = localInfo;
          }
        }
        // Rescue strictly local-only pinned entries (e.g. pinned offline before
        // connecting) that fell outside the 100-entry merge window, without
        // resurrecting pins previously synced from and deleted on the daemon or
        // exceeding the 30-pin / 130-entry caps.
        const maxRescued = Math.max(
          0,
          Math.min(
            MAX_PINNED_INPUT_HISTORY_ENTRIES - pinnedCount,
            MAX_TOTAL_WITH_PINS - merged.length,
          ),
        );
        for (const [text, localInfo] of Object.entries(currentMeta)) {
          if (rescuedLocalPins.length >= maxRescued) break;
          if (
            localInfo.pinned === true &&
            !mergedTrimmedSet.has(text) &&
            !remoteMetaByText.has(text) &&
            remoteSourceRef.current?.has(text) !== true
          ) {
            nextMeta[text] = localInfo;
            rescuedLocalPins.push(text);
            mergedTrimmedSet.add(text);
          }
        }
      } else {
        for (const [text, localInfo] of Object.entries(currentMeta)) {
          if (mergedTrimmedSet.has(text)) {
            if (localInfo.pinned) pinnedCount++;
            nextMeta[text] = localInfo;
          }
        }
        const maxRescued = Math.max(
          0,
          Math.min(
            MAX_PINNED_INPUT_HISTORY_ENTRIES - pinnedCount,
            MAX_TOTAL_WITH_PINS - merged.length,
          ),
        );
        for (const [text, localInfo] of Object.entries(currentMeta)) {
          if (rescuedLocalPins.length >= maxRescued) break;
          if (
            localInfo.pinned === true &&
            !mergedTrimmedSet.has(text) &&
            remoteSourceRef.current?.has(text) !== true
          ) {
            // Preserve local-only pins when syncing against legacy v1 daemons.
            nextMeta[text] = localInfo;
            rescuedLocalPins.push(text);
            mergedTrimmedSet.add(text);
          }
        }
      }
      if (rescuedLocalPins.length > 0) {
        merged = [...rescuedLocalPins, ...merged];
      }

      // Remember only remote entries that survived into this bounded merged
      // window. Older entries evicted by the daemon must not become local-only.
      remoteSourceRef.current = new Set(
        visibleRemoteEntries.filter((entry) => merged.includes(entry)),
      );
      saveHistory(
        getRemoteSourceStorageKey(storageKeyRef.current),
        [...remoteSourceRef.current],
        MAX_TOTAL_WITH_PINS,
      );

      const entriesUnchanged =
        merged.length === current.length &&
        merged.every((entry, idx) => entry === current[idx]);
      const metaUnchanged = metaMapsEqual(currentMeta, nextMeta);
      if (entriesUnchanged && metaUnchanged) {
        return false;
      }

      const saved = saveHistory(
        storageKeyRef.current,
        merged,
        MAX_TOTAL_WITH_PINS,
      );
      const metaSaved = saveMeta(storageKeyRef.current, nextMeta);
      unsavedHistoryRef.current = !saved;
      unsavedMetaRef.current = !metaSaved;
      metaRef.current = nextMeta;
      if (indexRef.current === -1 || !saved) {
        historyRef.current = merged;
      }
      return true;
    },
    [readCurrentSnapshot],
  );

  const navigateUp = useCallback(
    (currentText: string): string | null => {
      if (indexRef.current === -1) {
        // A deferred acceptance can write history after the workspace changes.
        historyRef.current = readCurrentHistory();
      }
      const h = historyRef.current;
      if (h.length === 0) return null;

      if (indexRef.current === -1) {
        draftRef.current = currentText;
        indexRef.current = h.length - 1;
      } else if (indexRef.current > 0) {
        indexRef.current--;
      } else {
        return null;
      }

      return h[indexRef.current];
    },
    [readCurrentHistory],
  );

  const endNavigation = useCallback((): string | null => {
    if (indexRef.current === -1) return null;
    indexRef.current = -1;
    return draftRef.current;
  }, []);

  const navigateDown = useCallback((): string | null => {
    const h = historyRef.current;
    if (indexRef.current === -1) return null;

    if (indexRef.current < h.length - 1) {
      indexRef.current++;
      return h[indexRef.current];
    }
    return endNavigation();
  }, [endNavigation]);

  const isNavigating = useCallback(() => indexRef.current !== -1, []);

  const reset = useCallback(() => {
    indexRef.current = -1;
  }, []);

  const getItems = useCallback((): InputHistoryItem[] => {
    const { entries, meta } = readCurrentSnapshot();
    return buildItemsFromEntriesAndMeta(entries, meta);
  }, [readCurrentSnapshot]);

  const getRankedMatches = useCallback(
    (
      query: string,
      options?: RankInputHistoryOptions,
    ): RankedInputHistoryMatch[] => {
      return rankInputHistoryMatches(getItems(), query, options);
    },
    [getItems],
  );

  const getLastEntry = useCallback(
    (filter?: (entry: string) => boolean): string | null => {
      const h = readCurrentHistory();
      if (!filter) return h.length > 0 ? h[h.length - 1] : null;
      for (let i = h.length - 1; i >= 0; i--) {
        if (filter(h[i])) return h[i];
      }
      return null;
    },
    [readCurrentHistory],
  );

  return {
    push,
    setPinned,
    remove,
    applyRemoteEntries,
    getMutationVersion,
    navigateUp,
    navigateDown,
    endNavigation,
    isNavigating,
    reset,
    getItems,
    getRankedMatches,
    getLastEntry,
  };
}
