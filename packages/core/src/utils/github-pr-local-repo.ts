/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { findGitRoot, readFirstLineNoFollow } from './gitUtils.js';
import { parseGitHubPullRequestTarget } from './github-pr-actions.js';
import {
  canonicalGhRepoArg,
  canonicalGhRepoHost,
  ghEnv,
  isSafeGhRepoArg,
  normalizeRemoteToWebUrl,
  parsePullRequestViewUrlParts,
  pullRequestViewUrl,
} from './github-prs.js';

const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_GIT_CONFIG_REMOTE_CACHE_ENTRIES = 128;
const GIT_CONFIG_RACY_WINDOW_MS = 50;
const DEFAULT_REMOTE_PRIORITY = ['upstream', 'github', 'origin'] as const;

export interface ResolvedLocalGitHubRepo {
  host: string;
  owner: string;
  repo: string;
  /**
   * True when pinned by `remote.<name>.gh-resolved` (`gh repo set-default`),
   * false when inferred from remote priority (`upstream` / `github` / `origin`).
   */
  explicitlyResolved: boolean;
}

export interface DirectDecisionTarget {
  url: string;
  host: string;
  /**
   * True when the repository was explicitly named (`--repo`, `GH_REPO`, or
   * `gh-resolved`), false when inferred from remote priority where a fork
   * checkout could still resolve to its parent via `gh pr view`.
   */
  authoritative: boolean;
}

interface ParsedGitConfigRemote {
  name: string;
  urls: string[];
  ghResolved?: string;
  ghResolvedCount: number;
}

interface ParsedGitConfigRemotes {
  ambiguous: boolean;
  remotes: ParsedGitConfigRemote[];
}

interface CachedGitConfigRemotes {
  stamp: string;
  parsed: ParsedGitConfigRemotes;
}

const gitConfigRemotesCache = new Map<string, CachedGitConfigRemotes>();

export function resetLocalGitHubRepoConfigCacheForTesting(): void {
  gitConfigRemotesCache.clear();
}

function unescapeGitConfigText(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else out += next;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function parseGitConfigValue(rawValue: string): string | undefined {
  let inQuotes = false;
  let out = '';
  for (let i = 0; i < rawValue.length; i += 1) {
    const ch = rawValue[i]!;
    if (ch === '\\') {
      if (i + 1 >= rawValue.length) return undefined;
      const next = rawValue[i + 1]!;
      if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else out += next;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === '#' || ch === ';')) {
      break;
    }
    out += ch;
  }
  if (inQuotes) return undefined;
  return out.trim();
}

function parseGitConfigRemotes(content: string): ParsedGitConfigRemotes {
  const byName = new Map<string, ParsedGitConfigRemote>();
  let currentRemote: ParsedGitConfigRemote | undefined;
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }
    if (trimmed.startsWith('[')) {
      currentRemote = undefined;
      const headerMatch =
        /^\[([A-Za-z0-9-]+)(?:\s+"((?:\\.|[^"\\])*)")?\]\s*(?:[#;].*)?$/.exec(
          trimmed,
        );
      if (!headerMatch) {
        // Complex or inline-entry section header: bail out to `gh`.
        return { ambiguous: true, remotes: [] };
      }
      const section = headerMatch[1]!.toLowerCase();
      if (
        section === 'include' ||
        section === 'includeif' ||
        section === 'url'
      ) {
        return { ambiguous: true, remotes: [] };
      }
      if (section === 'remote' && headerMatch[2] !== undefined) {
        const name = unescapeGitConfigText(headerMatch[2]);
        let entry = byName.get(name);
        if (!entry) {
          entry = { name, urls: [], ghResolvedCount: 0 };
          byName.set(name, entry);
        }
        currentRemote = entry;
      }
      continue;
    }
    if (!currentRemote) continue;
    const eq = rawLine.indexOf('=');
    if (eq === -1) continue;
    const key = rawLine.slice(0, eq).trim().toLowerCase();
    if (key !== 'url' && key !== 'gh-resolved') continue;
    const value = parseGitConfigValue(rawLine.slice(eq + 1));
    if (value === undefined) {
      return { ambiguous: true, remotes: [] };
    }
    if (key === 'url') {
      if (value.length > 0) currentRemote.urls.push(value);
    } else if (value.length > 0) {
      currentRemote.ghResolved = value;
      currentRemote.ghResolvedCount += 1;
    }
  }

  return { ambiguous: false, remotes: Array.from(byName.values()) };
}

