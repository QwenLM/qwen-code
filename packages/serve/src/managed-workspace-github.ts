/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  GITHUB_PR_LIST_LIMIT,
  MAX_PR_LIST_LIMIT,
  canonicalGhRepoHost,
  fetchGitHubPullRequestCommentActivitiesBatch,
  fetchGitHubPullRequestFiles,
  fetchGitHubPullRequestViewsBatch,
  fetchGitHubPullRequests,
  fetchPullRequestByReference,
  ghRepoArgHost,
  isSafeGhRepoArg,
  isValidGitHubPrAuthor,
  isValidGitHubPrListState,
  isValidGitHubPrSearch,
  normalizeRemoteToWebUrl,
  pullRequestViewUrl,
  type GitHubPullRequestListState,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import {
  isValidSessionPrUrl,
  SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT,
  SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT,
  SESSION_PR_ACTIVITY_UNRESOLVED_THREAD_AUTHORS_LIMIT,
  SESSION_PR_LIST_LIMIT,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  workspaceFileDirectories,
  WorkspaceFileError,
  type SessionWorkspaceFileScope,
} from './managed-workspace-files.js';
import { sanitizeGitHubPrErrorMessage } from './routes/workspace-github-prs.js';
import { isAllowedPrSelectorHost } from './server/pr-watch-gh-hosts.js';

export type ManagedGitHubAuth =
  | { mode: 'token'; token: string; host?: string }
  | { mode: 'local_gh' };

const execFileAsync = promisify(execFile);
const GIT_CONFIG_TIMEOUT_MS = 5_000;
const BARE_PR_NUMBER_PATTERN = /^[1-9]\d{0,8}$/;
const HASH_PR_NUMBER_PATTERN = /^#([1-9]\d{0,8})$/;
const HOST_PATTERN =
  /^(?:\[(?=[0-9a-f:.]*:)[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]{0,253}[a-z0-9])?\.?)(?::([1-9]\d{0,4}))?$/i;
const REPO_PATH_PATTERN = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/?$/;
const HOST_MISMATCH_MESSAGE =
  'Pull request host does not match the configured GitHub credential.';
const REMOTE_HOST_MISMATCH_MESSAGE =
  'Repository remote host does not match the configured GitHub credential.';
const REPO_UNRESOLVED_MESSAGE =
  'Unable to determine a single verified GitHub repository for this Workspace.';

const PASSTHROUGH_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'COMSPEC',
  'LANG',
  'LC_ALL',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

function refuse(code = 'invalid_request'): never {
  throw new WorkspaceFileError(`managed_github_${code}`);
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    refuse('invalid_request');
  }
  return value as Record<string, unknown>;
}

function parseConfiguredHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const match = HOST_PATTERN.exec(trimmed);
  if (!match) refuse('invalid_auth');
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      refuse('invalid_auth');
    }
  }
  const canonical = canonicalGhRepoHost(stripTrailingDotHost(trimmed));
  if (!canonical) refuse('invalid_auth');
  return canonical;
}

function stripTrailingDotHost(host: string): string {
  if (host.startsWith('[')) return host;
  const colon = host.indexOf(':');
  const hostname = colon >= 0 ? host.slice(0, colon) : host;
  const port = colon >= 0 ? host.slice(colon) : '';
  return `${hostname.endsWith('.') ? hostname.slice(0, -1) : hostname}${port}`;
}

interface EndpointHost {
  host: string;
  effectivePort: string;
  defaultPort: boolean;
}

