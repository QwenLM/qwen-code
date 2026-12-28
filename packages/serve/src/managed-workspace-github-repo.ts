/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  canonicalGhRepoHost,
  ghRepoArgHost,
  isSafeGhRepoArg,
  normalizeRemoteToWebUrl,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type { workspaceFileDirectories } from './managed-workspace-files.js';

const execFileAsync = promisify(execFile);
const GIT_CONFIG_TIMEOUT_MS = 5_000;
const REPO_PATH_PATTERN = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/?$/;

export function stripTrailingDotHost(host: string): string {
  if (host.startsWith('[')) return host;
  const colon = host.indexOf(':');
  const hostname = colon >= 0 ? host.slice(0, colon) : host;
  const port = colon >= 0 ? host.slice(colon) : '';
  return `${hostname.endsWith('.') ? hostname.slice(0, -1) : hostname}${port}`;
}

export interface EndpointHost {
  host: string;
  effectivePort: string;
  defaultPort: boolean;
}

export function parseEndpointHost(url: string): EndpointHost | undefined {
  try {
    const parsed = new URL(url);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password
    ) {
      return undefined;
    }
    const normalized = stripTrailingDotHost(parsed.host);
    const canonical = canonicalGhRepoHost(normalized);
    if (!canonical) return undefined;
    return {
      host: canonical,
      effectivePort:
        parsed.port || (parsed.protocol === 'http:' ? '80' : '443'),
      defaultPort: parsed.port === '',
    };
  } catch {
    return undefined;
  }
}

function endpointHostFromCanonical(host: string): EndpointHost {
  try {
    const parsed = new URL(`https://${host}`);
    return {
      host,
      effectivePort: parsed.port || '443',
      defaultPort: parsed.port === '',
    };
  } catch {
    return { host, effectivePort: '443', defaultPort: true };
  }
}

function splitHostPort(host: string): { hostname: string; port: string } {
  try {
    const parsed = new URL(`https://${host}`);
    return { hostname: parsed.hostname.toLowerCase(), port: parsed.port };
  } catch {
    return { hostname: host.toLowerCase(), port: '' };
  }
}

export function endpointMatchesBoundHost(
  endpoint: EndpointHost,
  boundHost: string,
): boolean {
  const bound = splitHostPort(boundHost);
  const target = splitHostPort(endpoint.host);
  if (bound.hostname !== target.hostname) return false;
  if (bound.port) return endpoint.effectivePort === bound.port;
  return endpoint.defaultPort;
}

function isPathWithin(target: string, boundaryReal: string): boolean {
  return target === boundaryReal || target.startsWith(boundaryReal + path.sep);
}

function configIsRegularOrAbsent(dir: string, name: string): boolean {
  return (
    fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })?.isFile() ??
    true
  );
}

const GIT_METADATA_MAX_BYTES = 8 * 1024;

function readBoundedMetadataFile(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(GIT_METADATA_MAX_BYTES)) {
      return undefined;
    }
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = fs.readSync(fd, buffer, size, buffer.length - size, size);
      if (read <= 0) break;
      size += read;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (
      size > GIT_METADATA_MAX_BYTES ||
      BigInt(size) !== before.size ||
      after.size !== before.size ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs
    ) {
      return undefined;
    }
    const text = buffer.subarray(0, size).toString('utf8');
    return text.includes('\0') ? undefined : text;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup after a rejected read.
      }
    }
  }
}

function readSinglePathFile(content: string): string | undefined {
  let value = content;
  if (value.endsWith('\r\n')) {
    value = value.slice(0, -2);
  } else if (value.endsWith('\n')) {
    value = value.slice(0, -1);
  }
  if (
    !value ||
    value.includes('\n') ||
    value.includes('\r') ||
    value.includes('\0')
  ) {
    return undefined;
  }
  return value;
}

function readGitPointerFile(
  content: string,
  prefix: string,
): string | undefined {
  const value = readSinglePathFile(content);
  if (value === undefined || !value.startsWith(prefix)) {
    return undefined;
  }
  const target = value.slice(prefix.length);
  return target || undefined;
}

