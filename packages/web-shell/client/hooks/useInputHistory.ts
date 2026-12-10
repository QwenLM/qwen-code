import { useCallback, useEffect, useRef } from 'react';
import {
  MAX_INPUT_HISTORY_ENTRIES,
  MAX_INPUT_HISTORY_ENTRY_CHARS,
  MAX_PINNED_INPUT_HISTORY_ENTRIES,
  pruneInputHistoryItems,
  rankInputHistoryMatches,
  type InputHistoryItem,
  type RankedInputHistoryMatch,
  type RankInputHistoryOptions,
} from '@qwen-code/qwen-code-core/utils/input-history.js';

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

function readHistory(storageKey: string): string[] | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v) => typeof v === 'string')
      : [];
  } catch {
    return null;
  }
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

function sanitizeMetaEntry(raw: unknown): InputHistoryEntryMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const rawCount = candidate['count'];
  const count =
    typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 1
      ? Math.floor(rawCount)
      : 1;
  const rawLastUsedAt = candidate['lastUsedAt'];
  const lastUsedAt =
    typeof rawLastUsedAt === 'number' &&
    Number.isFinite(rawLastUsedAt) &&
    rawLastUsedAt >= 0
      ? Math.floor(rawLastUsedAt)
      : 0;
  const pinned = candidate['pinned'] === true;
  const rawPinnedAt = candidate['pinnedAt'];
  const pinnedAt =
    pinned &&
    typeof rawPinnedAt === 'number' &&
    Number.isFinite(rawPinnedAt) &&
    rawPinnedAt >= 0
      ? Math.floor(rawPinnedAt)
      : undefined;
  return {
    count,
    lastUsedAt,
    ...(pinned ? { pinned: true } : {}),
    ...(pinnedAt !== undefined ? { pinnedAt } : {}),
  };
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
      const trimmed = key.trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > MAX_INPUT_HISTORY_ENTRY_CHARS
      ) {
        continue;
      }
      const meta = sanitizeMetaEntry(value);
      if (meta) out[trimmed] = meta;
    }
    return out;
  } catch {
    return null;
  }
}