function parseEndpointHost(url: string): EndpointHost | undefined {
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

function endpointMatchesBoundHost(
  endpoint: EndpointHost,
  boundHost: string,
): boolean {
  const bound = splitHostPort(boundHost);
  const target = splitHostPort(endpoint.host);
  if (bound.hostname !== target.hostname) return false;
  if (bound.port) return endpoint.effectivePort === bound.port;
  return endpoint.defaultPort;
}

function endpointRepositoryHost(endpoint: EndpointHost): string {
  if (splitHostPort(endpoint.host).port) return endpoint.host;
  if (endpoint.effectivePort === '443') return endpoint.host;
  return `${endpoint.host}:${endpoint.effectivePort}`;
}

function parseAuth(raw: unknown): ManagedGitHubAuth {
  const auth = asObject(raw);
  if (auth['mode'] === 'local_gh') {
    return { mode: 'local_gh' };
  }
  if (auth['mode'] === 'token') {
    const token = auth['token'];
    if (
      typeof token !== 'string' ||
      token.trim().length === 0 ||
      token.length > 4096 ||
      /[\r\n\0]/.test(token)
    ) {
      refuse('invalid_auth');
    }
    let host: string | undefined;
    if (auth['host'] !== undefined && auth['host'] !== null) {
      if (typeof auth['host'] !== 'string') refuse('invalid_auth');
      if (auth['host'].trim().length > 0) {
        host = parseConfiguredHost(auth['host']);
      }
    }
    return { mode: 'token', token: token.trim(), ...(host ? { host } : {}) };
  }
  refuse('invalid_auth');
}

function createIsolatedGhConfigDir(): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = path.join(
      os.tmpdir(),
      `qwen-managed-gh-${randomBytes(16).toString('hex')}`,
    );
    try {
      fs.lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return candidate;
      }
      refuse('invalid_auth');
    }
  }
  refuse('invalid_auth');
}

function applyGitCeiling(
  env: Record<string, string | undefined>,
  workspaceRoot: string | undefined,
  baseEnv: NodeJS.ProcessEnv,
): void {
  if (!workspaceRoot) return;
  const ceiling = path.dirname(workspaceRoot);
  if (!ceiling || ceiling === workspaceRoot) return;
  const existing = baseEnv['GIT_CEILING_DIRECTORIES'];
  env['GIT_CEILING_DIRECTORIES'] = existing
    ? `${ceiling}${path.delimiter}${existing}`
    : ceiling;
}

export function buildManagedGitHubEnv(
  auth: ManagedGitHubAuth,
  baseEnv: NodeJS.ProcessEnv = process.env,
  workspaceRoot?: string,
): Readonly<Record<string, string | undefined>> | undefined {
  if (auth.mode === 'local_gh') {
    if (!workspaceRoot) {
      return undefined;
    }
    // Scrub repository-selection variables (GIT_DIR, GIT_WORK_TREE, ...) so git
    // and gh read the workspace's own checkout instead of an ambient repo.
    const env: Record<string, string | undefined> = gitEnv(baseEnv);
    if (env['GH_CONFIG_DIR'] === undefined && baseEnv['XDG_CONFIG_HOME']) {
      env['GH_CONFIG_DIR'] = path.join(baseEnv['XDG_CONFIG_HOME'], 'gh');
    }
    applyGitCeiling(env, workspaceRoot, baseEnv);
    return env;
  }
  const env: Record<string, string | undefined> = {};
  for (const key of PASSTHROUGH_ENV_KEYS) {
    if (baseEnv[key] !== undefined) {
      env[key] = baseEnv[key];
    }
  }
  applyGitCeiling(env, workspaceRoot, baseEnv);
  // Pin GH_CONFIG_DIR to a fresh, unpredictable non-existent path per invocation
  // so `gh` never reads a host or workspace-planted config.yml/hosts.yml.
  env['GH_CONFIG_DIR'] = createIsolatedGhConfigDir();
  env['GH_TOKEN'] = auth.token;
  if (auth.host) {
    env['GH_HOST'] = auth.host;
    if (auth.host !== 'github.com') {
      env['GH_ENTERPRISE_TOKEN'] = auth.token;
    }
  }
  return env;
}

function isPathWithin(target: string, boundaryReal: string): boolean {
  return target === boundaryReal || target.startsWith(boundaryReal + path.sep);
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
    const gitDirReal = fs.realpathSync(resolvedGitDir);
    if (!isPathWithin(gitDirReal, boundaryReal)) {
      return false;
    }
    const commonDirFile = path.join(gitDirReal, 'commondir');
    if (fs.existsSync(commonDirFile)) {
      const commonContent = readBoundedMetadataFile(commonDirFile);
      if (commonContent === undefined) {
        return false;
      }
      const commonRel = readSinglePathFile(commonContent);
      if (commonRel === undefined) {
        return false;
      }
      const commonDirReal = fs.realpathSync(
        path.resolve(gitDirReal, commonRel),
      );
      if (!isPathWithin(commonDirReal, boundaryReal)) {
        return false;
      }
    }
  }
  return true;
}