function isDotGitWithin(gitRootReal: string, boundaryReal: string): boolean {
  const dotGitPath = path.join(gitRootReal, '.git');
  const dotGitReal = fs.realpathSync(dotGitPath);
  if (!isPathWithin(dotGitReal, boundaryReal)) {
    return false;
  }
  let gitDirReal = dotGitReal;
  if (fs.lstatSync(dotGitReal).isFile()) {
    const content = readBoundedMetadataFile(dotGitReal);
    if (content === undefined) {
      return false;
    }
    const gitDirTarget = readGitPointerFile(content, 'gitdir: ');
    if (gitDirTarget === undefined) {
      return false;
    }
    const resolvedGitDir = path.resolve(gitRootReal, gitDirTarget);
    gitDirReal = fs.realpathSync(resolvedGitDir);
    if (!isPathWithin(gitDirReal, boundaryReal)) {
      return false;
    }
  }
  if (!configIsRegularOrAbsent(gitDirReal, 'config.worktree')) return false;
  const commonDirFile = path.join(gitDirReal, 'commondir');
  if (!fs.lstatSync(commonDirFile, { throwIfNoEntry: false })) {
    return configIsRegularOrAbsent(gitDirReal, 'config');
  }
  const commonContent = readBoundedMetadataFile(commonDirFile);
  if (commonContent === undefined) {
    return false;
  }
  const commonRel = readSinglePathFile(commonContent);
  if (commonRel === undefined) {
    return false;
  }
  const commonDirReal = fs.realpathSync(path.resolve(gitDirReal, commonRel));
  return (
    isPathWithin(commonDirReal, boundaryReal) &&
    configIsRegularOrAbsent(commonDirReal, 'config')
  );
}

export function findGitRootWithin(
  cwd: string,
  workspaceRoot: string,
): { gitRoot?: string; escaped: boolean } {
  const found = findGitRoot(cwd);
  if (!found) {
    return { gitRoot: undefined, escaped: false };
  }
  try {
    const boundaryReal = fs.realpathSync(workspaceRoot);
    const gitRootReal = fs.realpathSync(found);
    if (
      isPathWithin(gitRootReal, boundaryReal) &&
      isDotGitWithin(gitRootReal, boundaryReal)
    ) {
      return { gitRoot: gitRootReal, escaped: false };
    }
    return { gitRoot: undefined, escaped: true };
  } catch {
    return { gitRoot: undefined, escaped: true };
  }
}

type VerifiedWorkspaceRepo =
  | { kind: 'ok'; repo: string }
  | { kind: 'not_a_repo' }
  | { kind: 'host_mismatch' }
  | { kind: 'unresolved' };

interface ParsedRemoteTarget {
  slug: string;
  endpoint: EndpointHost;
}

function remoteKey({ slug, endpoint }: ParsedRemoteTarget): string {
  return `${endpoint.host}/${endpoint.effectivePort}/${slug.toLowerCase()}`;
}

function parseRemoteTargetFromUrl(
  rawUrl: string,
): ParsedRemoteTarget | undefined {
  const webUrl = normalizeRemoteToWebUrl(
    /^(?:git\+ssh|git\+https):\/\//i.test(rawUrl.trim())
      ? rawUrl.trim().slice(4)
      : rawUrl,
  );
  if (!webUrl) return undefined;
  const endpoint = parseEndpointHost(webUrl);
  if (!endpoint) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(webUrl);
  } catch {
    return undefined;
  }
  const match = REPO_PATH_PATTERN.exec(parsed.pathname);
  if (!match) return undefined;
  const owner = match[1]!;
  const name = match[2]!;
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    return undefined;
  }
  return { slug: `${owner}/${name}`, endpoint };
}

function parseGhResolvedTarget(
  rawValue: string,
  remoteUrl: string | undefined,
): ParsedRemoteTarget | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'base') {
    return remoteUrl ? parseRemoteTargetFromUrl(remoteUrl) : undefined;
  }
  if (!isSafeGhRepoArg(trimmed)) return undefined;
  const explicitHost = ghRepoArgHost(trimmed);
  if (explicitHost) {
    return {
      slug: trimmed.slice(trimmed.indexOf('/') + 1),
      endpoint: endpointHostFromCanonical(explicitHost),
    };
  }
  // Hostless OWNER/REPO in gh-resolved requires a parseable remote URL to inherit its host.
  const fromUrl = remoteUrl ? parseRemoteTargetFromUrl(remoteUrl) : undefined;
  return fromUrl ? { slug: trimmed, endpoint: fromUrl.endpoint } : undefined;
}

async function readLocalGitRemotes(
  gitRoot: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
): Promise<
  | Map<string, { url?: string; pushUrl?: string; ghResolved?: string }>
  | undefined