function parseRemoteUrlToRepoIdentity(
  rawUrl: string,
): { host: string; owner: string; repo: string } | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || /^http:\/\//i.test(trimmed)) return undefined;
  const webUrl = normalizeRemoteToWebUrl(trimmed);
  if (!webUrl || !webUrl.startsWith('https://')) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(webUrl);
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password) return undefined;
  const host = canonicalGhRepoHost(parsed.host);
  if (!host) return undefined;
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length !== 2) return undefined;
  const [owner, repo] = segments as [string, string];
  if (!isSafeGhRepoArg(`${owner}/${repo}`)) return undefined;
  if (
    !parsePullRequestViewUrlParts(`https://${host}/${owner}/${repo}/pull/1`)
  ) {
    return undefined;
  }
  return { host, owner, repo };
}

export function normalizeGhHostEnv(
  raw: string | undefined,
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || /^http:\/\//i.test(trimmed)) return undefined;
  try {
    const withScheme = /^https:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const parsed = new URL(withScheme);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    const host = canonicalGhRepoHost(parsed.host);
    return host || undefined;
  } catch {
    return undefined;
  }
}

interface GitConfigLayout {
  gitDir: string;
  commonConfigPath: string;
  worktreeConfigPath?: string;
}

async function resolveGitConfigLayout(
  gitRoot: string,
): Promise<GitConfigLayout | undefined> {
  const dotGit = path.join(gitRoot, '.git');
  let dotGitStat: Awaited<ReturnType<typeof fsPromises.lstat>>;
  try {
    dotGitStat = await fsPromises.lstat(dotGit);
  } catch {
    return undefined;
  }
  let gitDir: string;
  if (dotGitStat.isDirectory()) {
    gitDir = dotGit;
  } else if (dotGitStat.isFile()) {
    const line = await readFirstLineNoFollow(dotGit);
    if (line === null) return undefined;
    const cleaned = line.endsWith('\r') ? line.slice(0, -1) : line;
    const match = /^gitdir: (.+)$/.exec(cleaned);
    if (!match?.[1] || match[1].includes('\0')) return undefined;
    const target = match[1];
    if (target.trim() !== target) return undefined;
    gitDir = path.resolve(gitRoot, target);
    try {
      const targetStat = await fsPromises.lstat(gitDir);
      if (!targetStat.isDirectory()) return undefined;
    } catch {
      return undefined;
    }
  } else {
    return undefined;
  }

  let commonDir = gitDir;
  const commonDirLine = await readFirstLineNoFollow(
    path.join(gitDir, 'commondir'),
  );
  if (commonDirLine !== null) {
    const trimmed = commonDirLine.trim();
    if (!trimmed || trimmed.includes('\0')) return undefined;
    commonDir = path.resolve(gitDir, trimmed);
  }

  const worktreeConfigPath = path.join(gitDir, 'config.worktree');
  let hasWorktreeConfig = false;
  try {
    await fsPromises.lstat(worktreeConfigPath);
    hasWorktreeConfig = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
  }

  return {
    gitDir,
    commonConfigPath: path.join(commonDir, 'config'),
    ...(hasWorktreeConfig ? { worktreeConfigPath } : {}),
  };
}

async function resolveGitConfigPath(
  gitRoot: string,
): Promise<string | undefined> {
  const layout = await resolveGitConfigLayout(gitRoot);
  if (!layout) return undefined;
  // Per-worktree config can override remotes (including in the main worktree
  // when extensions.worktreeConfig is enabled); defer to `gh`.
  if (layout.worktreeConfigPath !== undefined) return undefined;
  return layout.commonConfigPath;
}

const MAX_GIT_CONFIG_INCLUDE_DEPTH = 8;
const MAX_GIT_CONFIG_INCLUDE_FILES = 32;

interface ParsedGitConfigIncludes {
  paths: string[];
  conditional: boolean;
  unsupportedConditional: boolean;
}

