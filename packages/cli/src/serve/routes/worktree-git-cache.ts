/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as path from 'node:path';
import type { GitWorkingTreeStatus } from '@qwen-code/qwen-code-core';
import {
  realpathOrAsync,
  setBoundedLru,
  statSigAsync,
  touchLru,
} from '@qwen-code/serve/support/serve/stat-cache-utils.js';

/**
 * Bounded cache window for linked-worktree `GET /workspaces/:workspace/git`
 * status probes. Git metadata changes (`HEAD`, `index`, current branch ref,
 * `logs/HEAD`, `packed-refs`, `refs/stash`, merge/rebase sentinels) and
 * daemon git write routes invalidate immediately inside this window; the TTL
 * bounds visibility of purely unstaged working-tree edits.
 */
export const WORKTREE_GIT_CACHE_TTL_MS = 10_000;

/**
 * Bounded cache window for `isBranchWorktreeCreationSupported` probes, which
 * are keyed by `(repoTop, checkoutCwd, headCommit, branch, worktreeRoot)`.
 */
export const WORKTREE_SUPPORT_CACHE_TTL_MS = 30_000;

export const WORKTREE_GIT_CACHE_MAX_ENTRIES = 64;

const MAX_GIT_META_FILE_BYTES = 4096;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_UPSTREAM_PATH_MEMO_ENTRIES = 64;
const OPEN_NOFOLLOW_NONBLOCK_FLAGS =
  fs.constants.O_RDONLY |
  (fs.constants.O_NOFOLLOW ?? 0) |
  (fs.constants.O_NONBLOCK ?? 0);

const GIT_OPERATION_SENTINELS = [
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
] as const;

export interface WorktreeGitStatusSnapshot {
  status: GitWorkingTreeStatus | null;
  computedAt: number;
}

export type WorktreeGitMetaFingerprintResult =
  | { kind: 'ok'; fingerprint: string; commonDir: string }
  | { kind: 'not-a-repo' }
  | { kind: 'unreadable' };

type StatusSlot =
  | {
      kind: 'value';
      value: WorktreeGitStatusSnapshot;
      fingerprint: string | null;
      commonDir: string | null;
      realCwd: string | null;
      expiresAt: number;
    }
  | { kind: 'promise'; promise: Promise<WorktreeGitStatusSnapshot> };

type SupportSlot =
  | {
      kind: 'value';
      value: boolean;
      repoTop: string | null;
      checkoutCwd: string | null;
      expiresAt: number;
    }
  | {
      kind: 'promise';
      promise: Promise<boolean>;
      repoTop: string | null;
      checkoutCwd: string | null;
    };