function findGitRootWithin(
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

async function isAllowedTargetHost(
  endpoint: EndpointHost | undefined,
  auth: ManagedGitHubAuth,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  options: { allowWorkspaceRemote: boolean },
): Promise<boolean> {
  if (!endpoint) return false;
  if (auth.mode === 'token') {
    const boundHost = auth.host ? canonicalGhRepoHost(auth.host) : 'github.com';
    return endpointMatchesBoundHost(endpoint, boundHost ?? 'github.com');
  }
  return isAllowedPrSelectorHost(endpoint.host, cwd, env, options);
}

type VerifiedWorkspaceRepo =
  | { kind: 'ok'; repo: string; host: string }
  | { kind: 'not_a_repo' }
  | { kind: 'host_mismatch' }
  | { kind: 'unresolved' };

interface ParsedRemoteTarget {
  host: string;
  repo: string;
  endpoint: EndpointHost;
}

function parseRemoteTargetFromUrl(
  rawUrl: string,
): ParsedRemoteTarget | undefined {
  const webUrl = normalizeRemoteToWebUrl(rawUrl);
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
  // Always host-qualify the slug: gh resolves a hostless OWNER/REPO against
  // its default host (GH_HOST), which can point somewhere else entirely.
  const ghHost = endpointRepositoryHost(endpoint);
  const repo = `${ghHost}/${owner}/${name}`;
  if (!isSafeGhRepoArg(repo)) return undefined;
  return { host: ghHost, repo, endpoint };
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
    const slash = trimmed.indexOf('/');
    const rest = trimmed.slice(slash + 1);
    const repo = `${explicitHost}/${rest}`;
    if (!isSafeGhRepoArg(repo)) return undefined;
    return {
      host: explicitHost,
      repo,
      endpoint: endpointHostFromCanonical(explicitHost),
    };
  }
  // Hostless OWNER/REPO in gh-resolved requires a parseable remote URL to inherit its host.
  const fromUrl = remoteUrl ? parseRemoteTargetFromUrl(remoteUrl) : undefined;
  if (!fromUrl) return undefined;
  const repo = `${fromUrl.host}/${trimmed}`;
  return isSafeGhRepoArg(repo)
    ? { host: fromUrl.host, repo, endpoint: fromUrl.endpoint }
    : undefined;
}

async function readLocalGitRemotes(
  gitRoot: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
): Promise<Map<string, { url?: string; ghResolved?: string }> | undefined> {
  const runGit = async (args: string[]): Promise<string | undefined> => {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd: gitRoot,
        env: env as NodeJS.ProcessEnv | undefined,
        timeout: GIT_CONFIG_TIMEOUT_MS,
      });
      return stdout;
    } catch (error) {
      // git config --get-regexp exits 1 when no remote.* key exists; other errors fail closed.
      if ((error as { code?: unknown }).code === 1) return '';
      return undefined;
    }
  };
  const [remoteOut, resolvedOut] = await Promise.all([
    // `git remote -v` reports the effective fetch URL after url.*.insteadOf
    // rewriting, which is what gh's own remote resolution sees.
    runGit(['remote', '-v']),
    runGit([
      'config',
      '--local',
      '--get-regexp',
      '^remote\\..*\\.gh-resolved$',
    ]),
  ]);
  if (remoteOut === undefined || resolvedOut === undefined) return undefined;
  const remotes = new Map<string, { url?: string; ghResolved?: string }>();
  for (const line of resolvedOut.split(/\r?\n/)) {
    if (!line) continue;
    const space = line.indexOf(' ');
    if (space <= 0) continue;
    const key = line.slice(0, space);
    const val = line.slice(space + 1).trim();
    if (!val || !key.startsWith('remote.') || !key.endsWith('.gh-resolved')) {
      continue;
    }
    const name = key.slice('remote.'.length, -'.gh-resolved'.length);
    if (!name) continue;
    const entry = remotes.get(name) ?? {};
    entry.ghResolved = val;
    remotes.set(name, entry);
  }
  for (const line of remoteOut.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const name = line.slice(0, tab);
    // Partial clones append ` [<filter>]` to the fetch line, e.g. `(fetch) [blob:none]`.
    const match = /^(.*) \((fetch|push)\)(?: \[[^\]]*\])?$/.exec(
      line.slice(tab + 1),
    );
    if (!name || !match?.[1] || match[2] !== 'fetch') continue;
    const url = match[1].trim();
    if (!url) continue;
    const entry = remotes.get(name) ?? {};
    if (!entry.url) entry.url = url;
    remotes.set(name, entry);
  }
  return remotes;
}

