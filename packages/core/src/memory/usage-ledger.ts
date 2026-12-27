/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import lockfile from 'proper-lockfile';
import type { Config } from '../config/config.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { openNoFollow } from '../utils/no-follow-open.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  AUTO_MEMORY_DIRNAME,
  getMemoryRootTrustedAnchor,
  getProjectAutoMemoryRoots,
  getUserAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';
import { resolveTrustedMemoryRoot } from './trusted-memory-filesystem.js';

const log = createDebugLogger('MEMORY_USAGE');
const MAX_LEDGER_BYTES = 8 * 1024 * 1024;
const MAX_LEDGER_ENTRIES = 5000;
const FLUSH_DEBOUNCE_MS = 5000;
const LOCK_RETRIES = 30;
const LOCK_MIN_TIMEOUT_MS = 10;
const LOCK_FACTOR = 1.2;
const LOCK_MAX_TIMEOUT_MS = 180;
export interface MemoryUsage {
  readCount: number;
  lastReadAt: number;
  // Committed recall exposure; consumed by User Dream's cold-archive gate.
  lastSurfacedAt: number;
}
const empty: MemoryUsage = {
  readCount: 0,
  lastReadAt: 0,
  lastSurfacedAt: 0,
};
type Entries = Map<string, MemoryUsage>;
type LedgerScope = 'user' | 'project';
interface PendingBatch {
  scope: LedgerScope;
  anchor: string;
  owner?: ProjectMemoryOwner;
  entries: Entries;
}

async function ledgerPath(
  root: string,
  owner?: ProjectMemoryOwner,
  scope?: LedgerScope,
  capturedAnchor?: string,
) {
  const user = scope ? scope === 'user' : root === getUserAutoMemoryRoot();
  if (!user && path.basename(root) !== AUTO_MEMORY_DIRNAME) return;
  const anchor = capturedAnchor ?? getMemoryRootTrustedAnchor(root, owner);
  const parent = path.dirname(root);
  const dir = await resolveTrustedMemoryRoot(parent, anchor, {
    followRootSymlink: user,
  });
  if (
    !dir ||
    dir !==
      path.resolve(await fs.realpath(anchor), path.relative(anchor, parent))
  )
    return;
  return path.join(dir, user ? 'user-memory-usage.json' : 'memory-usage.json');
}

async function load(file: string) {
  const entries: Entries = new Map();
  const handle = await openNoFollow(file, { nonBlocking: true }).catch(
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'EISDIR') throw new SyntaxError('Invalid memory ledger');
      if (e.code !== 'ENOENT') throw e;
    },
  );
  if (!handle) return { entries, since: Date.now() };
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_LEDGER_BYTES)
      throw new SyntaxError('Invalid memory ledger');
    const data = JSON.parse(await handle.readFile('utf8'));
    // `since` is the ledger observation epoch; consumed by User Dream's
    // 30-day cold-archive gate (#21232).
    if (
      data?.version !== 1 ||
      !Number.isSafeInteger(data.since) ||
      data.since <= 0 ||
      !data.entries ||
      typeof data.entries !== 'object' ||
      Array.isArray(data.entries)
    )
      throw new SyntaxError('Invalid usage schema');
    for (const [key, value] of Object.entries(
      data.entries as Record<string, MemoryUsage>,
    )) {
      if (
        !value ||
        !(Object.keys(empty) as Array<keyof MemoryUsage>).every(
          (k) => Number.isSafeInteger(value[k]) && value[k] >= 0,
        )
      )
        throw new SyntaxError('Invalid usage entry');
      entries.set(key, value);
    }
    return { entries, since: data.since as number };
  } finally {
    await handle.close();
  }
}

function addUsage(entries: Entries, delta: Entries) {
  for (const [key, d] of delta) {
    const previous = entries.get(key) ?? empty;
    entries.delete(key);
    entries.set(key, {
      readCount: previous.readCount + d.readCount,
      lastReadAt: Math.max(previous.lastReadAt, d.lastReadAt),
      lastSurfacedAt: Math.max(previous.lastSurfacedAt, d.lastSurfacedAt),
    });
  }
}

function serializeLedger(since: number, entries: Entries): string {
  let list = [...entries].slice(-MAX_LEDGER_ENTRIES);
  let raw = JSON.stringify({
    version: 1,
    since,
    entries: Object.fromEntries(list),
  });
  while (list.length > 0 && Buffer.byteLength(raw, 'utf8') > MAX_LEDGER_BYTES) {
    list = list.slice(Math.max(1, Math.floor(list.length / 4)));
    raw = JSON.stringify({
      version: 1,
      since,
      entries: Object.fromEntries(list),
    });
  }
  return raw;
}

async function merge(root: string, batch: PendingBatch) {
  const file = await ledgerPath(root, batch.owner, batch.scope, batch.anchor);
  if (!file) return;
  const unlock = await lockfile
    .lock(file, {
      realpath: false,
      onCompromised: (error) => {
        log.warn('Memory usage lock compromised', error);
      },
      retries: {
        retries: LOCK_RETRIES,
        minTimeout: LOCK_MIN_TIMEOUT_MS,
        factor: LOCK_FACTOR,
        randomize: true,
        maxTimeout: LOCK_MAX_TIMEOUT_MS,
      },
    })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ELOCKED') throw error;
      // Only retry a failed acquisition. A failed unlock may follow a committed write.
      const queued = pending.get(root) ?? {
        scope: batch.scope,
        anchor: batch.anchor,
        owner: batch.owner,
        entries: new Map<string, MemoryUsage>(),
      };
      addUsage(queued.entries, batch.entries);
      pending.set(root, queued);
      timer ??= setTimeout(
        () => void flushMemoryUsage(),
        FLUSH_DEBOUNCE_MS,
      ).unref();
      log.warn('Memory usage flush deferred', error);
    });
  if (!unlock) return;
  try {
    const { entries, since } = await load(file).catch(
      async (error: unknown) => {
        if (!(error instanceof SyntaxError)) throw error;
        await fs.rename(file, `${file}.${randomUUID()}.corrupted`);
        return { entries: new Map<string, MemoryUsage>(), since: Date.now() };
      },
    );
    addUsage(entries, batch.entries);
    await atomicWriteFile(file, serializeLedger(since, entries), {
      encoding: 'utf-8',
      noFollow: true,
    });
  } finally {
    await unlock();
  }
}