async function readBoundedTextFile(
  filePath: string,
  maxBytes = MAX_GIT_META_FILE_BYTES,
): Promise<string | null> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, OPEN_NOFOLLOW_NONBLOCK_FLAGS);
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) {
      return null;
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await handle.read(
        buf,
        offset,
        st.size - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

type ResolveGitDirsResult =
  | { kind: 'ok'; gitDir: string; commonDir: string }
  | { kind: 'not-a-repo' }
  | { kind: 'unreadable' };

async function resolveGitDirsAsync(cwd: string): Promise<ResolveGitDirsResult> {
  let current = path.resolve(cwd);
  for (;;) {
    const dotGit = path.join(current, '.git');
    let st: fs.Stats | undefined;
    try {
      st = await fs.promises.lstat(dotGit);
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { kind: 'unreadable' };
      }
      st = undefined;
    }
    if (st) {
      if (st.isDirectory()) {
        const realGitDir = await realpathOrAsync(dotGit);
        return { kind: 'ok', gitDir: realGitDir, commonDir: realGitDir };
      }
      if (st.isFile()) {
        const raw = await readBoundedTextFile(dotGit);
        if (!raw) return { kind: 'unreadable' };
        const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? '';
        if (!firstLine.startsWith('gitdir:')) return { kind: 'unreadable' };
        const target = firstLine.slice('gitdir:'.length).trim();
        if (!target) return { kind: 'unreadable' };
        const gitDir = await realpathOrAsync(path.resolve(current, target));
        const commondirRaw = await readBoundedTextFile(
          path.join(gitDir, 'commondir'),
        );
        const commondirLine = commondirRaw?.split(/\r?\n/, 1)[0]?.trim();
        const commonDir = commondirLine
          ? await realpathOrAsync(path.resolve(gitDir, commondirLine))
          : gitDir;
        return { kind: 'ok', gitDir, commonDir };
      }
      // Symlinked or special `.git` entry: fail closed rather than caching
      // without a verified metadata fingerprint.
      return { kind: 'unreadable' };
    }
    const parent = path.dirname(current);
    if (parent === current) return { kind: 'not-a-repo' };
    current = parent;
  }
}

function parseSafeHeadRef(headContent: string): string | null {
  const firstLine = headContent.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!firstLine.startsWith('ref:')) return null;
  const refName = firstLine.slice('ref:'.length).trim();
  if (
    !refName.startsWith('refs/') ||
    refName.includes('..') ||
    refName.includes('\0') ||
    path.isAbsolute(refName)
  ) {
    return null;
  }
  return refName;
}

function parseGitConfigValue(raw: string): string {
  let out = '';
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === '\\' && i + 1 < raw.length) {
        out += raw[++i];
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === '#' || ch === ';') break;
    out += ch;
  }
  return out.trim();
}

function parseGitConfigSectionHeader(
  header: string,
): { section: string; subsection?: string } | null {
  const quoted = /^([A-Za-z0-9-]+)[ \t]+"((?:[^"\\]|\\.)*)"$/.exec(header);
  if (quoted) {
    return {
      section: quoted[1]!.toLowerCase(),
      subsection: quoted[2]!.replace(/\\(.)/g, '$1'),
    };
  }
  const legacy = /^([A-Za-z0-9-]+)\.(.+)$/.exec(header);
  if (legacy) {
    return { section: legacy[1]!.toLowerCase(), subsection: legacy[2]! };
  }
  const plain = /^([A-Za-z0-9-]+)$/.exec(header);
  return plain ? { section: plain[1]!.toLowerCase() } : null;
}

function parseBranchUpstreamFromConfig(
  configText: string,
  branchName: string,
): { remote?: string; merge?: string } | null {
  let inBranch = false;
  let remote: string | undefined;
  let merge: string | undefined;
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    if (line.startsWith('[')) {
      const close = line.indexOf(']');
      const header = line.slice(1, close === -1 ? undefined : close).trim();
      const parsedHeader = parseGitConfigSectionHeader(header);
      inBranch =
        parsedHeader?.section === 'branch' &&
        parsedHeader.subsection === branchName;
      continue;
    }
    if (!inBranch) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const value = parseGitConfigValue(line.slice(eq + 1));
    if (key === 'remote') remote = value;
    // Git resolves @{upstream} from the first branch.<name>.merge entry.
    else if (key === 'merge' && merge === undefined) merge = value;
  }
  return remote || merge ? { remote, merge } : null;
}

function deriveUpstreamRefPath(
  commonDir: string,
  headRef: string | null,
  configTexts: ReadonlyArray<string | null>,
): string | null {
  if (!headRef || !headRef.startsWith('refs/heads/')) return null;
  const branchName = headRef.slice('refs/heads/'.length);
  let remote: string | undefined;
  let merge: string | undefined;
  for (const text of configTexts) {
    if (!text) continue;
    const parsed = parseBranchUpstreamFromConfig(text, branchName);
    if (!parsed) continue;
    if (parsed.remote !== undefined) remote = parsed.remote;
    if (parsed.merge !== undefined) merge = parsed.merge;
  }
  if (!remote || !merge) return null;
  let refName: string;
  if (remote === '.') {
    refName = merge;
  } else {
    if (!/^[A-Za-z0-9._-]+$/.test(remote)) return null;
    if (!merge.startsWith('refs/heads/')) return null;
    refName = `refs/remotes/${remote}/${merge.slice('refs/heads/'.length)}`;
  }
  if (
    !refName.startsWith('refs/') ||
    refName.includes('..') ||
    refName.includes('\0') ||
    path.isAbsolute(refName)
  ) {
    return null;
  }
  return path.join(commonDir, refName);
}