function parseGitConfigIncludes(
  content: string,
): ParsedGitConfigIncludes | undefined {
  const paths: string[] = [];
  let section = '';
  let conditional = false;
  let unsupportedConditional = false;
  for (const rawLine of content.split(/\r?\n/)) {
    if (/\\\s*$/.test(rawLine)) return undefined;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }
    if (trimmed.startsWith('[')) {
      const headerMatch =
        /^\[([A-Za-z0-9-]+)(?:\s+"((?:\\.|[^"\\])*)")?\]\s*(?:[#;].*)?$/.exec(
          trimmed,
        );
      if (!headerMatch) return undefined;
      section = headerMatch[1]!.toLowerCase();
      if (section === 'includeif') {
        conditional = true;
        const condition = headerMatch[2];
        if (
          condition === undefined ||
          !/^(?:onbranch:|gitdir:|gitdir\/i:)/i.test(condition)
        ) {
          unsupportedConditional = true;
        }
      }
      continue;
    }
    if (section !== 'include' && section !== 'includeif') continue;
    const eq = rawLine.indexOf('=');
    if (eq === -1) continue;
    if (rawLine.slice(0, eq).trim().toLowerCase() !== 'path') continue;
    const value = parseGitConfigValue(rawLine.slice(eq + 1));
    if (value === undefined) return undefined;
    if (value.length > 0) paths.push(value);
  }
  return { paths, conditional, unsupportedConditional };
}

function expandConfigIncludePath(
  rawPath: string,
  configDir: string,
  home: string | undefined,
): string | undefined {
  if (rawPath === '~' || rawPath.startsWith('~/')) {
    if (!home) return undefined;
    return rawPath === '~' ? home : path.join(home, rawPath.slice(2));
  }
  if (rawPath.startsWith('~') || rawPath.startsWith('%(prefix)/')) {
    return undefined;
  }
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(configDir, rawPath);
}

async function readGitConfigFileContent(
  filePath: string,
): Promise<
  { kind: 'ok'; content: string } | { kind: 'missing' } | { kind: 'unreadable' }