function loadMeta(
  storageKey: string,
  fallbackStorageKey?: string,
): InputHistoryMetaMap | null {
  const history = readHistory(storageKey);
  if (history?.length === 0 && fallbackStorageKey) {
    return readMeta(fallbackStorageKey);
  }
  return readMeta(storageKey);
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
): { entries: string[]; meta: InputHistoryMetaMap } {
  const items = buildItemsFromEntriesAndMeta(entries, meta);
  const prunedItems = pruneInputHistoryItems(items, now, MAX_HISTORY);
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
  const history = readHistory(storageKey);
  return history?.length === 0 && fallbackStorageKey
    ? readHistory(fallbackStorageKey)
    : history;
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
    count: (previous?.count ?? 0) + 1,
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
  const history = loadHistory(storageKey, fallbackStorageKey) ?? [];
  const meta = recordMetaUsage(
    loadMeta(storageKey, fallbackStorageKey) ?? emptyMetaMap(),
    text,
    now,
  );
  if (history[history.length - 1] === text) {
    if (fallbackStorageKey && readHistory(storageKey)?.length === 0) {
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
  const pendingRemoteEntriesRef = useRef<PendingRemoteEntry[]>([]);
  const remoteSourceRef = useRef<Set<string> | null>(null);
  if (!historyLoadedRef.current) {
    historyRef.current = loadHistory(storageKey, fallbackStorageKey) ?? [];
    metaRef.current =
      loadMeta(storageKey, fallbackStorageKey) ?? emptyMetaMap();
    pendingRemoteEntriesRef.current = loadPendingRemoteHistory(storageKey);
    remoteSourceRef.current = loadRemoteSource(storageKey);
    historyLoadedRef.current = true;
  }
  const indexRef = useRef<number>(-1);
  const draftRef = useRef<string>('');
  const searchIndexRef = useRef<number>(-1);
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
    historyRef.current = loadHistory(storageKey, fallbackStorageKey) ?? [];
    metaRef.current =
      loadMeta(storageKey, fallbackStorageKey) ?? emptyMetaMap();
    unsavedHistoryRef.current = false;
    indexRef.current = -1;
    draftRef.current = '';
    searchIndexRef.current = -1;
    mutationVersionRef.current++;
    pendingRemoteEntriesRef.current = loadPendingRemoteHistory(storageKey);
    remoteSourceRef.current = loadRemoteSource(storageKey);
    seenRemoteRevisionRef.current = undefined;
  }, [fallbackStorageKey, storageKey]);

  const readCurrentHistory = useCallback(() => {
    if (unsavedHistoryRef.current) return historyRef.current;
    return (
      loadHistory(storageKeyRef.current, fallbackStorageKeyRef.current) ??
      historyRef.current
    );
  }, []);

  const readCurrentMeta = useCallback(() => {
    if (unsavedHistoryRef.current) return metaRef.current;
    return (
      loadMeta(storageKeyRef.current, fallbackStorageKeyRef.current) ??
      metaRef.current
    );
  }, []);

  const getMutationVersion = useCallback(() => mutationVersionRef.current, []);

  const push = useCallback(
    (text: string, { keepLocalOnRemoteMiss = false } = {}) => {
      const now = Date.now();
      const h = readCurrentHistory();
      const nextMeta = recordMetaUsage(readCurrentMeta(), text, now);
      mutationVersionRef.current++;
      if (remoteHistoryEnabledRef.current) {
        const normalized = text.trim();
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
        if (
          unsavedHistoryRef.current ||
          (fallbackStorageKeyRef.current &&
            readHistory(storageKeyRef.current)?.length === 0)
        ) {
          unsavedHistoryRef.current = !saveHistory(
            storageKeyRef.current,
            h,
            MAX_TOTAL_WITH_PINS,
          );
        }
        saveMeta(storageKeyRef.current, nextMeta);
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
      saveMeta(storageKeyRef.current, pruned.meta);
      indexRef.current = -1;
    },
    [readCurrentHistory, readCurrentMeta],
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
      const h = readCurrentHistory().slice();
      const currentMeta = readCurrentMeta();
      const existing = Object.prototype.hasOwnProperty.call(
        currentMeta,
        trimmed,
      )
        ? currentMeta[trimmed]
        : undefined;
      const nextMeta = cloneMetaMap(currentMeta);

      if (pinned) {
        nextMeta[trimmed] = {
          count: existing?.count ?? 1,
          lastUsedAt: existing?.lastUsedAt ?? now,
          pinned: true,
          pinnedAt: now,
        };
        if (!h.some((entry) => entry.trim() === trimmed)) {
          h.push(trimmed);
        }
      } else {
        if (!existing?.pinned) return false;
        nextMeta[trimmed] = {
          count: existing.count,
          lastUsedAt: existing.lastUsedAt,
        };
      }

      mutationVersionRef.current++;
      const pruned = pruneEntriesWithMeta(h, nextMeta, now);
      historyRef.current = pruned.entries;
      metaRef.current = pruned.meta;
      unsavedHistoryRef.current = !saveHistory(
        storageKeyRef.current,
        pruned.entries,
        MAX_TOTAL_WITH_PINS,
      );
      saveMeta(storageKeyRef.current, pruned.meta);
      return true;
    },
    [readCurrentHistory, readCurrentMeta],
  );

  const remove = useCallback(
    (text: string): boolean => {
      const trimmed = text.trim();
      if (trimmed.length === 0) return false;
      const current = readCurrentHistory();
      const currentMeta = readCurrentMeta();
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
      searchIndexRef.current = -1;
      unsavedHistoryRef.current = !saveHistory(
        storageKeyRef.current,
        nextEntries,
        MAX_TOTAL_WITH_PINS,
      );
      saveMeta(storageKeyRef.current, nextMeta);
      return true;
    },
    [readCurrentHistory, readCurrentMeta],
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
      const current = readCurrentHistory();
      const currentMeta = readCurrentMeta();
      const normalizedRevision =
        typeof remoteRevision === 'string' ? remoteRevision.trim() : undefined;
      if (normalizedRevision) {
        seenRemoteRevisionRef.current = normalizedRevision;
      }
      const remoteSet = new Set(remoteEntries);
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
      if (remoteItems) {
        for (const item of remoteItems) {
          remoteMetaByText.set(item.text, item);
          if (item.pinned === true) {
            remotePinnedTexts.add(item.text);
          }
        }
      }

      let merged = [
        ...mergeRemoteInputHistory(
          beforeMerge,
          remoteEntries,
          remoteSourceRef.current === null
            ? null
            : [...remoteSourceRef.current],
        ),
        ...pending.map((entry) => entry.text),
      ].slice(-MAX_HISTORY);

      if (remotePinnedTexts.size > 0) {
        const mergedSet = new Set(merged.map((entry) => entry.trim()));
        const missingPinned = remoteEntries.filter(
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
      if (remoteItems) {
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
            nextMeta[text] = {
              count,
              lastUsedAt,
              ...(remoteItem.pinned ? { pinned: true } : {}),
              ...(remoteItem.pinned && remoteItem.pinnedAt !== undefined
                ? { pinnedAt: remoteItem.pinnedAt }
                : {}),
            };
          } else if (localInfo) {
            nextMeta[text] = localInfo;
          }
        }
      } else {
        for (const [text, localInfo] of Object.entries(currentMeta)) {
          if (mergedTrimmedSet.has(text)) {
            nextMeta[text] = localInfo;
          } else if (localInfo.pinned === true) {
            // Preserve local pins when syncing against legacy v1 daemons.
            nextMeta[text] = localInfo;
            merged = [text, ...merged].slice(-MAX_TOTAL_WITH_PINS);
            mergedTrimmedSet.add(text);
          }
        }
      }

      // Remember only remote entries that survived into this bounded merged
      // window. Older entries evicted by the daemon must not become local-only.
      remoteSourceRef.current = new Set(
        remoteEntries.filter((entry) => merged.includes(entry)),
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
      saveMeta(storageKeyRef.current, nextMeta);
      unsavedHistoryRef.current = !saved;
      metaRef.current = nextMeta;
      if (indexRef.current === -1 || !saved) {
        historyRef.current = merged;
      }
      return true;
    },
    [readCurrentHistory, readCurrentMeta],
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
    searchIndexRef.current = -1;
  }, []);

  const searchReverse = useCallback(
    (query: string): string | null => {
      if (searchIndexRef.current === -1 && indexRef.current === -1) {
        historyRef.current = readCurrentHistory();
      }
      const h = historyRef.current;
      if (h.length === 0 || !query) return null;

      const startIdx =
        searchIndexRef.current === -1
          ? h.length - 1
          : searchIndexRef.current - 1;

      if (startIdx < 0) {
        searchIndexRef.current = -1;
        return null;
      }

      const lowerQuery = query.toLowerCase();
      for (let i = startIdx; i >= 0; i--) {
        if (h[i].toLowerCase().includes(lowerQuery)) {
          searchIndexRef.current = i;
          return h[i];
        }
      }

      searchIndexRef.current = -1;
      return null;
    },
    [readCurrentHistory],
  );

  const getReverseMatches = useCallback(
    (query: string): string[] => {
      const lowerQuery = query.trim().toLowerCase();
      return readCurrentHistory()
        .slice()
        .reverse()
        .filter(
          (item) => !lowerQuery || item.toLowerCase().includes(lowerQuery),
        );
    },
    [readCurrentHistory],
  );

  const getItems = useCallback((): InputHistoryItem[] => {
    return buildItemsFromEntriesAndMeta(
      readCurrentHistory(),
      readCurrentMeta(),
    );
  }, [readCurrentHistory, readCurrentMeta]);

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

  const resetSearch = useCallback(() => {
    searchIndexRef.current = -1;
  }, []);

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
    searchReverse,
    getReverseMatches,
    getItems,
    getRankedMatches,
    getLastEntry,
    resetSearch,
  };
}