interface UpstreamPathMemoEntry {
  configSig: string;
  upstreamRefPath: string | null;
}

const upstreamPathMemo = new Map<string, UpstreamPathMemoEntry>();

async function readConfigSignatures(
  configPaths: readonly string[],
): Promise<{ sigs: string[]; joined: string } | null> {
  try {
    const sigs = await Promise.all(
      configPaths.map((configPath) => statSigAsync(configPath, false)),
    );
    return { sigs, joined: sigs.join('|') };
  } catch {
    return null;
  }
}

async function resolveUpstreamRefPath(
  commonDir: string,
  gitDir: string,
  headRef: string | null,
): Promise<{
  upstreamRefPath: string | null;
  configSigs: string[] | null;
}> {
  const commonConfigPath = path.join(commonDir, 'config');
  const worktreeConfigPath = path.join(gitDir, 'config.worktree');
  const configSignatures = await readConfigSignatures([
    commonConfigPath,
    worktreeConfigPath,
  ]);
  const configSig = configSignatures?.joined ?? null;
  const configSigs = configSignatures?.sigs ?? null;
  const memoKey = `${commonDir}\0${gitDir}\0${headRef ?? ''}`;
  if (configSig !== null) {
    const memo = upstreamPathMemo.get(memoKey);
    if (memo && memo.configSig === configSig) {
      touchLru(upstreamPathMemo, memoKey, memo);
      return { upstreamRefPath: memo.upstreamRefPath, configSigs };
    }
  }
  const [commonConfig, worktreeConfig] = await Promise.all([
    readBoundedTextFile(commonConfigPath, MAX_GIT_CONFIG_BYTES),
    readBoundedTextFile(worktreeConfigPath, MAX_GIT_CONFIG_BYTES),
  ]);
  const upstreamRefPath = deriveUpstreamRefPath(commonDir, headRef, [
    commonConfig,
    worktreeConfig,
  ]);
  if (configSig !== null) {
    setBoundedLru(
      upstreamPathMemo,
      memoKey,
      { configSig, upstreamRefPath },
      MAX_UPSTREAM_PATH_MEMO_ENTRIES,
    );
  }
  return { upstreamRefPath, configSigs };
}

export async function readWorktreeGitMetaFingerprint(
  gitCwd: string,
): Promise<WorktreeGitMetaFingerprintResult> {
  const dirs = await resolveGitDirsAsync(gitCwd);
  if (dirs.kind !== 'ok') {
    return dirs;
  }
  const { gitDir, commonDir } = dirs;
  const headPath = path.join(gitDir, 'HEAD');
  const headContent = await readBoundedTextFile(headPath);
  if (headContent === null) {
    return { kind: 'unreadable' };
  }
  const headRef = parseSafeHeadRef(headContent);
  const { upstreamRefPath, configSigs } = await resolveUpstreamRefPath(
    commonDir,
    gitDir,
    headRef,
  );
  if (configSigs === null) {
    return { kind: 'unreadable' };
  }
  const pathsBeforeConfig = [
    headPath,
    path.join(gitDir, 'index'),
    path.join(gitDir, 'logs', 'HEAD'),
    path.join(commonDir, 'packed-refs'),
    path.join(commonDir, 'refs', 'stash'),
  ];
  const pathsAfterConfig = [
    path.join(commonDir, 'info', 'exclude'),
    path.join(commonDir, 'reftable', 'tables.list'),
    path.join(gitDir, 'reftable', 'tables.list'),
    ...GIT_OPERATION_SENTINELS.map((name) => path.join(gitDir, name)),
    ...(headRef ? [path.join(commonDir, headRef)] : []),
    ...(upstreamRefPath ? [upstreamRefPath] : []),
  ];
  try {
    const [beforeSigs, afterSigs] = await Promise.all([
      Promise.all(
        pathsBeforeConfig.map((target) => statSigAsync(target, false)),
      ),
      Promise.all(
        pathsAfterConfig.map((target) => statSigAsync(target, false)),
      ),
    ]);
    const sigs = [...beforeSigs, ...configSigs, ...afterSigs];
    return {
      kind: 'ok',
      commonDir,
      fingerprint: `${gitDir}\0${headContent.trim()}\0${sigs.join('|')}`,
    };
  } catch {
    return { kind: 'unreadable' };
  }
}