> {
  const runGit = async (args: string[]): Promise<string | undefined> => {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd: gitRoot,
        env: env as NodeJS.ProcessEnv | undefined,
        timeout: GIT_CONFIG_TIMEOUT_MS,
      });
      return stdout;
    } catch (error) {
      const failure = error as { code?: unknown; stderr?: unknown };
      // git config --get-regexp exits 1 for no matches.
      if (failure.code === 1 && args.includes('--get-regexp')) return '';
      // Git rejects --worktree with multiple working trees unless
      // extensions.worktreeConfig is enabled. No worktree config applies then.
      if (
        args.includes('--worktree') &&
        failure.code === 128 &&
        typeof failure.stderr === 'string' &&
        failure.stderr.includes('--worktree') &&
        failure.stderr.includes('worktreeConfig')
      ) {
        return '';
      }
      return undefined;
    }
  };
  const [remoteOut, resolvedOut, namesOut, localIncludes, worktreeIncludes] =
    await Promise.all([
      // `git remote -v` reports the effective fetch URL after url.*.insteadOf
      // rewriting, which is what gh's own remote resolution sees.
      runGit(['remote', '-v']),
      // Match `git remote -v`'s all-scope view so worktree-scoped pins are seen.
      runGit(['config', '-z', '--get-regexp', '^remote\\..*\\.gh-resolved$']),
      runGit(['config', '-z', '--name-only', '--get-regexp', '^remote\\.']),
      ...['--local', '--worktree'].map((scope) =>
        runGit([
          'config',
          scope,
          '--no-includes',
          '--name-only',
          '--get-regexp',
          '^(include|includeif)\\.',
        ]),
      ),
    ]);
  if (
    remoteOut === undefined ||
    resolvedOut === undefined ||
    namesOut === undefined ||
    localIncludes === undefined ||
    worktreeIncludes === undefined ||
    localIncludes !== '' ||
    worktreeIncludes !== ''
  ) {
    return undefined;
  }
  const remoteNames = new Set<string>();
  if (namesOut) {
    if (!namesOut.endsWith('\0')) return undefined;
    for (const key of namesOut.split('\0').slice(0, -1)) {
      const dot = key.lastIndexOf('.');
      // Top-level remote.* settings such as remote.pushDefault have no subsection.
      if (!key.startsWith('remote.') || dot < 0) {
        return undefined;
      }
      if (dot <= 'remote.'.length) continue;
      remoteNames.add(key.slice('remote.'.length, dot));
    }
  }
  const remotes = new Map<
    string,
    { url?: string; pushUrl?: string; ghResolved?: string }
  >();
  if (resolvedOut) {
    if (!resolvedOut.endsWith('\0')) return undefined;
    for (const record of resolvedOut.split('\0').slice(0, -1)) {
      const nl = record.indexOf('\n');
      const key = nl < 0 ? record : record.slice(0, nl);
      const val = nl < 0 ? '' : record.slice(nl + 1);
      if (!key.startsWith('remote.') || !key.endsWith('.gh-resolved')) {
        return undefined;
      }
      const name = key.slice('remote.'.length, -'.gh-resolved'.length);
      if (!name || !remoteNames.has(name)) return undefined;
      const entry = remotes.get(name) ?? {};
      // `git config --get-regexp` emits values in precedence order (lowest first), so the last wins.
      entry.ghResolved = val;
      remotes.set(name, entry);
    }
  }
  const fetchSeen = new Set<string>();
  const remoteLines = remoteOut
    ? remoteOut.endsWith('\n')
      ? remoteOut.slice(0, -1).split('\n')
      : undefined
    : [];
  if (!remoteLines) return undefined;
  for (const line of remoteLines) {
    const tab = line.indexOf('\t');
    if (tab <= 0) return undefined;
    const name = line.slice(0, tab);
    if (!remoteNames.has(name)) return undefined;
    const rest = line.slice(tab + 1);
    if (rest === '') continue;
    // Partial clones append ` [<filter>]` to the fetch line, e.g. `(fetch) [blob:none]`.
    const match = /^(.*) \((fetch|push)\)(?: \[[^\]]*\])?$/.exec(rest);
    if (!match?.[1]) return undefined;
    const url = match[1].trim();
    if (!url) return undefined;
    const entry = remotes.get(name) ?? {};
    if (match[2] !== 'fetch') {
      entry.pushUrl = url;
      remotes.set(name, entry);
      continue;
    }
    if (fetchSeen.has(name)) return undefined;
    fetchSeen.add(name);
    entry.url = url;
    remotes.set(name, entry);
  }
  return remotes;
}