> {
  let fh: fsPromises.FileHandle;
  try {
    fh = await fsPromises.open(
      filePath,
      (fsConstants.O_RDONLY ?? 0) |
        (fsConstants.O_NOFOLLOW ?? 0) |
        (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'unreadable' };
  }
  try {
    const stat = await fh.stat({ bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_GIT_CONFIG_BYTES)) {
      return { kind: 'unreadable' };
    }
    const maxRead = MAX_GIT_CONFIG_BYTES + 1;
    const buf = Buffer.allocUnsafe(maxRead);
    let offset = 0;
    while (offset < maxRead) {
      const { bytesRead } = await fh.read(
        buf,
        offset,
        maxRead - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_GIT_CONFIG_BYTES) return { kind: 'unreadable' };
    return { kind: 'ok', content: buf.toString('utf8', 0, offset) };
  } catch {
    return { kind: 'unreadable' };
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Content fingerprint of the local Git config and its `[include]` files for
 * scoping fallback caches when no single repository can be resolved. Returns
 * undefined when the config graph cannot be scanned, so callers keep issuing
 * unique scopes and never reuse another repository's cached response.
 */
export async function getLocalGitHubRepoConfigStamp(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return undefined;
  const layout = await resolveGitConfigLayout(gitRoot);
  if (!layout) return undefined;
  const home = env?.['HOME'] ?? process.env['HOME'] ?? homedir();
  const hash = createHash('sha256');
  const visited = new Set<string>();
  let hasConditionalInclude = false;
  const pending: Array<{ filePath: string; depth: number }> = [
    { filePath: layout.commonConfigPath, depth: 0 },
  ];
  if (layout.worktreeConfigPath !== undefined) {
    pending.push({ filePath: layout.worktreeConfigPath, depth: 0 });
  }
  while (pending.length > 0) {
    const current = pending.shift()!;
    const resolvedPath = path.resolve(current.filePath);
    if (visited.has(resolvedPath)) continue;
    visited.add(resolvedPath);
    if (
      visited.size > MAX_GIT_CONFIG_INCLUDE_FILES ||
      current.depth > MAX_GIT_CONFIG_INCLUDE_DEPTH
    ) {
      return undefined;
    }
    const read = await readGitConfigFileContent(resolvedPath);
    if (read.kind === 'unreadable') return undefined;
    hash.update(resolvedPath).update('\0');
    if (read.kind === 'missing') {
      hash.update('missing').update('\n');
      continue;
    }
    hash.update(read.content).update('\n');
    const includes = parseGitConfigIncludes(read.content);
    if (includes === undefined || includes.unsupportedConditional) {
      return undefined;
    }
    if (includes.conditional) hasConditionalInclude = true;
    for (const rawInclude of includes.paths) {
      const expanded = expandConfigIncludePath(
        rawInclude,
        path.dirname(resolvedPath),
        home,
      );
      if (expanded === undefined) return undefined;
      pending.push({ filePath: expanded, depth: current.depth + 1 });
    }
  }
  if (hasConditionalInclude) {
    const head = await readGitConfigFileContent(
      path.join(layout.gitDir, 'HEAD'),
    );
    if (head.kind !== 'ok') return undefined;
    hash.update('HEAD\0').update(head.content).update('\n');
  }
  return hash.digest('hex').slice(0, 24);
}

function buildConfigStatStamp(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function isConfigStatRacy(
  stat: { mtimeNs: bigint; ctimeNs: bigint },
  nowMs: number,
): boolean {
  const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
  const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
  return (
    Math.abs(nowMs - mtimeMs) < GIT_CONFIG_RACY_WINDOW_MS ||
    Math.abs(nowMs - ctimeMs) < GIT_CONFIG_RACY_WINDOW_MS
  );
}

async function readParsedGitConfigRemotes(
  configPath: string,
): Promise<ParsedGitConfigRemotes | undefined> {
  let preStat: Awaited<ReturnType<typeof fsPromises.lstat>>;
  try {
    preStat = await fsPromises.lstat(configPath, { bigint: true });
  } catch {
    gitConfigRemotesCache.delete(configPath);
    return undefined;
  }
  if (!preStat.isFile() || preStat.size > BigInt(MAX_GIT_CONFIG_BYTES)) {
    gitConfigRemotesCache.delete(configPath);
    return undefined;
  }
  const nowMs = Date.now();
  const preStamp = buildConfigStatStamp(preStat);
  if (!isConfigStatRacy(preStat, nowMs)) {
    const cached = gitConfigRemotesCache.get(configPath);
    if (cached && cached.stamp === preStamp) {
      gitConfigRemotesCache.delete(configPath);
      gitConfigRemotesCache.set(configPath, cached);
      return cached.parsed;
    }
  }

  let fh: fsPromises.FileHandle;
  try {
    fh = await fsPromises.open(
      configPath,
      (fsConstants.O_RDONLY ?? 0) |
        (fsConstants.O_NOFOLLOW ?? 0) |
        (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }
  try {
    const fdStat = await fh.stat({ bigint: true });
    if (!fdStat.isFile() || fdStat.size > BigInt(MAX_GIT_CONFIG_BYTES)) {
      return undefined;
    }
    const maxRead = MAX_GIT_CONFIG_BYTES + 1;
    const buf = Buffer.allocUnsafe(maxRead);
    let offset = 0;
    while (offset < maxRead) {
      const { bytesRead } = await fh.read(
        buf,
        offset,
        maxRead - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_GIT_CONFIG_BYTES) return undefined;
    const parsed = parseGitConfigRemotes(buf.toString('utf8', 0, offset));
    const fdStamp = buildConfigStatStamp(fdStat);
    if (isConfigStatRacy(fdStat, Date.now())) {
      // Never cache a file modified within the coarse FS timestamp tick:
      // an in-place same-size edit in the same tick would keep the same stamp
      // and poison reads once the racy window passes.
      gitConfigRemotesCache.delete(configPath);
    } else {
      if (gitConfigRemotesCache.has(configPath)) {
        gitConfigRemotesCache.delete(configPath);
      }
      gitConfigRemotesCache.set(configPath, { stamp: fdStamp, parsed });
      while (gitConfigRemotesCache.size > MAX_GIT_CONFIG_REMOTE_CACHE_ENTRIES) {
        const oldest = gitConfigRemotesCache.keys().next().value;
        if (oldest === undefined) break;
        gitConfigRemotesCache.delete(oldest);
      }
    }
    return parsed;
  } catch {
    return undefined;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Resolves the repository `gh` targets by default from local `.git/config`
 * (cached by config file metadata stamp), honoring `remote.<name>.gh-resolved`
 * and `gh`'s `upstream` > `github` > `origin` priority. Returns `undefined`
 * on any ambiguity so callers fall back safely to `gh pr view`.
 */
export async function resolveLocalGitHubRepoFromConfig(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<ResolvedLocalGitHubRepo | undefined> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return undefined;
  const configPath = await resolveGitConfigPath(gitRoot);
  if (!configPath) return undefined;
  const parsed = await readParsedGitConfigRemotes(configPath);
  if (!parsed || parsed.ambiguous || parsed.remotes.length === 0) {
    return undefined;
  }

  const effectiveEnv = ghEnv(env);
  const rawGhHost = effectiveEnv['GH_HOST'];
  const targetHost =
    rawGhHost && rawGhHost.trim().length > 0
      ? normalizeGhHostEnv(rawGhHost)
      : undefined;
  if (rawGhHost && rawGhHost.trim().length > 0 && targetHost === undefined) {
    return undefined;
  }

  const explicitlyPinned = parsed.remotes.filter(
    (remote) =>
      remote.ghResolved !== undefined &&
      remote.ghResolved.toLowerCase() !== 'other',
  );
  if (explicitlyPinned.length > 1) return undefined;
  if (explicitlyPinned.length === 1) {
    const pinned = explicitlyPinned[0]!;
    if (pinned.ghResolvedCount > 1) return undefined;
    const marker = pinned.ghResolved!;
    if (marker.toLowerCase() === 'base') {
      if (pinned.urls.length !== 1) return undefined;
      const identity = parseRemoteUrlToRepoIdentity(pinned.urls[0]!);
      if (!identity) return undefined;
      if (targetHost !== undefined && identity.host !== targetHost) {
        return undefined;
      }
      return { ...identity, explicitlyResolved: true };
    }
    if (!isSafeGhRepoArg(marker)) return undefined;
    const parts = marker.split('/');
    let host: string;
    let owner: string;
    let repo: string;
    if (parts.length === 3) {
      host = canonicalGhRepoHost(parts[0]!);
      owner = parts[1]!;
      repo = parts[2]!;
    } else {
      if (pinned.urls.length !== 1) return undefined;
      const urlIdentity = parseRemoteUrlToRepoIdentity(pinned.urls[0]!);
      if (!urlIdentity) return undefined;
      host = urlIdentity.host;
      owner = parts[0]!;
      repo = parts[1]!;
    }
    if (
      !host ||
      !parsePullRequestViewUrlParts(`https://${host}/${owner}/${repo}/pull/1`)
    ) {
      return undefined;
    }
    if (targetHost !== undefined && host !== targetHost) return undefined;
    return { host, owner, repo, explicitlyResolved: true };
  }

  const candidates = parsed.remotes.filter(
    (remote) => remote.ghResolved?.toLowerCase() !== 'other',
  );
  if (candidates.length === 0) return undefined;

  const resolveCandidate = (
    remote: ParsedGitConfigRemote,
  ): { host: string; owner: string; repo: string } | undefined => {
    if (remote.urls.length !== 1) return undefined;
    return parseRemoteUrlToRepoIdentity(remote.urls[0]!);
  };

  for (const preferredName of DEFAULT_REMOTE_PRIORITY) {
    const match = candidates.find((remote) => remote.name === preferredName);
    if (!match) continue;
    const identity = resolveCandidate(match);
    if (!identity) {
      // A higher-priority remote exists but could not be parsed cleanly:
      // defer to `gh` rather than silently skipping to a lower-priority one.
      return undefined;
    }
    if (targetHost !== undefined && identity.host !== targetHost) {
      continue;
    }
    return { ...identity, explicitlyResolved: false };
  }

  const matching = candidates
    .map((remote) => resolveCandidate(remote))
    .filter(
      (identity): identity is { host: string; owner: string; repo: string } =>
        identity !== undefined &&
        (targetHost === undefined || identity.host === targetHost),
    );
  if (matching.length === 1 && candidates.length === 1) {
    return { ...matching[0]!, explicitlyResolved: false };
  }
  return undefined;
}

/**
 * GitHub resolves a renamed/transferred repository transparently, so a direct
 * GraphQL query may succeed under the old name while the payload carries the
 * canonical URL. Prefer that canonical URL only when its host and PR number
 * still match the requested pull request.
 */
export function resolveCanonicalPullRequestUrl(
  originalUrl: string,
  originalHost: string,
  payloadUrl: string | undefined,
  expectedNumber: number,
): string {
  if (!payloadUrl) return originalUrl;
  const payloadTarget = parseGitHubPullRequestTarget(payloadUrl);
  const payloadCanonicalUrl = payloadTarget
    ? pullRequestViewUrl(payloadUrl)
    : undefined;
  if (
    !payloadCanonicalUrl ||
    !payloadTarget ||
    payloadTarget.number !== expectedNumber ||
    canonicalGhRepoHost(payloadTarget.host) !==
      canonicalGhRepoHost(originalHost)
  ) {
    return originalUrl;
  }
  return payloadCanonicalUrl;
}

export function resolveDecisionPullRequestNumber(
  payloadNumber: number | undefined,
  requestedNumber: number,
):
  | { kind: 'ok'; number: number }
  | { kind: 'error'; reason: 'failed'; message: string } {
  if (payloadNumber !== undefined && payloadNumber !== requestedNumber) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub resolved a different pull request number.',
    };
  }
  return { kind: 'ok', number: payloadNumber ?? requestedNumber };
}

export function extractRepositoryIsFork(rawJson: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const data = (parsed as Record<string, unknown>)['data'];
  if (!data || typeof data !== 'object') return false;
  const repository = (data as Record<string, unknown>)['repository'];
  if (!repository || typeof repository !== 'object') return false;
  return (repository as Record<string, unknown>)['isFork'] === true;
}

export async function resolveDirectDecisionTarget(
  gitRoot: string,
  prNumber: number,
  repoArg: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
  hasHostAllowlist: boolean,
): Promise<DirectDecisionTarget | undefined> {
  const effectiveEnv = ghEnv(env);
  const rawGhHost = effectiveEnv['GH_HOST'];
  const ghHostSet =
    typeof rawGhHost === 'string' && rawGhHost.trim().length > 0;
  const effectiveGhHost = ghHostSet ? normalizeGhHostEnv(rawGhHost) : undefined;

  const resolveExplicitSlug = async (
    slug: string,
  ): Promise<DirectDecisionTarget | undefined> => {
    const canonicalSlug = canonicalGhRepoArg(slug) ?? slug;
    const parts = canonicalSlug.split('/');
    if (parts.length === 3) {
      const host = canonicalGhRepoHost(parts[0]!);
      const url = pullRequestViewUrl(
        `https://${host}/${parts[1]}/${parts[2]}/pull/${prNumber}`,
      );
      const target = url ? parseGitHubPullRequestTarget(url) : undefined;
      if (!url || !target || target.number !== prNumber) return undefined;
      return { url, host: target.host, authoritative: true };
    }
    if (parts.length === 2) {
      if (ghHostSet) {
        if (!effectiveGhHost) return undefined;
        const url = pullRequestViewUrl(
          `https://${effectiveGhHost}/${parts[0]}/${parts[1]}/pull/${prNumber}`,
        );
        const target = url ? parseGitHubPullRequestTarget(url) : undefined;
        if (!url || !target || target.number !== prNumber) return undefined;
        return { url, host: target.host, authoritative: true };
      }
      // Without GH_HOST, a hostless slug targets github.com unless the
      // workspace checkout itself points at an enterprise host.
      const local = await resolveLocalGitHubRepoFromConfig(gitRoot, env);
      if (local && local.host !== 'github.com') return undefined;
      const url = pullRequestViewUrl(
        `https://github.com/${parts[0]}/${parts[1]}/pull/${prNumber}`,
      );
      const target = url ? parseGitHubPullRequestTarget(url) : undefined;
      if (!url || !target || target.number !== prNumber) return undefined;
      return { url, host: target.host, authoritative: false };
    }
    return undefined;
  };

  if (repoArg !== undefined) {
    return resolveExplicitSlug(repoArg);
  }

  const rawGhRepo = effectiveEnv['GH_REPO']?.trim();
  if (rawGhRepo) {
    if (!isSafeGhRepoArg(rawGhRepo)) return undefined;
    return resolveExplicitSlug(rawGhRepo);
  }

  const local = await resolveLocalGitHubRepoFromConfig(gitRoot, env);
  if (!local) return undefined;
  // Without an explicit caller host allowlist, only direct-query github.com or
  // the configured GH_HOST so an arbitrary non-GitHub remote never receives
  // direct GraphQL traffic.
  if (
    !hasHostAllowlist &&
    local.host !== 'github.com' &&
    local.host !== effectiveGhHost
  ) {
    return undefined;
  }
  const url = pullRequestViewUrl(
    `https://${local.host}/${local.owner}/${local.repo}/pull/${prNumber}`,
  );
  const target = url ? parseGitHubPullRequestTarget(url) : undefined;
  if (!url || !target || target.number !== prNumber) return undefined;
  return {
    url,
    host: target.host,
    authoritative: local.explicitlyResolved,
  };
}