export class WorktreeGitCache {
  private readonly statusCache = new Map<string, StatusSlot>();
  private readonly supportCache = new Map<string, SupportSlot>();
  private epoch = 0;

  async getStatus(
    gitCwd: string,
    load: () => Promise<WorktreeGitStatusSnapshot>,
    force = false,
  ): Promise<WorktreeGitStatusSnapshot> {
    const existing = this.statusCache.get(gitCwd);
    if (existing?.kind === 'promise') {
      touchLru(this.statusCache, gitCwd, existing);
      return existing.promise;
    }

    const preFingerprint = await readWorktreeGitMetaFingerprint(gitCwd);
    const current = this.statusCache.get(gitCwd);
    if (current?.kind === 'promise') {
      touchLru(this.statusCache, gitCwd, current);
      return current.promise;
    }
    if (
      !force &&
      current?.kind === 'value' &&
      preFingerprint.kind !== 'unreadable'
    ) {
      const expectedFingerprint =
        preFingerprint.kind === 'ok' ? preFingerprint.fingerprint : null;
      if (
        current.expiresAt > Date.now() &&
        current.fingerprint === expectedFingerprint
      ) {
        touchLru(this.statusCache, gitCwd, current);
        return current.value;
      }
      this.statusCache.delete(gitCwd);
    }

    const epochBefore = this.epoch;
    const promise = (async () => {
      const [snapshot, realCwd] = await Promise.all([
        load(),
        preFingerprint.kind === 'ok' ? realpathOrAsync(gitCwd) : null,
      ]);
      return { snapshot, realCwd };
    })();
    const resultPromise = promise.then(({ snapshot }) => snapshot);
    const slot: StatusSlot = { kind: 'promise', promise: resultPromise };
    setBoundedLru(
      this.statusCache,
      gitCwd,
      slot,
      WORKTREE_GIT_CACHE_MAX_ENTRIES,
    );
    void promise.then(
      ({ snapshot, realCwd }) => {
        if (this.statusCache.get(gitCwd) !== slot) {
          return;
        }
        if (
          this.epoch === epochBefore &&
          preFingerprint.kind !== 'unreadable' &&
          snapshot.status !== null
        ) {
          setBoundedLru(
            this.statusCache,
            gitCwd,
            {
              kind: 'value',
              value: snapshot,
              fingerprint:
                preFingerprint.kind === 'ok'
                  ? preFingerprint.fingerprint
                  : null,
              commonDir:
                preFingerprint.kind === 'ok' ? preFingerprint.commonDir : null,
              realCwd,
              expiresAt: Date.now() + WORKTREE_GIT_CACHE_TTL_MS,
            },
            WORKTREE_GIT_CACHE_MAX_ENTRIES,
          );
        } else {
          this.statusCache.delete(gitCwd);
        }
      },
      () => {
        if (this.statusCache.get(gitCwd) === slot) {
          this.statusCache.delete(gitCwd);
        }
      },
    );
    return resultPromise;
  }