async function resolveVerifiedWorkspaceRepo(
  cwd: string,
  gitRootCheck: { gitRoot?: string; escaped: boolean },
  auth: ManagedGitHubAuth,
  env: Readonly<Record<string, string | undefined>> | undefined,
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
    if (entry.ghResolved !== undefined) {
      ghResolvedEntries.push({
        name,
        target: parseGhResolvedTarget(entry.ghResolved, entry.url),
      });
    }
  }
  if (ghResolvedEntries.length > 0) {
    if (ghResolvedEntries.some((entry) => !entry.target)) {
      return { kind: 'unresolved' };
    }
    const distinct = new Set(
      ghResolvedEntries.map((entry) => entry.target!.repo.toLowerCase()),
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
    for (const [name, entry] of remotes) {
      if (!entry.url) continue;
      const target = parseRemoteTargetFromUrl(entry.url);
      if (target) parsedByName.set(name, target);
    }
    if (parsedByName.size === 0) {
      return { kind: 'unresolved' };
    }
    for (const preferred of ['upstream', 'github', 'origin']) {
      const hit = parsedByName.get(preferred);
      if (hit) {
        selected = hit;
        break;
      }
    }
    if (!selected) {
      const distinct = new Map<string, ParsedRemoteTarget>();
      for (const target of parsedByName.values()) {
        distinct.set(target.repo.toLowerCase(), target);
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

  const allowed = await isAllowedTargetHost(selected.endpoint, auth, cwd, env, {
    allowWorkspaceRemote: false,
  });
  if (!allowed) {
    return { kind: 'host_mismatch' };
  }
  return { kind: 'ok', repo: selected.repo, host: selected.host };
}

function scrubError(
  rawMessage: string,
  workspaceCwd: string,
  auth: ManagedGitHubAuth,
  binary?: string,
  gitRoot?: string,
): string {
  const withoutSecret =
    auth.mode === 'token' && auth.token
      ? rawMessage.split(auth.token).join('<redacted>')
      : rawMessage;
  return sanitizeGitHubPrErrorMessage(
    withoutSecret,
    workspaceCwd,
    binary,
    gitRoot,
  );
}

function parseReference(raw: unknown): string {
  if (typeof raw !== 'string') refuse('invalid_reference');
  const trimmed = raw.trim();
  if (!trimmed) refuse('invalid_reference');
  if (BARE_PR_NUMBER_PATTERN.test(trimmed)) {
    return trimmed;
  }
  const hashMatch = HASH_PR_NUMBER_PATTERN.exec(trimmed);
  if (hashMatch?.[1]) {
    return hashMatch[1];
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const canonical = pullRequestViewUrl(trimmed);
    if (!canonical || !isValidSessionPrUrl(canonical)) {
      refuse('invalid_reference');
    }
    const host = canonicalGhRepoHost(new URL(canonical).host);
    if (!host) refuse('invalid_reference');
    return canonical;
  }
  refuse('invalid_reference');
}

export async function runManagedWorkspaceGitHub(
  root: string,
  cwdRelative: string,
  rawRequest: unknown,
  expected: { device: string; inode: string },
  sessionScope?: SessionWorkspaceFileScope,
): Promise<Record<string, unknown>> {
  const request = asObject(rawRequest);
  if (request['protocolVersion'] !== 1) {
    refuse('invalid_request');
  }
  const auth = parseAuth(request['auth']);
  const directories = await workspaceFileDirectories(
    root,
    cwdRelative,
    expected,
    sessionScope,
  );
  const cwd = directories.base;
  const gitRootCheck = findGitRootWithin(cwd, root);
  const gitRoot = gitRootCheck.gitRoot;
  const env = buildManagedGitHubEnv(auth, undefined, root);
  const operation = request['operation'];

  if (operation === 'list') {
    let state: GitHubPullRequestListState = 'open';
    if (request['state'] !== undefined && request['state'] !== null) {
      if (
        typeof request['state'] !== 'string' ||
        !isValidGitHubPrListState(request['state'])
      ) {
        refuse('invalid_query');
      }
      state = request['state'];
    }
    let author: string | undefined;
    if (request['author'] !== undefined && request['author'] !== null) {
      if (
        typeof request['author'] !== 'string' ||
        !isValidGitHubPrAuthor(request['author'])
      ) {
        refuse('invalid_query');
      }
      author = request['author'];
    }
    let search: string | undefined;
    if (request['search'] !== undefined && request['search'] !== null) {
      if (
        typeof request['search'] !== 'string' ||
        !isValidGitHubPrSearch(request['search'])
      ) {
        refuse('invalid_query');
      }
      search = request['search'].trim();
    }
    let limit = GITHUB_PR_LIST_LIMIT;
    if (request['limit'] !== undefined && request['limit'] !== null) {
      const num = Number(request['limit']);
      if (!Number.isInteger(num) || num < 1 || num > MAX_PR_LIST_LIMIT) {
        refuse('invalid_query');
      }
      limit = num;
    }
    const verifiedRepo = await resolveVerifiedWorkspaceRepo(
      cwd,
      gitRootCheck,
      auth,
      env,
    );
    if (verifiedRepo.kind === 'not_a_repo') {
      await directories.verify();
      return { protocolVersion: 1, kind: 'not_a_repo' };
    }
    if (verifiedRepo.kind === 'host_mismatch') {
      await directories.verify();
      return {
        protocolVersion: 1,
        kind: 'failed',
        message: REMOTE_HOST_MISMATCH_MESSAGE,
      };
    }
    if (verifiedRepo.kind === 'unresolved') {
      await directories.verify();
      return {
        protocolVersion: 1,
        kind: 'failed',
        message: REPO_UNRESOLVED_MESSAGE,
      };
    }
    const result = await fetchGitHubPullRequests(cwd, env, {
      state,
      ...(author !== undefined ? { author } : {}),
      ...(search !== undefined ? { search } : {}),
      limit,
      repo: verifiedRepo.repo,
    });
    await directories.verify();
    if (result.kind === 'ok') {
      return {
        protocolVersion: 1,
        kind: 'ok',
        pullRequests: result.pullRequests,
        truncated: result.pullRequests.length >= limit,
        limit,
      };
    }
    if (result.kind === 'not_a_repo' || result.kind === 'cli_unavailable') {
      return { protocolVersion: 1, kind: result.kind };
    }
    return {
      protocolVersion: 1,
      kind: result.kind,
      message: scrubError(
        result.message,
        cwd,
        auth,
        result.binary,
        result.gitRoot ?? gitRoot,
      ),
    };
  }

  if (operation === 'resolve') {
    const reference = parseReference(request['ref']);
    let resolvedRepo: string | undefined;
    if (/^https?:\/\//i.test(reference)) {
      const targetEndpoint = parseEndpointHost(reference);
      if (
        !(await isAllowedTargetHost(targetEndpoint, auth, cwd, env, {
          allowWorkspaceRemote: !gitRootCheck.escaped,
        }))
      ) {
        await directories.verify();
        return {
          protocolVersion: 1,
          kind: 'error',
          reason: 'failed',
        };
      }
    } else {
      const verifiedRepo = await resolveVerifiedWorkspaceRepo(
        cwd,
        gitRootCheck,
        auth,
        env,
      );
      if (verifiedRepo.kind !== 'ok') {
        await directories.verify();
        return {
          protocolVersion: 1,
          kind: 'error',
          reason: 'failed',
        };
      }
      resolvedRepo = verifiedRepo.repo;
    }
    const result = await fetchPullRequestByReference(cwd, reference, env, {
      ...(resolvedRepo !== undefined ? { repo: resolvedRepo } : {}),
      skipGitRootLookup: true,
    });
    await directories.verify();
    if (result.status === 'pr') {
      return {
        protocolVersion: 1,
        kind: 'ok',
        pr: {
          number: result.number,
          url: result.url,
          state: result.state,
        },
      };
    }
    return {
      protocolVersion: 1,
      kind: 'error',
      reason: result.reason,
    };
  }

  if (operation === 'files') {
    const prNumber = Number(request['number']);
    if (!Number.isInteger(prNumber) || prNumber < 1 || prNumber > 999_999_999) {
      refuse('invalid_pr_number');
    }
    const verifiedRepo = await resolveVerifiedWorkspaceRepo(
      cwd,
      gitRootCheck,
      auth,
      env,
    );
    if (verifiedRepo.kind === 'not_a_repo') {
      await directories.verify();
      return { protocolVersion: 1, kind: 'not_a_repo' };
    }
    if (verifiedRepo.kind === 'host_mismatch') {
      await directories.verify();
      return {
        protocolVersion: 1,
        kind: 'failed',
        message: REMOTE_HOST_MISMATCH_MESSAGE,
      };
    }
    if (verifiedRepo.kind === 'unresolved') {
      await directories.verify();
      return {
        protocolVersion: 1,
        kind: 'failed',
        message: REPO_UNRESOLVED_MESSAGE,
      };
    }
    const result = await fetchGitHubPullRequestFiles(
      cwd,
      prNumber,
      env,
      verifiedRepo.repo,
    );
    await directories.verify();
    if (result.kind === 'ok') {
      return {
        protocolVersion: 1,
        kind: 'ok',
        files: result.files.files,
        hiddenCount: result.files.hiddenCount,
        additions: result.files.additions,
        deletions: result.files.deletions,
        headSha: result.files.headSha,
      };
    }
    if (result.kind === 'not_a_repo' || result.kind === 'cli_unavailable') {
      return { protocolVersion: 1, kind: result.kind };
    }
    return {
      protocolVersion: 1,
      kind: result.kind,
      message: scrubError(
        result.message,
        cwd,
        auth,
        result.binary,
        result.gitRoot ?? gitRoot,
      ),
    };
  }

  if (operation === 'refresh') {
    const rawUrls = request['urls'];
    if (
      !Array.isArray(rawUrls) ||
      rawUrls.length === 0 ||
      rawUrls.length > SESSION_PR_LIST_LIMIT
    ) {
      refuse('invalid_urls');
    }
    const urls: string[] = [];
    for (const entry of rawUrls) {
      if (typeof entry !== 'string') refuse('invalid_urls');
      const canonical = pullRequestViewUrl(entry);
      if (!canonical || !isValidSessionPrUrl(canonical)) {
        refuse('invalid_urls');
      }
      urls.push(canonical);
    }
    const allowedUrls: string[] = [];
    const disallowedUrls = new Set<string>();
    for (const url of urls) {
      const targetEndpoint = parseEndpointHost(url);
      const allowed = await isAllowedTargetHost(
        targetEndpoint,
        auth,
        cwd,
        env,
        {
          allowWorkspaceRemote: false,
        },
      );
      if (allowed) {
        allowedUrls.push(url);
      } else {
        disallowedUrls.add(url);
      }
    }
    const [viewsMap, activitiesMap] =
      allowedUrls.length > 0
        ? await Promise.all([
            fetchGitHubPullRequestViewsBatch(allowedUrls, cwd, env),
            fetchGitHubPullRequestCommentActivitiesBatch(allowedUrls, cwd, env),
          ])
        : [new Map(), new Map()];
    await directories.verify();
    const observedAt = new Date().toISOString();
    const results: Array<Record<string, unknown>> = [];
    for (const url of urls) {
      if (disallowedUrls.has(url)) {
        results.push({
          url,
          requestedUrl: url,
          kind: 'failed',
          message: HOST_MISMATCH_MESSAGE,
        });
        continue;
      }
      const viewResult = viewsMap.get(url);
      const activityResult = activitiesMap.get(url);
      if (viewResult?.kind === 'ok') {
        const view = viewResult.view;
        const activity: Record<string, unknown> = {
          observedAt,
          ...(view.headSha ? { headSha: view.headSha } : {}),
          ...(view.isDraft !== undefined ? { isDraft: view.isDraft } : {}),
          ...(view.mergeable ? { mergeable: view.mergeable } : {}),
          ...(view.mergeStateStatus
            ? { mergeStateStatus: view.mergeStateStatus }
            : {}),
          checks: view.checks,
          ...(view.failingChecks.length > 0
            ? { failingChecks: view.failingChecks }
            : {}),
          ...(view.failingChecksTotal !== undefined
            ? { failingChecksTotal: view.failingChecksTotal }
            : {}),
          ...(view.pendingChecks && view.pendingChecks.length > 0
            ? { pendingChecks: view.pendingChecks }
            : {}),
          ...(view.pendingChecksTotal !== undefined
            ? { pendingChecksTotal: view.pendingChecksTotal }
            : {}),
          ...(view.reviewDecision
            ? { reviewDecision: view.reviewDecision }
            : {}),
        };
        if (activityResult?.kind === 'ok') {
          activity['commentsObservedAt'] = observedAt;
          if (activityResult.reviewDecision) {
            activity['reviewDecision'] = activityResult.reviewDecision;
          }
          if (activityResult.latestComment) {
            activity['latestComment'] = activityResult.latestComment;
          }
          if (activityResult.verification) {
            activity['verification'] = activityResult.verification;
          }
          if (
            typeof activityResult.unresolvedReviewThreads === 'number' &&
            activityResult.unresolvedReviewThreads > 0
          ) {
            activity['unresolvedReviewThreads'] =
              activityResult.unresolvedReviewThreads;
            if (
              activityResult.unresolvedReviewThreadAuthors &&
              activityResult.unresolvedReviewThreadAuthors.length > 0
            ) {
              activity['unresolvedReviewThreadAuthors'] =
                activityResult.unresolvedReviewThreadAuthors.slice(
                  0,
                  SESSION_PR_ACTIVITY_UNRESOLVED_THREAD_AUTHORS_LIMIT,
                );
              if (
                activityResult.unresolvedReviewThreadAuthors.length >
                SESSION_PR_ACTIVITY_UNRESOLVED_THREAD_AUTHORS_LIMIT
              ) {
                activity['unresolvedReviewThreadAuthorsTotal'] =
                  activityResult.unresolvedReviewThreadAuthors.length;
              }
            }
          }
          if (activityResult.unresolvedReviewThreadsTruncated) {
            activity['unresolvedReviewThreadsTruncated'] = true;
          }
          if (
            activityResult.approvedBy &&
            activityResult.approvedBy.length > 0
          ) {
            activity['approvedBy'] = activityResult.approvedBy.slice(
              0,
              SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT,
            );
            if (
              activityResult.approvedBy.length >
              SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT
            ) {
              activity['approvedByTotal'] = activityResult.approvedBy.length;
            }
          }
          if (activityResult.changesRequestedBy !== undefined) {
            activity['changesRequestedBy'] =
              activityResult.changesRequestedBy.slice(
                0,
                SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT,
              );
            if (
              activityResult.changesRequestedBy.length >
              SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT
            ) {
              activity['changesRequestedByTotal'] =
                activityResult.changesRequestedBy.length;
            }
          }
        }
        results.push({
          url: view.url,
          requestedUrl: url,
          kind: 'ok',
          state: view.state,
          ...(view.isDraft !== undefined ? { isDraft: view.isDraft } : {}),
          ...(view.headRefName ? { headRefName: view.headRefName } : {}),
          ...(view.baseRefName ? { baseRefName: view.baseRefName } : {}),
          ...(view.mergeStateStatus
            ? { mergeStateStatus: view.mergeStateStatus }
            : {}),
          activity,
        });
      } else {
        results.push({
          url,
          requestedUrl: url,
          kind: viewResult?.kind ?? 'failed',
          message:
            viewResult &&
            'message' in viewResult &&
            typeof viewResult.message === 'string'
              ? scrubError(
                  viewResult.message,
                  cwd,
                  auth,
                  'binary' in viewResult &&
                    typeof viewResult.binary === 'string'
                    ? viewResult.binary
                    : undefined,
                  gitRoot,
                )
              : 'Failed to refresh pull request status.',
        });
      }
    }
    return {
      protocolVersion: 1,
      kind: 'ok',
      results,
    };
  }

  refuse('unsupported_operation');
}