const pending = new Map<string, PendingBatch>();
const rootWrites = new Map<string, Promise<void>>();
let timer: ReturnType<typeof setTimeout> | undefined;
export function flushMemoryUsage(): Promise<void> {
  if (pending.size > 0) {
    clearTimeout(timer);
    timer = undefined;
    const batches = [...pending];
    pending.clear();
    for (const [root, batch] of batches) {
      const previous = rootWrites.get(root) ?? Promise.resolve();
      const next = previous.then(() =>
        merge(root, batch).catch((error: unknown) =>
          log.warn('Memory usage unavailable', error),
        ),
      );
      const tracked = next.finally(() => {
        if (rootWrites.get(root) === tracked) rootWrites.delete(root);
      });
      rootWrites.set(root, tracked);
    }
  }
  return Promise.all(rootWrites.values()).then(() => undefined);
}
export async function readMemoryUsage(
  root: string,
  owner?: ProjectMemoryOwner,
  scope?: LedgerScope,
) {
  const keyRoot = path.resolve(root);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      let inFlight: Promise<void> | undefined;
      while ((inFlight = rootWrites.get(keyRoot))) {
        await inFlight;
      }
      const batch = pending.get(keyRoot);
      const resolvedScope =
        scope ??
        batch?.scope ??
        (keyRoot === path.resolve(getUserAutoMemoryRoot())
          ? 'user'
          : 'project');
      const file = await ledgerPath(
        keyRoot,
        owner ?? batch?.owner,
        resolvedScope,
        batch?.anchor,
      );
      if (!file) {
        return { entries: new Map<string, MemoryUsage>(), since: Date.now() };
      }
      const loaded = await load(file);
      if (batch && pending.get(keyRoot) !== batch && attempt === 0) continue;
      const current = pending.get(keyRoot);
      if (current) addUsage(loaded.entries, current.entries);
      return loaded;
    }
  } catch (error) {
    log.warn('Cannot read memory usage', error);
  }
  return { entries: new Map<string, MemoryUsage>(), since: Date.now() };
}

function relativeTopicPath(root: string, file: string): string | undefined {
  const toRelative = (base: string, target: string) => {
    const rel = path.relative(base, target).split(path.sep).join('/');
    return !rel ||
      rel === '..' ||
      rel.startsWith('../') ||
      path.isAbsolute(rel) ||
      /^archive\//i.test(rel)
      ? undefined
      : rel;
  };
  const literal = toRelative(root, file);
  if (literal) return literal;
  try {
    return toRelative(realpathSync(root), realpathSync(file));
  } catch {
    return undefined;
  }
}

export class MemoryUsageRecorder {
  private readonly seen = new Set<string>();
  beginTurn() {
    this.seen.clear();
  }
  record(config: Config, file: string, kind: 'read' | 'surfaced') {
    if (
      !config.getAutoMemoryPrompt?.() ||
      !file.endsWith('.md') ||
      path.basename(file).toLowerCase() === 'memory.md'
    )
      return;
    const owner = config.getProjectMemoryOwner?.();
    const userRoot = path.resolve(getUserAutoMemoryRoot());
    const candidates: Array<{ root: string; scope: LedgerScope }> = [
      { root: userRoot, scope: 'user' },
    ];
    const seenRoots = new Set<string>([userRoot]);
    const trusted = config.isTrustedFolder?.() ?? false;
    for (const projectRoot of getProjectAutoMemoryRoots(
      config.getProjectRoot(),
      trusted,
      owner,
    )) {
      if (path.basename(projectRoot) !== AUTO_MEMORY_DIRNAME) continue;
      const resolved = path.resolve(projectRoot);
      if (seenRoots.has(resolved)) continue;
      seenRoots.add(resolved);
      candidates.push({ root: resolved, scope: 'project' });
    }
    for (const { root, scope } of candidates) {
      const relative = relativeTopicPath(root, file);
      if (!relative) continue;
      const key = `${kind}\0${root}\0${relative}`;
      if (this.seen.has(key)) return;
      this.seen.add(key);
      const batch = pending.get(root) ?? {
        scope,
        anchor:
          scope === 'user'
            ? path.dirname(root)
            : getMemoryRootTrustedAnchor(root, owner),
        owner: scope === 'project' ? owner : undefined,
        entries: new Map<string, MemoryUsage>(),
      };
      const usage = batch.entries.get(relative) ?? { ...empty };
      if (kind === 'read') {
        usage.readCount++;
        usage.lastReadAt = Date.now();
      } else {
        usage.lastSurfacedAt = Date.now();
      }
      batch.entries.set(relative, usage);
      pending.set(root, batch);
      timer ??= setTimeout(
        () => void flushMemoryUsage(),
        FLUSH_DEBOUNCE_MS,
      ).unref();
      return;
    }
  }
}