export async function resolveVerifiedWorkspaceRepo(
  gitRootCheck: { gitRoot?: string; escaped: boolean },
  env: Readonly<Record<string, string | undefined>> | undefined,
  resolveHost: (
    endpoint: EndpointHost,
  ) => string | undefined | Promise<string | undefined>,
): Promise<VerifiedWorkspaceRepo> {
  if (gitRootCheck.escaped || !gitRootCheck.gitRoot) {
    return { kind: 'not_a_repo' };
  }
  const remotes = await readLocalGitRemotes(gitRootCheck.gitRoot, env);
  if (!remotes) {
    return { kind: 'unresolved' };
  }

  let selected: ParsedRemoteTarget | undefined;

  // 1. Honor explicit `gh repo set-default` (`remote.<name>.gh-resolved`),
  //    failing closed if multiple remotes declare conflicting defaults.
  const ghResolvedEntries: Array<{
    name: string;
    target?: ParsedRemoteTarget;
  }> = [];
  for (const [name, entry] of remotes) {
    if (
      entry.ghResolved !== undefined &&
      entry.ghResolved !== '' &&
      entry.ghResolved.toLowerCase() !== 'other'
    ) {
      ghResolvedEntries.push({
        name,
        target: parseGhResolvedTarget(
          entry.ghResolved,
          entry.url ?? entry.pushUrl,
        ),
      });
    }
  }
  if (ghResolvedEntries.length > 0) {
    if (ghResolvedEntries.some((entry) => !entry.target)) {
      return { kind: 'unresolved' };
    }
    const distinct = new Set(
      ghResolvedEntries.map((entry) => remoteKey(entry.target!)),
    );
    if (distinct.size !== 1) {
      return { kind: 'unresolved' };
    }
    selected = ghResolvedEntries[0]!.target;
  }

  // 2. Without an explicit gh default, follow gh's standard remote precedence
  //    (`upstream` -> `github` -> `origin` -> sole remote), refusing ambiguous
  //    multi-remote checkouts with unfamiliar names.
  if (!selected) {
    const parsedByName = new Map<string, ParsedRemoteTarget>();
    const unparsedNames = new Set<string>();
    for (const [name, entry] of remotes) {
      const url = entry.url ?? entry.pushUrl;
      if (!url || entry.ghResolved?.toLowerCase() === 'other') continue;
      // Local-path remotes have no host and are ignored by gh's target resolution.
      if (!url.includes(':')) continue;
      if (/^(?:file:|[A-Za-z]:[\\/]|\/|\.\.?\/)/i.test(url)) continue;
      const target = parseRemoteTargetFromUrl(url);
      if (target) parsedByName.set(name, target);
      else unparsedNames.add(name);
    }
    if (parsedByName.size === 0) {
      return { kind: 'unresolved' };
    }
    for (const preferred of ['upstream', 'github', 'origin']) {
      if (unparsedNames.has(preferred)) {
        // An unparsed higher-priority remote must not fall back to a lower-priority repo.
        return { kind: 'unresolved' };
      }
      const hit = parsedByName.get(preferred);
      if (hit) {
        selected = hit;
        break;
      }
    }
    if (!selected && unparsedNames.size > 0) {
      return { kind: 'unresolved' };
    }
    if (!selected) {
      const distinct = new Map<string, ParsedRemoteTarget>();
      for (const target of parsedByName.values()) {
        distinct.set(remoteKey(target), target);
      }
      if (distinct.size === 1) {
        selected = distinct.values().next().value;
      } else {
        return { kind: 'unresolved' };
      }
    }
  }

  if (!selected) {
    return { kind: 'unresolved' };
  }

  const host = await resolveHost(selected.endpoint);
  if (!host) {
    return { kind: 'host_mismatch' };
  }
  // Always qualify the slug with the verified API host, independent of GH_HOST.
  const repo = `${host}/${selected.slug}`;
  return isSafeGhRepoArg(repo) ? { kind: 'ok', repo } : { kind: 'unresolved' };
}

export async function readGitHubRepoIdentity(
  root: string,
  dirs: Awaited<ReturnType<typeof workspaceFileDirectories>>,
  env: NodeJS.ProcessEnv,
) {
  const check = findGitRootWithin(dirs.base, root);
  const host = 'github.com';
  const target = await resolveVerifiedWorkspaceRepo(check, env, (endpoint) =>
    endpointMatchesBoundHost(endpoint, host) ? host : undefined,
  );
  await dirs.verify();
  if (!check.gitRoot || target.kind !== 'ok') throw new Error();
  const gitVersion = dirs.directoryVersion(check.gitRoot);
  const cwdVersion = dirs.directoryVersion(dirs.base);
  if (!gitVersion || !cwdVersion) throw new Error();
  const key = createHash('sha256')
    .update(JSON.stringify([gitVersion, cwdVersion, host, target.repo]))
    .digest('hex');
  return { key, repo: target.repo };
}