  getSupport(
    key: string,
    repoTop: string | null,
    checkoutCwd: string | null,
    load: () => Promise<boolean>,
    force = false,
  ): Promise<boolean> {
    const cached = this.supportCache.get(key);
    if (cached) {
      touchLru(this.supportCache, key, cached);
      if (cached.kind === 'promise') return cached.promise;
      if (!force && cached.expiresAt > Date.now()) {
        return Promise.resolve(cached.value);
      }
    }
    const epochBefore = this.epoch;
    const promise = load();
    const slot: SupportSlot = {
      kind: 'promise',
      promise,
      repoTop,
      checkoutCwd,
    };
    setBoundedLru(this.supportCache, key, slot, WORKTREE_GIT_CACHE_MAX_ENTRIES);
    void promise.then(
      (value) => {
        if (this.supportCache.get(key) !== slot) {
          return;
        }
        if (this.epoch === epochBefore) {
          setBoundedLru(
            this.supportCache,
            key,
            {
              kind: 'value',
              value,
              repoTop,
              checkoutCwd,
              expiresAt: Date.now() + WORKTREE_SUPPORT_CACHE_TTL_MS,
            },
            WORKTREE_GIT_CACHE_MAX_ENTRIES,
          );
        } else {
          this.supportCache.delete(key);
        }
      },
      () => {
        if (this.supportCache.get(key) === slot) {
          this.supportCache.delete(key);
        }
      },
    );
    return promise;
  }

  async invalidate(cwd?: string): Promise<void> {
    this.epoch += 1;
    if (!cwd) {
      this.statusCache.clear();
      this.supportCache.clear();
      return;
    }
    const resolved = path.resolve(cwd);
    const [realCwd, dirs] = await Promise.all([
      realpathOrAsync(resolved),
      resolveGitDirsAsync(resolved),
    ]);
    const targetCommonDir = dirs.kind === 'ok' ? dirs.commonDir : null;
    for (const [key, entry] of this.statusCache.entries()) {
      const sameKey = key === cwd || key === resolved || key === realCwd;
      if (entry.kind === 'promise') {
        if (sameKey) this.statusCache.delete(key);
        continue;
      }
      const sameReal = entry.realCwd !== null && entry.realCwd === realCwd;
      const sameCommon =
        targetCommonDir !== null &&
        entry.commonDir !== null &&
        entry.commonDir === targetCommonDir;
      if (sameKey || sameReal || sameCommon) {
        this.statusCache.delete(key);
      }
    }
    const supportSlotMatches = (
      repoTop: string | null,
      checkoutCwd: string | null,
    ): boolean => {
      if (repoTop !== null && (repoTop === resolved || repoTop === realCwd)) {
        return true;
      }
      if (checkoutCwd !== null) {
        const candidate = path.resolve(checkoutCwd);
        if (candidate === resolved || candidate === realCwd) {
          return true;
        }
      }
      return false;
    };
    for (const [key, entry] of this.supportCache.entries()) {
      if (supportSlotMatches(entry.repoTop, entry.checkoutCwd)) {
        this.supportCache.delete(key);
      }
    }
  }

  clear(): void {
    this.epoch += 1;
    this.statusCache.clear();
    this.supportCache.clear();
  }
}

const activeWorktreeGitCaches = new Set<WeakRef<WorktreeGitCache>>();

export function registerWorktreeGitCache(cache: WorktreeGitCache): void {
  activeWorktreeGitCaches.add(new WeakRef(cache));
}

export async function invalidateWorktreeGitCache(cwd?: string): Promise<void> {
  const live: WorktreeGitCache[] = [];
  for (const ref of activeWorktreeGitCaches) {
    const cache = ref.deref();
    if (!cache) {
      activeWorktreeGitCaches.delete(ref);
    } else {
      live.push(cache);
    }
  }
  await Promise.all(live.map((cache) => cache.invalidate(cwd)));
}
