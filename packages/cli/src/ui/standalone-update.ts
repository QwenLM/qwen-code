/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { spawn, execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import type { Stats } from 'node:fs';
import type { Dispatcher, Response as UndiciResponse } from 'undici';
import * as tar from 'tar';
import type { ReadEntry } from 'tar';
import semver from 'semver';
import type { JsRuntime } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { stripAnsiAndControl } from '@qwen-code/qwen-code-core/utils/textUtils.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { resolveProxyUrlForTarget } from '@qwen-code/qwen-code-core/utils/proxyUtils.js';
import {
  hasStandaloneArchiveLayout,
  standaloneRuntimePaths,
} from '../utils/installationInfo.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  AOT_PREVIEW_TARGETS,
  formatAotPreviewTag,
  parseAotPreviewTag,
} from '@qwen-code/serve/support/utils/aot-preview-release.js';
import {
  parseManagedRecoveryHandoff,
  rollbackManagedAdoptionMarker,
} from '@qwen-code/serve/managed-local-recovery.js';
import {
  managedBundleIdentity,
  stageManagedBundle,
} from './standalone-managed-bundle.js';
import {
  readManagedRuntimeTarget,
  type ManagedRuntimeTarget,
} from '../utils/managed-runtime-target.js';
import { loadUndici } from '../utils/load-undici.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import { verifySignature } from '../utils/standalone-update-verify.js';
import { updateEventEmitter } from '../utils/updateEventEmitter.js';
import { t } from '../i18n/index.js';

const debugLogger = createDebugLogger('STANDALONE_UPDATE');

const OSS_BASE =
  'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code';
const GITHUB_BASE = 'https://github.com/QwenLM/qwen-code/releases/download';
const FETCH_TIMEOUT_MS = 30_000;
const ARCHIVE_TIMEOUT_MS = 300_000; // 5 min — archives are 50–150 MB

const VALID_TARGETS = new Set([
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
  'win-x64',
]);

const SEMVER_RE = /^v?\d+\.\d+\.\d+(-[\w.-]+)?$/;

// Cap for the captured Expand-Archive stderr so the failure message stays
// within the updater's error echo budget (UPDATE_FAILURE_ECHO_LIMIT).
const EXTRACT_STDERR_LIMIT = 4096;

// True for a concrete version this updater can route: no dist-tags, no build
// metadata, no leading zeros. normalizeVersion throws on anything else, so
// every comparison against an untrusted version must gate on this first.
function isConcreteVersion(version: string): boolean {
  return SEMVER_RE.test(version) && semver.valid(version) !== null;
}

type TarFilterEntry = Stats | ReadEntry | { type?: string; linkpath?: unknown };

export interface StandaloneUpdateOptions {
  managedRuntime?: 'installed' | 'explicit';
  releaseTag?: string;
}

function canonicalPathForOverlap(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const segments: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return segments.length === 0 ? real : path.join(real, ...segments);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return resolved;
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      segments.unshift(path.basename(current));
      current = parent;
    }
  }
}

function pathContainsForOverlap(parent: string, child: string): boolean {
  const folds = process.platform === 'win32' || process.platform === 'darwin';
  const relative = path.relative(
    folds ? parent.toLowerCase() : parent,
    folds ? child.toLowerCase() : child,
  );
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function containsManagedStateOrRuntime(
  directory: string,
  runtimeLayoutDir: string,
): boolean {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => entry.name === 'state.json' && entry.isFile()))
    return true;
  if (
    path.resolve(directory) !== path.resolve(runtimeLayoutDir) &&
    entries.some((entry) => entry.name === 'manifest.json' && entry.isFile()) &&
    entries.some(
      (entry) =>
        (entry.name === 'server.jar' && entry.isFile()) ||
        (entry.name === 'jre' && entry.isDirectory()),
    )
  )
    return true;
  return entries.some(
    (entry) =>
      entry.isDirectory() &&
      !entry.isSymbolicLink() &&
      containsManagedStateOrRuntime(
        path.join(directory, entry.name),
        runtimeLayoutDir,
      ),
  );
}

function assertManagedStandaloneNoOverlap(standaloneDir: string) {
  if (!fs.existsSync(standaloneDir)) return;
  const rootDirs = [
    standaloneDir,
    `${standaloneDir}.old`,
    `${standaloneDir}.failed`,
  ];
  const roots = rootDirs.map(canonicalPathForOverlap);
  const candidates = [
    process.env['QWEN_MANAGED_LOCAL_RUNTIME_DIR'],
    path.join(Storage.getGlobalQwenDir(), 'managed-local'),
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    const resolved = canonicalPathForOverlap(candidate);
    if (
      roots.some(
        (root) =>
          pathContainsForOverlap(root, resolved) ||
          pathContainsForOverlap(resolved, root),
      )
    ) {
      throw new Error(
        'Managed data directory or explicit runtime overlaps the standalone installation or its .old/.failed backups. Move it outside the installation before updating.',
      );
    }
  }
  const overlapError =
    'Managed data directory or explicit runtime overlaps the standalone installation or its .old/.failed backups. Move it outside the installation before updating.';
  let ancestor = path.dirname(path.resolve(standaloneDir));
  while (ancestor !== path.dirname(ancestor)) {
    if (isManagedDataDirectory(ancestor)) throw new Error(overlapError);
    ancestor = path.dirname(ancestor);
  }
  for (const rootDir of rootDirs) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(rootDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    if (fs.existsSync(path.join(rootDir, 'state.json'))) {
      throw new Error(overlapError);
    }
    const runtimeLayoutDir = path.join(rootDir, 'lib', 'managed-runtime');
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const child = path.join(rootDir, entry.name);
      if (containsManagedStateOrRuntime(child, runtimeLayoutDir)) {
        throw new Error(overlapError);
      }
    }
  }
}

function readCurrentManagedRuntimeTarget(
  standaloneDir: string,
): { version: string; target: ManagedRuntimeTarget } | undefined {
  try {
    const manifest: unknown = JSON.parse(
      fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
    );
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
      return undefined;
    const version = (manifest as Record<string, unknown>)['version'];
    if (typeof version !== 'string' || !isConcreteVersion(version))
      return undefined;
    let pkg: unknown;
    try {
      pkg = JSON.parse(
        fs.readFileSync(
          path.join(standaloneDir, 'lib', 'package.json'),
          'utf8',
        ),
      );
    } catch {
      pkg = undefined;
    }
    return { version, target: readManagedRuntimeTarget(pkg, version) };
  } catch {
    return undefined;
  }
}

function isManagedDataDirectory(directory: string): boolean {
  try {
    const statePath = path.join(directory, 'state.json');
    const stat = fs.lstatSync(statePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024) {
      return false;
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    const record = parsed as Record<string, unknown>;
    return (
      record['schemaVersion'] === 1 &&
      typeof record['installationId'] === 'string' &&
      typeof record['publicToken'] === 'string'
    );
  } catch {
    return false;
  }
}

async function detectManagedRuntimeMode(
  standaloneDir: string,
  managedLocal: boolean,
): Promise<'installed' | 'explicit' | undefined> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    return undefined;
  }
  if (process.env['QWEN_MANAGED_LOCAL_RUNTIME_DIR']) return 'explicit';
  if (managedLocal) return undefined;
  const current = readCurrentManagedRuntimeTarget(standaloneDir);
  if (!current) return undefined;
  try {
    const { resolveManagedLocalRuntime } = await import(
      '@qwen-code/serve/managed-local-runtime.js'
    );
    const runtime = await resolveManagedLocalRuntime(
      path.join(standaloneDir, 'lib', 'cli.js'),
      undefined,
      {
        bundledManifest: {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: current.target.runtimeVersion,
          serverSha256: current.target.serverSha256 ?? null,
        },
        preferBundledCacheFallback: true,
        cacheOnly: true,
      },
    );
    return runtime ? 'installed' : undefined;
  } catch {
    // No verified local runtime cache; keep the plain standalone update path.
    return undefined;
  }
}

async function prepareCliManagedRuntime(
  standaloneDir: string,
  runtimeTarget: ManagedRuntimeTarget,
): Promise<
  | {
      commit(): Promise<{ rollback(): void } | undefined>;
    }
  | undefined
> {
  const cliEntry = path.join(standaloneDir, 'lib', 'cli.js');
  if (!fs.existsSync(cliEntry)) return undefined;
  const current = readCurrentManagedRuntimeTarget(standaloneDir);
  if (!current) {
    throw new Error(
      'Cannot determine the installed Managed runtime version for this update.',
    );
  }
  const [
    { resolveManagedLocalRuntime, readManagedLocalRuntimeMetadata },
    { resolveManagedUpdate },
  ] = await Promise.all([
    import('@qwen-code/serve/managed-local-runtime.js'),
    import('@qwen-code/serve/managed-local-update.js'),
  ]);
  const runtime = await resolveManagedLocalRuntime(
    cliEntry,
    process.env['QWEN_MANAGED_LOCAL_RUNTIME_DIR'],
    {
      bundledManifest: {
        schemaVersion: 1,
        protocolVersion: 1,
        runtimeVersion: current.target.runtimeVersion,
        serverSha256: current.target.serverSha256 ?? null,
      },
      preferBundledCacheFallback: true,
    },
  );
  const metadata = await readManagedLocalRuntimeMetadata(runtime);
  const plan = await resolveManagedUpdate(
    runtime,
    metadata.javaSource,
    path.join(Storage.getGlobalQwenDir(), 'managed-local'),
    process.env['QWEN_CODE_CLI'],
  );
  if (!plan) {
    throw new Error(
      'Managed runtime cannot be prepared automatically for this standalone update. Update from Web Shell or reinstall manually.',
    );
  }
  if (plan.needsConsent) {
    throw new Error(
      'Managed runtime adoption requires explicit consent in Web Shell before updating.',
    );
  }
  await plan.prepare(runtimeTarget);
  return {
    async commit() {
      await plan.recheck?.(runtimeTarget);
      const adoption = await plan.commit?.(runtimeTarget);
      return adoption ? { rollback: adoption.rollback } : undefined;
    },
  };
}

export function normalizeVersion(version: string): string {
  if (!isConcreteVersion(version)) {
    throw new Error(`Invalid version format: ${version}`);
  }
  return version.startsWith('v') ? version : `v${version}`;
}

function resolveStandaloneReleaseTag(
  newVersion: string,
  aot: boolean,
  releaseTag?: string,
): string {
  const normalized = normalizeVersion(newVersion);
  const bareVersion = normalized.slice(1);
  if (!aot) {
    if (releaseTag !== undefined) {
      throw new Error(
        'Release tag override is only supported for Bun AOT preview updates',
      );
    }
    return normalized;
  }
  if (releaseTag !== undefined) {
    const parsed = parseAotPreviewTag(releaseTag);
    if (!parsed) {
      throw new Error(`Invalid Bun AOT preview release tag: ${releaseTag}`);
    }
    if (!semver.eq(parsed.version, bareVersion)) {
      throw new Error(
        `Release tag ${releaseTag} does not match target version ${bareVersion}`,
      );
    }
    return parsed.tag;
  }
  return formatAotPreviewTag(bareVersion);
}

function validateTarget(target: string): void {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Unknown target: ${target}`);
  }
}

function isAotArchive(
  flavor: unknown,
  runtime: JsRuntime,
  target: string,
): boolean {
  if (flavor === undefined) return false;
  if (
    flavor !== 'bun-aot-preview' ||
    runtime !== 'bun' ||
    !AOT_PREVIEW_TARGETS.has(target)
  ) {
    throw new Error('Unsupported standalone archive flavor');
  }
  return true;
}

function archiveFilename(
  target: string,
  runtime: JsRuntime,
  aot: boolean,
): string {
  const ext = target.startsWith('win') ? 'zip' : 'tar.gz';
  const suffix = aot
    ? '-bun-aot-preview'
    : runtime === 'bun'
      ? '-opentui-preview'
      : '';
  return `qwen-code-${target}${suffix}.${ext}`;
}

function escapePS(s: string): string {
  return s.replace(/'/g, "''");
}

function resolveUpdateBaseUrl(): string | undefined {
  const value = process.env['QWEN_UPDATE_BASE_URL']?.trim();
  if (!value) return undefined;

  const invalidUrl = () =>
    new Error(
      'QWEN_UPDATE_BASE_URL must be an absolute HTTPS URL without credentials, query parameters, or a fragment.',
    );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidUrl();
  }
  if (
    !/^https:\/\//i.test(value) ||
    url.username ||
    url.password ||
    /[?#\s]/.test(value)
  ) {
    throw invalidUrl();
  }
  return url.href.replace(/\/+$/, '');
}

let cachedProxyDispatcher:
  | { key: string; ctor: unknown; dispatcher: Dispatcher }
  | undefined;

function getProxyDispatcher(
  undici: Awaited<ReturnType<typeof loadUndici>>,
  requestUrl: string,
): Dispatcher | undefined {
  if (typeof undici.EnvHttpProxyAgent !== 'function') {
    return undefined;
  }
  // Resolve against the request target so a NO_PROXY-excluded host stays
  // direct and a proxy this request will never consult is not validated.
  const proxyUrl = resolveProxyUrlForTarget(new URL(requestUrl), process.env);
  if (!proxyUrl) {
    return undefined;
  }
  const noProxy = process.env['no_proxy'] ?? process.env['NO_PROXY'];
  const key = JSON.stringify([proxyUrl, noProxy ?? '']);
  if (
    cachedProxyDispatcher?.key === key &&
    cachedProxyDispatcher.ctor === undici.EnvHttpProxyAgent
  ) {
    return cachedProxyDispatcher.dispatcher;
  }
  const previous = cachedProxyDispatcher?.dispatcher;
  // Set both keys: EnvHttpProxyAgent re-reads the raw environment for any key
  // left unset, resurrecting a SOCKS or unparseable value just rejected here.
  const dispatcher = new undici.EnvHttpProxyAgent({
    httpProxy: proxyUrl,
    httpsProxy: proxyUrl,
    ...(noProxy !== undefined ? { noProxy } : {}),
    headersTimeout: 0,
    bodyTimeout: 0,
  });
  cachedProxyDispatcher = {
    key,
    ctor: undici.EnvHttpProxyAgent,
    dispatcher,
  };
  if (previous && typeof previous.close === 'function') {
    void previous.close().catch(() => {});
  }
  return dispatcher;
}

async function tryFetch(
  url: string,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<
  | { response: UndiciResponse; error?: undefined }
  | { response?: undefined; error: Error }
> {
  try {
    // Lazy-load undici so it stays out of the eager startup closure
    // (issue #7264).
    const undici = await loadUndici();
    const dispatcher = getProxyDispatcher(undici, url);
    const res = await undici.fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      ...(dispatcher ? { dispatcher } : {}),
    });
    if (res.ok) return { response: res };
    await res.body?.cancel().catch(() => {});
    return { error: new Error(`HTTP ${res.status} ${res.statusText}`) };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    debugLogger.debug(`Fetch failed for ${url}: ${error.message}`);
    return { error };
  }
}

async function downloadWithFallback(
  versionPath: string,
  filename: string,
  timeoutMs = FETCH_TIMEOUT_MS,
  baseUrl?: string,
): Promise<UndiciResponse> {
  if (baseUrl) {
    const result = await tryFetch(
      `${baseUrl}/${versionPath}/${filename}`,
      timeoutMs,
    );
    if (result.response) return result.response;
    throw new Error(
      `Failed to download ${filename} from QWEN_UPDATE_BASE_URL: ${result.error.message}`,
    );
  }

  const ossUrl = `${OSS_BASE}/${versionPath}/${filename}`;
  const ossResult = await tryFetch(ossUrl, timeoutMs);
  if (ossResult.response) return ossResult.response;

  const ghUrl = `${GITHUB_BASE}/${versionPath}/${filename}`;
  const ghResult = await tryFetch(ghUrl, timeoutMs);
  if (ghResult.response) return ghResult.response;

  throw new Error(
    `Failed to download ${filename}: OSS (${ossResult.error?.message ?? 'unknown'}), GitHub (${ghResult.error?.message ?? 'unknown'})`,
  );
}

async function downloadChecksums(
  versionPath: string,
  baseUrl?: string,
): Promise<string> {
  const response = await downloadWithFallback(
    versionPath,
    'SHA256SUMS',
    FETCH_TIMEOUT_MS,
    baseUrl,
  );
  const text = await response.text();

  // Ed25519 signature verification of SHA256SUMS.
  // NOTE: Currently uses a test key. Once release CI signs with the production
  // key and publishes SHA256SUMS.sig, set QWEN_REQUIRE_SIGNATURE=1 to enforce.
  // Until then, verification is best-effort (passes when .sig exists, warns when not).
  const requireSig = process.env['QWEN_REQUIRE_SIGNATURE'] === '1';
  let sigResponse: UndiciResponse | undefined;
  try {
    sigResponse = await downloadWithFallback(
      versionPath,
      'SHA256SUMS.sig',
      FETCH_TIMEOUT_MS,
      baseUrl,
    );
  } catch (err) {
    debugLogger.debug('SHA256SUMS.sig not available:', err);
  }
  if (sigResponse) {
    const sigContent = await sigResponse.text();
    verifySignature(text, sigContent.trim());
    debugLogger.info('SHA256SUMS signature verified.');
  } else if (requireSig) {
    throw new Error(
      'SHA256SUMS.sig not found and QWEN_REQUIRE_SIGNATURE=1 is set',
    );
  } else {
    debugLogger.warn(
      'SHA256SUMS.sig not available — update integrity relies on SHA256 checksum only. ' +
        'Set QWEN_REQUIRE_SIGNATURE=1 to enforce signature verification.',
    );
  }

  return text;
}

function checksumLine(text: string, filename: string) {
  return text.split('\n').find((line) => {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) return false;
    // Handle GNU coreutils binary-mode prefix: "hash *filename"
    const name = parts[parts.length - 1]!.replace(/^\*/, '');
    return name === filename;
  });
}

function verifyChecksum(actualHash: string, filename: string, text: string) {
  const expectedLine = checksumLine(text, filename);
  if (!expectedLine) {
    throw new Error(`No checksum found for ${filename} in SHA256SUMS`);
  }
  const expectedHash = expectedLine.trim().split(/\s+/)[0]!;

  if (actualHash !== expectedHash) {
    throw new Error(
      `Checksum mismatch: expected ${expectedHash}, got ${actualHash}`,
    );
  }
}

const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024; // 512 MB

async function downloadToFile(
  versionPath: string,
  filename: string,
  destPath: string,
  baseUrl?: string,
): Promise<string> {
  const response = await downloadWithFallback(
    versionPath,
    filename,
    ARCHIVE_TIMEOUT_MS,
    baseUrl,
  );
  const body = response.body;
  if (!body) throw new Error('Empty response body');

  const contentLength = response.headers.get('content-length');
  if (contentLength && parseInt(contentLength, 10) > MAX_DOWNLOAD_BYTES) {
    await body.cancel().catch(() => {});
    throw new Error(
      `Download too large: ${contentLength} bytes exceeds ${MAX_DOWNLOAD_BYTES} limit`,
    );
  }

  const hash = createHash('sha256');
  let bytesWritten = 0;
  const dest = fs.createWriteStream(destPath);
  const sizeGuard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytesWritten += chunk.length;
      if (bytesWritten > MAX_DOWNLOAD_BYTES) {
        callback(
          new Error(`Download exceeded ${MAX_DOWNLOAD_BYTES} byte limit`),
        );
      } else {
        hash.update(chunk);
        callback(null, chunk);
      }
    },
  });
  await pipeline(Readable.fromWeb(body), sizeGuard, dest);
  return hash.digest('hex');
}

function isPathInside(base: string, candidate: string): boolean {
  const rel = path.relative(base, candidate);
  return (
    rel === '' ||
    (!!rel &&
      rel !== '..' &&
      !rel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rel))
  );
}

function normalizeTarEntryPath(entryPath: string): string | null {
  const parts = entryPath
    .split(/[\\/]+/)
    .filter((part) => part && part !== '.');
  if (parts.length === 0 || parts.includes('..')) {
    return null;
  }
  return parts.join('/');
}

export function isSafeTarLinkTarget(
  entryPath: string,
  linkPath: string,
  resolvedDest: string,
): boolean {
  if (path.posix.isAbsolute(linkPath) || path.win32.isAbsolute(linkPath)) {
    return false;
  }
  const normalizedEntryPath = normalizeTarEntryPath(entryPath);
  if (!normalizedEntryPath) {
    return false;
  }
  const archiveRoot = normalizedEntryPath.split('/')[0];
  const linkTarget = path.resolve(
    resolvedDest,
    path.posix.dirname(normalizedEntryPath),
    linkPath,
  );
  return isPathInside(path.join(resolvedDest, archiveRoot), linkTarget);
}

function getTarEntryType(entry: TarFilterEntry): string | undefined {
  if ('type' in entry) return entry.type;
  if ('isFile' in entry && entry.isFile()) return 'File';
  if ('isDirectory' in entry && entry.isDirectory()) return 'Directory';
  if ('isSymbolicLink' in entry && entry.isSymbolicLink()) {
    return 'SymbolicLink';
  }
  return undefined;
}

export function isSafeTarEntry(
  entryPath: string,
  entry: TarFilterEntry,
  resolvedDest: string,
): boolean {
  if (!isSafeTarEntryPath(entryPath)) return false;
  const entryType = getTarEntryType(entry);
  const linkPath = 'linkpath' in entry ? entry.linkpath : undefined;

  if (
    entryType !== 'File' &&
    entryType !== 'Directory' &&
    entryType !== 'SymbolicLink'
  ) {
    return false;
  }

  if (entryType === 'SymbolicLink') {
    if (linkPath === undefined) return false;
    return isSafeTarLinkTarget(entryPath, String(linkPath), resolvedDest);
  }

  return true;
}

function isAlreadyExistsError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === 'EEXIST'
  );
}

function validateExtractedPaths(
  resolvedDest: string,
  options: { symlinksOnly?: boolean } = {},
): void {
  const entries = fs.readdirSync(resolvedDest, {
    recursive: true,
    withFileTypes: true,
  });
  for (const entry of entries) {
    if (options.symlinksOnly && !entry.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(
      String(entry.parentPath || entry.path),
      entry.name,
    );
    let resolved: string;
    try {
      resolved = fs.realpathSync(fullPath);
    } catch (err) {
      fs.rmSync(resolvedDest, { recursive: true, force: true });
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Invalid archive entry: ${entry.name} could not be resolved (${detail})`,
      );
    }
    if (!isPathInside(resolvedDest, resolved)) {
      fs.rmSync(resolvedDest, { recursive: true, force: true });
      throw new Error(
        `Path traversal detected in archive: ${entry.name} resolves to ${resolved}`,
      );
    }
  }
}

export function isSafeTarEntryPath(entryPath: string): boolean {
  if (entryPath.length === 0) return false;
  if (path.posix.isAbsolute(entryPath) || path.win32.isAbsolute(entryPath)) {
    return false;
  }
  return normalizeTarEntryPath(entryPath) !== null;
}

async function extractArchive(
  archivePath: string,
  destDir: string,
  target: string,
  managedLocal = false,
): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });

  if (target.startsWith('win')) {
    await new Promise<void>((resolve, reject) => {
      // A PowerShell 7 parent (especially the Store build) passes its
      // PSModulePath down, steering Windows PowerShell 5.1 to the PS7 Archive
      // module, which fails to load or fails mid-extraction; PS5.1 resolves
      // its own compatible modules once the variable is absent. Env var names
      // are case-insensitive on Windows, so match any casing.
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (/^PSModulePath$/i.test(key)) delete env[key];
      }
      const ps = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          // ConsoleHost encodes redirected error output with the console
          // codepage (GBK on zh-CN machines), which our UTF-8 decode would
          // turn to mojibake; switching the encoding to UTF-8 first keeps
          // the diagnostics readable. windowsHide isolates the encoding
          // change from the caller's console; the child can still change
          // its own console code page. The catch keeps extraction working
          // if the encoding setter throws.
          'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; ' +
            // Expand-Archive errors can be non-terminating and still exit 0;
            // Stop turns the first error into a nonzero exit so a failure
            // cannot masquerade as success.
            `$ErrorActionPreference = 'Stop'; Expand-Archive -Path '${escapePS(archivePath)}' -DestinationPath '${escapePS(destDir)}' -Force`,
        ],
        { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
      );
      // Streaming decode so a multi-byte UTF-8 sequence split across chunks
      // still renders correctly.
      const decoder = new TextDecoder();
      let stderr = '';
      ps.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < EXTRACT_STDERR_LIMIT) {
          stderr += decoder
            .decode(chunk, { stream: true })
            .slice(0, EXTRACT_STDERR_LIMIT - stderr.length);
        }
      });
      ps.on('close', (code) => {
        stderr = (stderr + decoder.decode()).slice(0, EXTRACT_STDERR_LIMIT);
        if (code === 0) {
          resolve();
          return;
        }
        const detail = stripAnsiAndControl(stderr.replace(/\s+/g, ' '))
          .replace(/\p{Cf}/gu, '')
          .trim()
          .replace(/[\uD800-\uDBFF]$/, '');
        reject(
          new Error(
            `Expand-Archive exited with code ${code}${detail ? `: ${detail}` : ''}`,
          ),
        );
      });
      ps.on('error', reject);
    });
    const resolvedDest = fs.realpathSync(destDir);
    // Windows Expand-Archive has no pre-extraction filter like tar.extract,
    // so keep the full post-extraction traversal scan here. The Unix/tar path
    // can limit its defense-in-depth scan to symlinks because isSafeTarEntry
    // validates regular entry paths and rejects hardlinks before extraction.
    validateExtractedPaths(resolvedDest);
  } else {
    const resolvedDest = fs.realpathSync(destDir);
    let unsafeEntry = false;
    await tar.extract({
      file: archivePath,
      cwd: destDir,
      preservePaths: false,
      strict: managedLocal,
      filter: (p, entry) => {
        if (!managedLocal) return isSafeTarEntry(p, entry, resolvedDest);
        const type = getTarEntryType(entry);
        if (
          !isSafeTarEntryPath(p) ||
          (type !== 'File' && type !== 'Directory')
        ) {
          unsafeEntry = true;
          return false;
        }
        return true;
      },
    });
    if (unsafeEntry) throw new Error('Unsafe managed-local archive entry');
    validateExtractedPaths(fs.realpathSync(destDir), { symlinksOnly: true });
  }
  makeDirectoriesOwnerWritableSync(destDir);
}

/**
 * Runs a command and captures stdout, stderr, and exit code.
 */
function spawnAndCapture(
  command: string,
  args: string[],
  timeoutMs: number,
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env = { ...process.env };
  // Probe the shipped interpreter and CLI without inherited startup overrides.
  for (const key of Object.keys(env)) {
    if (
      /^(NODE_OPTIONS|BUN_OPTIONS|CLI_VERSION|QWEN_CODE_RELAUNCH_ARGS)$/i.test(
        key,
      )
    )
      delete env[key];
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = execFile(
      command,
      args,
      {
        env,
        cwd,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
      },
      (err, out, stderr) => {
        if (settled) return;
        settled = true;
        if (
          err &&
          (('killed' in err && err.killed) || ('signal' in err && err.signal))
        ) {
          reject(new Error('Smoke test timed out'));
          return;
        }
        if (err) {
          const exitCode =
            'code' in err && typeof err.code === 'number' ? err.code : 1;
          resolve({ exitCode, stdout: out || '', stderr: stderr || '' });
          return;
        }
        resolve({ exitCode: 0, stdout: out || '', stderr: stderr || '' });
      },
    );
    child.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new Error('Smoke test failed: unable to start new binary'));
    });
  });
}

/**
 * Verifies the bundled CLI runs and its launcher can load it.
 * Prevents replacing a working install with a broken binary.
 */
async function smokeTest(
  newInstallDir: string,
  target: string,
  runtime: JsRuntime,
  expectedVersion: string,
  aot: boolean,
): Promise<void> {
  const resolvedInstallDir = path.resolve(newInstallDir);
  const interpreter = target.startsWith('win')
    ? path.join(resolvedInstallDir, runtime, `${runtime}.exe`)
    : path.join(resolvedInstallDir, runtime, 'bin', runtime);
  const cliBin = path.join(resolvedInstallDir, 'lib', 'cli.js');

  if (!fs.existsSync(interpreter)) {
    throw new Error(
      `Smoke test failed: ${runtime} binary not found at ${interpreter}`,
    );
  }
  if (!fs.existsSync(cliBin)) {
    throw new Error(`Smoke test failed: CLI entry not found at ${cliBin}`);
  }

  // The archive and the user's project may both contain bunfig preloads.
  // mkdtemp creates an empty private directory (0700), shared by all probes.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-code-smoke-'));
  try {
    const identity = await spawnAndCapture(
      interpreter,
      [
        '-e',
        'console.log(JSON.stringify({runtime:process.versions.bun?"bun":"node",platform:process.platform,arch:process.arch}))',
      ],
      10_000,
      cwd,
    );
    let actual: unknown;
    try {
      actual = JSON.parse(identity.stdout);
    } catch {
      throw new Error('Smoke test failed: invalid interpreter identity');
    }
    const [platform, arch] = target.split('-');
    if (
      identity.exitCode !== 0 ||
      !actual ||
      typeof actual !== 'object' ||
      Array.isArray(actual) ||
      Reflect.get(actual, 'runtime') !== runtime ||
      Reflect.get(actual, 'platform') !==
        (platform === 'win' ? 'win32' : platform) ||
      Reflect.get(actual, 'arch') !== arch
    ) {
      throw new Error(
        'Smoke test failed: interpreter identity does not match the expected runtime and target',
      );
    }

    const { exitCode, stdout } = await spawnAndCapture(
      aot ? path.join(resolvedInstallDir, 'lib', 'qwen-aot') : interpreter,
      aot ? ['--version'] : [cliBin, '--version'],
      10_000,
      cwd,
    );
    if (exitCode !== 0) {
      throw new Error(
        `Smoke test failed: new binary exited with code ${exitCode}`,
      );
    }
    const version = stdout.trim();
    if (!SEMVER_RE.test(version)) {
      throw new Error('Smoke test failed: unexpected version output');
    }
    let versionMatches: boolean;
    try {
      versionMatches = semver.eq(version, expectedVersion);
    } catch {
      versionMatches = false;
    }
    if (!versionMatches) {
      throw new Error(
        'Smoke test failed: CLI version does not match the expected version',
      );
    }
    // The launcher's --version fast path only reads package metadata.
    const launcher = await spawnAndCapture(
      aot ? path.join(resolvedInstallDir, 'bin', 'qwen') : interpreter,
      aot
        ? ['--help']
        : [path.join(resolvedInstallDir, 'lib', 'cli-entry.js'), '--help'],
      10_000,
      cwd,
    );
    if (launcher.exitCode !== 0) {
      throw new Error('Smoke test failed: launcher could not load CLI');
    }
    debugLogger.info(`Smoke test passed: ${version}`);
  } finally {
    try {
      fs.rmSync(cwd, { recursive: true, force: true });
    } catch {
      debugLogger.warn('Could not remove the smoke test temporary directory');
    }
  }
}

// Check .deferred marker and .new directory for an in-flight swap from a
// previous Windows update. Called from both acquireLock fast-path and
// slow-path so that a freshly created lock file cannot bypass the check.
function pendingSwapError(standaloneDir: string): Error {
  return new Error(
    `A previous update left a pending swap at ${standaloneDir}.new. ` +
      'If no qwen-update.bat process is running, remove the pending swap and .qwen-update.lock, then try again.',
  );
}

// Marker-present variant of the pending-swap remedy: on these branches the
// .deferred marker itself is the artifact blocking the update, so the
// remedy must name it — removing only .new and the lock leaves the marker
// in place, and the next update hits the same marker branch again.
function deferredMarkerError(standaloneDir: string): Error {
  return new Error(
    `A previous update left a deferred-swap marker at ${standaloneDir}.deferred. ` +
      `If no qwen-update.bat process is running, remove the marker, the pending swap at ${standaloneDir}.new, and .qwen-update.lock, then try again.`,
  );
}

// A bat swap waits at most ~60s for the CLI and launcher to exit before
// moving directories, so a .new directory older than this without a
// .deferred marker cannot belong to a live swap: the bat deletes the marker
// when it exits, and the parent writes the marker right after spawning it —
// only a *fresh* marker-less .new can still be in flight.
const PENDING_SWAP_STALE_MS = 15 * 60 * 1000;

function checkDeferredSwap(standaloneDir: string): void {
  const deferredMarker = `${standaloneDir}.deferred`;
  let swapProvenDead = false;
  if (fs.existsSync(deferredMarker)) {
    let marker: string;
    try {
      marker = fs.readFileSync(deferredMarker, 'utf-8').trim();
    } catch {
      // A marker we cannot read cannot prove the bat is gone (EACCES/EBUSY/
      // EIO) — fail closed rather than deleting a swap that may be live.
      throw deferredMarkerError(standaloneDir);
    }
    const batPid = parseInt(marker, 10);
    if (!Number.isSafeInteger(batPid) || batPid <= 0 || batPid > 2147483647) {
      // A torn marker is no liveness proof either, and a value that cannot be a
      // PID makes process.kill throw ERR_INVALID_ARG_TYPE instead of answering
      // the liveness question. Send it to the error that carries the removal
      // steps rather than one that tells the user to wait.
      throw deferredMarkerError(standaloneDir);
    }
    if (!isProcessProvablyGone(batPid)) {
      // A PID that cannot be proven gone normally means the bat is still
      // swapping — but a hung bat or a reused PID would block every future
      // update forever, so an aged marker escapes to a deferred-marker remedy
      // instead. The parent writes the marker right after spawning the bat and
      // the bat deletes it on exit, so the marker's mtime ages the same way as
      // the marker-less .new check below. The escape must not authorize
      // deleting .new: a stale marker does not prove the swap directory is
      // safe to remove, so swapProvenDead stays false.
      let markerStale = false;
      try {
        markerStale =
          Date.now() - fs.statSync(deferredMarker).mtimeMs >
          PENDING_SWAP_STALE_MS;
      } catch {
        // unreadable — cannot prove age, keep waiting
      }
      if (markerStale) {
        // This branch fires precisely when the PID is not provably gone (alive,
        // or held by a process we may not signal), so the guard must stay
        // actionable when a qwen-update.bat really is running (hung bat: end it
        // first); with a reused PID no bat exists and the cleanup applies
        // directly.
        throw new Error(
          `A previous update left a deferred-swap marker at ${standaloneDir}.deferred. ` +
            `If a qwen-update.bat process is still running, end it first; then remove the marker, the pending swap at ${standaloneDir}.new, and .qwen-update.lock, and try again.`,
        );
      }
      throw new Error(
        'A previous update is still being applied. Please wait a moment and try again.',
      );
    }
    // The bat's PID is confirmed dead, so a leftover .new is residue.
    swapProvenDead = true;
    // Bat script has exited (or crashed) — clean up stale marker
    try {
      fs.unlinkSync(deferredMarker);
    } catch {
      // already gone
    }
  }

  const pendingDir = `${standaloneDir}.new`;
  if (fs.existsSync(pendingDir)) {
    if (!swapProvenDead) {
      // No marker: normally failed-swap residue (the bat deletes the marker
      // on exit), but the parent spawns the bat BEFORE writing the marker,
      // so a marker-less .new could still be mid-swap right now. Only a
      // provably stale directory is safe to remove.
      let stale = false;
      try {
        stale =
          Date.now() - fs.statSync(pendingDir).mtimeMs > PENDING_SWAP_STALE_MS;
      } catch {
        // unreadable — fail closed below
      }
      if (!stale) {
        throw pendingSwapError(standaloneDir);
      }
    }
    try {
      fs.rmSync(pendingDir, { recursive: true, force: true });
    } catch (err) {
      // Fail closed: continuing would let atomicReplace delete the .old
      // rollback snapshot before its own retry fails with the same error,
      // destroying the recovery route. Surface it as a pending-swap error so
      // acquireLock releases the freshly taken lock on the way out.
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `A previous update left a pending swap at ${pendingDir} that could not be removed (${reason}). ` +
          'Remove it and .qwen-update.lock, then try again.',
      );
    }
  }
}

export function acquireLock(lockPath: string, standaloneDir?: string): boolean {
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
    if (standaloneDir) {
      checkDeferredSwap(standaloneDir);
    }
    return true;
  } catch (fastPathErr) {
    if (
      fastPathErr instanceof Error &&
      (fastPathErr.message.startsWith('A previous update') ||
        fastPathErr.message.includes('pending swap'))
    ) {
      // Lock was acquired but deferred swap check failed — release the lock
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // best-effort
      }
      throw fastPathErr;
    }

    let pidStr: string;
    try {
      pidStr = fs.readFileSync(lockPath, 'utf-8').trim();
    } catch {
      // lock is held by another live process
      return false;
    }

    const pid = parseInt(pidStr, 10);
    if (!Number.isNaN(pid) && isProcessAlive(pid)) {
      throw Object.assign(new Error('Another update is already in progress'), {
        code: 'QWEN_UPDATE_IN_PROGRESS',
      });
    }

    if (standaloneDir) {
      checkDeferredSwap(standaloneDir);
    }

    try {
      fs.unlinkSync(lockPath);
      fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  }
}

function releaseLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // already gone
  }
}

// Remove an empty standaloneDir left behind by a failed first-time migration
// (no manifest.json means it was just mkdir'd, never populated). Prevents
// permanently blocking future updates with "exists but is not a standalone install".
function cleanupEmptyStandaloneDir(standaloneDir: string): void {
  const manifestPath = path.join(standaloneDir, 'manifest.json');
  if (fs.existsSync(standaloneDir) && !fs.existsSync(manifestPath)) {
    fs.rmSync(standaloneDir, { recursive: true, force: true });
  }
}

export type ShellPathUpdate = {
  rcFile?: string;
  blockAdded: boolean;
  error?: string;
};

export type BinWrapperArtifacts = {
  wrapperPath?: string;
  wrapperCreated: boolean;
  shellPathUpdate?: ShellPathUpdate;
  wrapperNeedsAttention?: boolean;
};

const UNSAFE_SHELL_CHARS = /[\0\n\r]/;
const UNSAFE_CMD_CHARS = /[&|<>^%!"`\n\r]/;

function assertSafeForSingleQuotedShellPath(p: string, context: string): void {
  if (UNSAFE_SHELL_CHARS.test(p)) {
    throw new Error(
      `${context} contains characters unsafe for shell embedding: ${p}`,
    );
  }
}

function shellQuoteForSh(p: string): string {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

function shellQuoteForFish(p: string): string {
  return shellQuoteForSh(p);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Unlike isProcessAlive, this treats "cannot tell" as "not gone": EPERM means
// the process exists but is not ours to signal (an elevated bat probed from an
// unelevated shell), which is no proof of death. Only ESRCH is. Callers that
// decide whether a lock is stealable keep using isProcessAlive — being
// conservative there would re-block updates forever. This is for the one gate
// that authorizes deleting a staged install.
function isProcessProvablyGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function setAsideUnrecognizedBackup(
  standaloneDir: string,
  oldDir: string,
): void {
  let destinationRoot: string | undefined;
  let destination: string;
  try {
    destinationRoot = fs.mkdtempSync(
      path.join(path.dirname(standaloneDir), '.qwen-backup-'),
    );
    destination = path.join(destinationRoot, 'bundle');
    fs.renameSync(oldDir, destination);
  } catch (error) {
    if (destinationRoot) {
      try {
        fs.rmdirSync(destinationRoot);
      } catch {
        // Keep the directory if it could not be removed.
      }
    }
    throw new Error(
      `Cannot move unrecognized backup at ${oldDir} aside: ${
        error instanceof Error ? error.message : String(error)
      }. Move it outside the installation directory and retry.`,
    );
  }
  writeStderrLineSafe(
    `Warning: Moved unrecognized backup at ${oldDir} aside to ${destination}.`,
  );
}

function atomicReplace(
  standaloneDir: string,
  newDir: string,
  lockPath: string,
  installation: ReturnType<typeof standaloneUpdateTarget>,
): 'done' | 'deferred' {
  const oldDir = `${standaloneDir}.old`;
  const pendingDir = `${standaloneDir}.new`;

  // Managed state can appear after preparation, including during activation.
  assertManagedStandaloneNoOverlap(standaloneDir);
  if (fs.lstatSync(oldDir, { throwIfNoEntry: false })) {
    const { target, runtime, aot, managedLocal } = installation;
    let recognized = false;
    if (managedLocal) {
      try {
        managedBundleIdentity(oldDir, target);
        recognized = true;
      } catch {
        recognized = false;
      }
    } else {
      try {
        const previous = readStandaloneBackupManifest(oldDir, detectTarget());
        recognized =
          previous?.target === target &&
          previous.runtime === runtime &&
          previous.aot === aot &&
          previous.managedLocal === managedLocal &&
          hasStandaloneArchiveLayout(oldDir, target, runtime, aot);
      } catch {
        recognized = false;
      }
    }
    if (recognized) {
      removeTreeSync(oldDir);
    } else {
      setAsideUnrecognizedBackup(standaloneDir, oldDir);
    }
  }

  if (os.platform() === 'win32') {
    // On Windows, the running node.exe holds file locks. Stage the new dir
    // as a sibling, then spawn a helper script that waits for this process
    // to exit before completing the swap.
    // Validate paths BEFORE any filesystem mutations
    if (
      UNSAFE_CMD_CHARS.test(standaloneDir) ||
      UNSAFE_CMD_CHARS.test(oldDir) ||
      UNSAFE_CMD_CHARS.test(pendingDir)
    ) {
      throw new Error(
        'Installation path contains characters unsafe for deferred update script',
      );
    }
    if (fs.existsSync(pendingDir)) {
      fs.rmSync(pendingDir, { recursive: true, force: true });
    }
    fs.renameSync(newDir, pendingDir);

    const lockFile = lockPath;
    const deferredMarker = `${standaloneDir}.deferred`;
    const logFile = path.join(path.dirname(standaloneDir), 'qwen-update.log');
    // Bat script runs detached after Node exits. It must:
    // 1. Wait for the CLI and its launcher to release file locks (<= 30s).
    // 2. Run both moves with errorlevel checks; if move #2 fails, roll back
    //    move #1 so the user is never left without a working install.
    // 3. Log success/failure to qwen-update.log for post-mortem (the bat
    //    runs with stdio:ignore — the log is the only diagnostic surface).
    // 4. Delete the .deferred marker so future `qwen update` calls know the
    //    swap is complete (the lock file alone is insufficient because
    //    acquireLock falls through when the Node PID is dead).
    const script = [
      '@echo off',
      'set /a TRIES=0',
      ':wait',
      'set /a TRIES+=1',
      'if %TRIES% GTR 30 goto proceed',
      `tasklist /FI "PID eq ${process.pid}" 2>nul | find "${process.pid}" >nul && (timeout /t 1 >nul & goto wait)`,
      ...(process.env['QWEN_CODE_LAUNCHER_PID']?.match(/^\d+$/)
        ? [
            'set /a LAUNCHER_TRIES=0',
            ':wait_launcher',
            'set /a LAUNCHER_TRIES+=1',
            'if %LAUNCHER_TRIES% GTR 30 goto proceed',
            `tasklist /FI "PID eq ${process.env['QWEN_CODE_LAUNCHER_PID']}" 2>nul | find "${process.env['QWEN_CODE_LAUNCHER_PID']}" >nul && (timeout /t 1 >nul & goto wait_launcher)`,
          ]
        : []),
      ':proceed',
      `echo [%DATE% %TIME%] starting swap >> "${logFile}"`,
      `move /Y "${standaloneDir}" "${oldDir}"`,
      'if errorlevel 1 goto move1_failed',
      `move /Y "${pendingDir}" "${standaloneDir}"`,
      'if errorlevel 1 goto move2_failed',
      `echo [%DATE% %TIME%] swap completed >> "${logFile}"`,
      'goto cleanup',
      ':move1_failed',
      `echo [%DATE% %TIME%] ERROR: failed to rename install to .old (errorlevel %errorlevel%) >> "${logFile}"`,
      'goto cleanup',
      ':move2_failed',
      `echo [%DATE% %TIME%] ERROR: failed to promote .new; rolling back >> "${logFile}"`,
      `move /Y "${oldDir}" "${standaloneDir}"`,
      'if errorlevel 1 (',
      `  echo [%DATE% %TIME%] CRITICAL: rollback also failed; manual recovery: move "${oldDir}" "${standaloneDir}" >> "${logFile}"`,
      ') else (',
      `  echo [%DATE% %TIME%] rollback succeeded >> "${logFile}"`,
      ')',
      ':cleanup',
      `del /F /Q "${deferredMarker}" 2>nul`,
      `del /F /Q "${lockFile}" 2>nul`,
      `del "%~f0"`,
    ].join('\r\n');
    const scriptPath = path.join(
      path.dirname(standaloneDir),
      'qwen-update.bat',
    );
    fs.writeFileSync(scriptPath, script);
    const child = spawn('cmd.exe', ['/c', scriptPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', (err) => {
      debugLogger.warn('Deferred bat script failed to spawn:', err);
    });
    child.unref();
    if (!child.pid) {
      throw new Error(
        'Failed to spawn deferred update script. Update was not applied.',
      );
    }
    // Write .deferred marker with the bat script PID so future `qwen update`
    // calls can detect the in-flight swap via isProcessProvablyGone(batPid).
    // acquireLock checks this marker before allowing lock theft.
    fs.writeFileSync(deferredMarker, String(child.pid));
    return 'deferred';
  } else {
    // Unix: rename is atomic on same filesystem. newDir is a sibling of
    // standaloneDir (same parent), so EXDEV won't happen.
    fs.renameSync(standaloneDir, oldDir);
    try {
      fs.renameSync(newDir, standaloneDir);
    } catch (promoteErr) {
      // Recovery rename can also fail (e.g. FS hiccup, oldDir grabbed by
      // another process). Surface BOTH errors with manual-recovery steps so
      // the user is never silently left with a missing install.
      try {
        fs.renameSync(oldDir, standaloneDir);
      } catch (rollbackErr) {
        const detail =
          `Standalone update failed AND rollback failed.\n` +
          `Original error: ${(promoteErr as Error).message}\n` +
          `Rollback error: ${(rollbackErr as Error).message}\n` +
          `Manual recovery: mv "${oldDir}" "${standaloneDir}"`;
        throw new Error(detail);
      }
      throw promoteErr;
    }
    // Keep .old for rollback instead of deleting immediately
    return 'done';
  }
}

/**
 * Ensures ~/.local/bin/qwen exists and points to the standalone install.
 * Required for npm→standalone migration so the new binary is on PATH.
 */
export function ensureBinWrapper(
  standaloneDir: string,
  target: string,
  runtime: JsRuntime = 'node',
): BinWrapperArtifacts {
  const binDir = path.join(path.dirname(standaloneDir), '..', 'bin');
  const artifacts: BinWrapperArtifacts = { wrapperCreated: false };
  const { launcher, interpreter, entryPoint } = standaloneRuntimePaths(
    standaloneDir,
    target,
    runtime,
  );
  const hasLauncher = fs.existsSync(launcher);

  try {
    fs.mkdirSync(binDir, { recursive: true });
    if (target.startsWith('win')) {
      if (UNSAFE_CMD_CHARS.test(standaloneDir)) {
        throw new Error(
          'standaloneDir contains characters unsafe for cmd.exe wrapper',
        );
      }
      const wrapperPath = path.join(binDir, 'qwen.cmd');
      artifacts.wrapperPath = wrapperPath;
      const content = hasLauncher
        ? `@echo off\r\ncall "${launcher}" %*\r\n`
        : `@echo off\r\nsetlocal\r\n` +
          `set "QWEN_CODE_LAUNCHER_PATH=${wrapperPath}"\r\n` +
          `${runtime === 'bun' ? 'if not defined QWEN_TUI_RENDERER set "QWEN_TUI_RENDERER=opentui"\r\n' : ''}` +
          `"${interpreter}" "${entryPoint}" %*\r\nexit /b %ERRORLEVEL%\r\n`;
      try {
        fs.writeFileSync(wrapperPath, content, { flag: 'wx' });
        artifacts.wrapperCreated = true;
      } catch (err) {
        if (!isAlreadyExistsError(err)) {
          throw err;
        }
        artifacts.wrapperNeedsAttention = !existingWrapperMatches(
          wrapperPath,
          standaloneDir,
        );
        if (!artifacts.wrapperNeedsAttention && !hasLauncher) {
          artifacts.wrapperNeedsAttention = !refreshLauncherlessWrapper(
            wrapperPath,
            content,
          );
        }
      }
    } else {
      assertSafeForSingleQuotedShellPath(standaloneDir, 'standaloneDir');
      const wrapperPath = path.join(binDir, 'qwen');
      artifacts.wrapperPath = wrapperPath;
      // Match install-qwen-standalone.sh's write_unix_wrapper and the
      // archive's writeShims: /usr/bin/env sh, single-quoted paths.
      const rendererDefault =
        runtime === 'bun'
          ? 'export QWEN_TUI_RENDERER="${QWEN_TUI_RENDERER:-opentui}"\n'
          : '';
      const content = hasLauncher
        ? `#!/usr/bin/env sh\nexec ${shellQuoteForSh(launcher)} "$@"\n`
        : `#!/usr/bin/env sh\n${rendererDefault}` +
          `QWEN_CODE_LAUNCHER_PATH=${shellQuoteForSh(wrapperPath)} ` +
          `exec ${shellQuoteForSh(interpreter)} ${shellQuoteForSh(entryPoint)} "$@"\n`;
      try {
        fs.writeFileSync(wrapperPath, content, { mode: 0o755, flag: 'wx' });
        artifacts.wrapperCreated = true;
      } catch (err) {
        if (!isAlreadyExistsError(err)) {
          throw err;
        }
        artifacts.wrapperNeedsAttention = !existingWrapperMatches(
          wrapperPath,
          standaloneDir,
        );
        if (!artifacts.wrapperNeedsAttention && !hasLauncher) {
          artifacts.wrapperNeedsAttention = !refreshLauncherlessWrapper(
            wrapperPath,
            content,
          );
        }
        if (!artifacts.wrapperNeedsAttention && !artifacts.wrapperCreated) {
          let executable = true;
          try {
            fs.accessSync(wrapperPath, fs.constants.X_OK);
          } catch {
            executable = false;
          }
          if (!executable) {
            try {
              if (fs.lstatSync(wrapperPath).isSymbolicLink()) {
                artifacts.wrapperNeedsAttention = true;
              } else {
                fs.chmodSync(wrapperPath, 0o755);
                fs.accessSync(wrapperPath, fs.constants.X_OK);
              }
            } catch {
              artifacts.wrapperNeedsAttention = true;
            }
          }
        }
      }
      artifacts.shellPathUpdate = ensurePathInShellRc(binDir);
    }
    return artifacts;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to create bin wrapper: ${detail}`);
  }
}

/**
 * Rewrites an existing wrapper that targets the launcher an activated archive
 * no longer ships, so the install stays launchable. Symlinks are left alone.
 */
function refreshLauncherlessWrapper(
  wrapperPath: string,
  content: string,
): boolean {
  try {
    if (fs.lstatSync(wrapperPath).isSymbolicLink()) {
      return false;
    }
    fs.writeFileSync(wrapperPath, content, { mode: 0o755 });
    if (process.platform !== 'win32') {
      fs.chmodSync(wrapperPath, 0o755);
    }
    return true;
  } catch (err) {
    debugLogger.warn('Failed to refresh bin wrapper:', err);
    return false;
  }
}

function isStandardStandaloneInstallPath(root: string): boolean {
  return (
    path.basename(root) === 'qwen-code' &&
    path.basename(path.dirname(root)) === 'lib'
  );
}

function wrapperTargetsStandalone(
  content: string,
  standaloneDir: string,
): boolean {
  const q = shellQuoteForSh;
  const entry = path.join(standaloneDir, 'lib', 'cli-entry.js');
  const expectedExecLines = [
    `exec ${q(path.join(standaloneDir, 'bin', 'qwen'))} "$@"`,
    `exec ${q(path.join(standaloneDir, 'node', 'bin', 'node'))} ${q(entry)} "$@"`,
    `exec ${q(path.join(standaloneDir, 'bun', 'bin', 'bun'))} ${q(entry)} "$@"`,
  ];
  const expectedLauncherlessExecs = expectedExecLines.slice(1);
  const expectedWindowsLines = [
    `call "${path.join(standaloneDir, 'bin', 'qwen.cmd')}" %*`,
    ...['node', 'bun'].map(
      (runtime) =>
        `"${path.join(standaloneDir, runtime, `${runtime}.exe`)}" "${entry}" %*`,
    ),
  ];
  return content.split(/\r?\n/u).some((line) => {
    const trimmed = line.trim();
    if (
      expectedExecLines.includes(trimmed) ||
      expectedWindowsLines.includes(trimmed)
    ) {
      return true;
    }
    return (
      trimmed.startsWith('QWEN_CODE_LAUNCHER_PATH=') &&
      expectedLauncherlessExecs.some((expected) => trimmed.endsWith(expected))
    );
  });
}

function existingWrapperMatches(
  wrapperPath: string,
  standaloneDir: string,
): boolean {
  try {
    return wrapperTargetsStandalone(
      fs.readFileSync(wrapperPath, 'utf-8'),
      standaloneDir,
    );
  } catch {
    return false;
  }
}

/**
 * Appends binDir to the user's shell rc file if not already present.
 * Mirrors the logic in install-qwen-standalone.sh maybe_update_shell_path.
 */
export function ensurePathInShellRc(binDir: string): ShellPathUpdate {
  assertSafeForSingleQuotedShellPath(binDir, 'binDir');

  const shell = process.env['SHELL'] || '';
  let rcFile: string | null = null;
  const home = process.env['HOME'] || os.homedir();

  if (shell.endsWith('/zsh')) {
    rcFile = path.join(home, '.zshrc');
  } else if (shell.endsWith('/bash')) {
    const bashrc = path.join(home, '.bashrc');
    const profile = path.join(home, '.bash_profile');
    // Match install-qwen-standalone.sh's maybe_update_shell_path logic:
    // prefer .bashrc when it exists, otherwise fall back to .bash_profile,
    // and create .bashrc if neither file exists.
    if (fs.existsSync(bashrc)) {
      rcFile = bashrc;
    } else if (fs.existsSync(profile)) {
      rcFile = profile;
    } else {
      rcFile = bashrc;
    }
  } else if (shell.endsWith('/fish')) {
    rcFile = path.join(home, '.config', 'fish', 'config.fish');
  }

  if (!rcFile) return { blockAdded: false };

  try {
    const content = fs.existsSync(rcFile)
      ? fs.readFileSync(rcFile, 'utf-8')
      : '';
    // Use begin/end block markers matching install-qwen-standalone.sh's
    // maybe_update_shell_path, so the update codepath is idempotent with the
    // install script and does not produce duplicate PATH entries.
    const beginMarker = '# Qwen Code PATH block begin';
    const endMarker = '# Qwen Code PATH block end';
    const legacyMarker = '# Added by Qwen Code standalone installer';
    if (content.includes(beginMarker) && content.includes(endMarker)) {
      return { rcFile, blockAdded: false };
    }
    if (content.includes(legacyMarker)) return { rcFile, blockAdded: false };

    const exportLine = shell.endsWith('/fish')
      ? `set -gx PATH ${shellQuoteForFish(binDir)} $PATH`
      : `export PATH=${shellQuoteForSh(binDir)}:$PATH`;

    const block = `\n${beginMarker}\n${exportLine}\n${endMarker}\n`;
    fs.mkdirSync(path.dirname(rcFile), { recursive: true });
    fs.appendFileSync(rcFile, block);
    debugLogger.info(`Added ${binDir} to ${rcFile}`);
    return { rcFile, blockAdded: true };
  } catch (err) {
    debugLogger.debug('Failed to update shell rc:', err);
    return {
      rcFile,
      blockAdded: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function writeStandaloneRollbackInfo(
  standaloneDir: string,
  packageVersion: string,
  isFirstTimeMigration: boolean,
): void {
  const oldDir = `${standaloneDir}.old`;
  if (!fs.existsSync(oldDir)) return;
  if (isFirstTimeMigration) {
    removeTreeSync(oldDir);
    return;
  }
  try {
    const oldManifestPath = path.join(oldDir, 'manifest.json');
    let oldVersion = 'unknown';
    if (fs.existsSync(oldManifestPath)) {
      const oldManifest = JSON.parse(
        fs.readFileSync(oldManifestPath, 'utf-8'),
      ) as { version?: string };
      oldVersion = oldManifest.version || 'unknown';
    }
    fs.writeFileSync(
      path.join(oldDir, '.qwen-rollback-info.json'),
      JSON.stringify(
        {
          preservedVersion: oldVersion,
          updatedTo: normalizeVersion(packageVersion),
          timestamp: new Date().toISOString(),
          reason: 'auto-update',
        },
        null,
        2,
      ),
    );
  } catch {
    // Non-critical — rollback still works without metadata
  }
}

function refreshStandaloneBinWrapper(
  standaloneDir: string,
  target: string,
  runtime: JsRuntime,
  aot: boolean,
  isFirstTimeMigration: boolean,
  createIfMissing = true,
): BinWrapperArtifacts | undefined {
  // The preview owns only its private bin/qwen. Never repoint the user's stable command.
  if (aot) return undefined;
  if (!createIfMissing) {
    const wrapperPath = path.join(
      path.dirname(standaloneDir),
      '..',
      'bin',
      target.startsWith('win') ? 'qwen.cmd' : 'qwen',
    );
    if (
      !fs.existsSync(wrapperPath) &&
      !isStandardStandaloneInstallPath(standaloneDir)
    ) {
      return undefined;
    }
  }
  try {
    const artifacts = ensureBinWrapper(standaloneDir, target, runtime);
    surfaceBinWrapperWarnings(artifacts);
    return artifacts;
  } catch (wrapperErr) {
    debugLogger.warn('Failed to refresh bin wrapper:', wrapperErr);
    updateEventEmitter.emit('update-info', {
      message: isFirstTimeMigration
        ? 'Update installed, but the PATH wrapper could not be created. ' +
          'Add the standalone bin directory to your PATH manually, or re-run the update.'
        : 'Update completed, but the PATH wrapper could not be refreshed. ' +
          'The existing installation remains usable.',
    });
    return undefined;
  }
}

function surfaceBinWrapperWarnings(artifacts?: BinWrapperArtifacts): void {
  if (!artifacts) return;
  if (artifacts.wrapperNeedsAttention && artifacts.wrapperPath) {
    const message =
      `Update completed, but the existing wrapper at ${artifacts.wrapperPath} ` +
      'does not point to this standalone installation.';
    debugLogger.warn(message);
    updateEventEmitter.emit('update-info', { message });
  }
  if (artifacts.shellPathUpdate?.error && artifacts.shellPathUpdate.rcFile) {
    const message =
      `Update completed, but ${artifacts.shellPathUpdate.rcFile} could not be updated. ` +
      'Add ~/.local/bin to PATH manually.';
    debugLogger.warn(message);
    updateEventEmitter.emit('update-info', { message });
  }
}

function cleanupShellPathBlock(rcFile: string): void {
  try {
    if (!fs.existsSync(rcFile)) return;
    const content = fs.readFileSync(rcFile, 'utf-8');
    const blockPattern =
      /\n?# Qwen Code PATH block begin\n(?:.|\n)*?\n# Qwen Code PATH block end\n?/;
    const nextContent = content.replace(blockPattern, '');
    if (nextContent !== content) {
      fs.writeFileSync(rcFile, nextContent);
    }
  } catch (err) {
    debugLogger.debug('Failed to roll back shell rc PATH block:', err);
  }
}

export function cleanupFirstTimeMigrationArtifacts(
  artifacts?: BinWrapperArtifacts,
): void {
  if (!artifacts) return;
  if (artifacts.wrapperCreated && artifacts.wrapperPath) {
    try {
      fs.unlinkSync(artifacts.wrapperPath);
    } catch (err) {
      debugLogger.debug('Failed to roll back bin wrapper:', err);
    }
  }
  if (
    artifacts.shellPathUpdate?.blockAdded &&
    artifacts.shellPathUpdate.rcFile
  ) {
    cleanupShellPathBlock(artifacts.shellPathUpdate.rcFile);
  }
}

/**
 * Detect the current platform target string for standalone archives.
 */
function detectTarget(): string {
  const platform = os.platform();
  const arch = os.arch();
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
  }
  if (platform === 'win32') return 'win-x64';
  if (platform === 'linux') {
    if (arch === 'arm64') return 'linux-arm64';
    if (arch === 'x64') return 'linux-x64';
  }
  throw new Error(`Unsupported platform: ${platform}-${arch}`);
}

function standaloneUpdateTarget(standaloneDir: string): {
  target: string;
  runtime: JsRuntime;
  version?: string;
  aot: boolean;
  isFirstTimeMigration: boolean;
  managedLocal: boolean;
} {
  let managedLocal = false;
  let target: string;
  let runtime: JsRuntime = 'node';
  let version: string | undefined;
  let isFirstTimeMigration = false;
  let aot = false;
  const manifestPath = path.join(standaloneDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    const invalidManifestMessage =
      `Invalid installed standalone manifest at ${manifestPath}. ` +
      "Restore this installation's manifest from a known-good backup, or " +
      'reinstall the same runtime flavor in a new directory. ' +
      'Keep the current installation and backup until recovery is verified.';
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    } catch {
      throw new Error(invalidManifestMessage);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(invalidManifestMessage);
    }
    const manifest = parsed as {
      target?: string;
      runtime?: unknown;
      flavor?: unknown;
      version?: string;
      managedLocal?: unknown;
    };
    if (
      manifest.runtime !== undefined &&
      manifest.runtime !== 'node' &&
      manifest.runtime !== 'bun'
    ) {
      throw new Error('Unknown standalone runtime');
    }
    runtime = manifest.runtime ?? 'node';
    target = manifest.target ?? detectTarget();
    aot = isAotArchive(manifest.flavor, runtime, target);
    version = manifest.version;
    managedLocal = manifest.managedLocal === true;
    if (
      manifest.managedLocal !== undefined &&
      typeof manifest.managedLocal !== 'boolean'
    ) {
      throw new Error(invalidManifestMessage);
    }
    if (
      managedLocal &&
      (runtime !== 'node' ||
        target !== detectTarget() ||
        target.startsWith('win'))
    ) {
      throw new Error('Unsupported managed-local standalone target or runtime');
    }
  } else if (fs.existsSync(standaloneDir)) {
    // Directory exists but has no manifest — not a managed Qwen install.
    // Refuse to overwrite to avoid data loss.
    throw new Error(
      `${standaloneDir} exists but is not a Qwen Code standalone install. Remove it manually to proceed.`,
    );
  } else {
    // First-time migration from npm — directory will be created after lock
    target = detectTarget();
    isFirstTimeMigration = true;
  }
  validateTarget(target);
  return { target, runtime, version, aot, isFirstTimeMigration, managedLocal };
}

function makeDirectoriesOwnerWritableSync(root: string): void {
  let info;
  try {
    info = fs.lstatSync(root);
  } catch {
    return;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return;
  if ((info.mode & 0o700) !== 0o700) {
    try {
      fs.chmodSync(root, info.mode | 0o700);
    } catch {
      // Leave directories we cannot chmod untouched.
    }
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    makeDirectoriesOwnerWritableSync(path.join(root, entry));
  }
}

function removeTreeSync(root: string): void {
  makeDirectoriesOwnerWritableSync(root);
  fs.rmSync(root, { recursive: true, force: true });
}

function standaloneDirectoryIdentity(standaloneDir: string) {
  if (!fs.existsSync(standaloneDir)) return undefined;
  const { dev, ino, birthtimeMs } = fs.statSync(standaloneDir);
  return { dev, ino, birthtimeMs };
}

function downloadedStandaloneManifest(
  standaloneDir: string,
  fallbackTarget?: string,
) {
  const manifest: unknown = JSON.parse(
    fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
  );
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Invalid downloaded standalone manifest');
  }
  const {
    name,
    version,
    target: manifestTarget,
    runtime,
    flavor,
    managedLocal,
  } = manifest as Record<string, unknown>;
  if (
    name !== '@qwen-code/qwen-code' ||
    typeof version !== 'string' ||
    !isConcreteVersion(version)
  ) {
    throw new Error('Invalid downloaded standalone name or version');
  }
  const target = manifestTarget === undefined ? fallbackTarget : manifestTarget;
  if (typeof target !== 'string') {
    throw new Error(
      'Downloaded standalone manifest requires an explicit target',
    );
  }
  validateTarget(target);
  // Archives published before v0.23.0 predate the runtime field; the
  // installed-manifest reader already defaults them to the node flavor.
  const resolvedRuntime = runtime === undefined ? 'node' : runtime;
  if (resolvedRuntime !== 'node' && resolvedRuntime !== 'bun') {
    throw new Error('Downloaded standalone manifest requires a valid runtime');
  }
  const aot = isAotArchive(flavor, resolvedRuntime, target);
  if (aot && 'interpreter' in manifest) {
    throw new Error(
      'AOT archives must use the bundled bun/bin/bun interpreter',
    );
  }
  if (managedLocal !== undefined && typeof managedLocal !== 'boolean') {
    throw new Error('Invalid downloaded managed-local marker');
  }
  return {
    target,
    runtime: resolvedRuntime,
    version,
    aot,
    managedLocal: managedLocal === true,
  };
}

function validateStandaloneArchive(
  newInstallDir: string,
  target: string,
  runtime: JsRuntime,
  aot: boolean,
  packageVersion: string,
  expectedManagedLocal: boolean,
) {
  if (!fs.existsSync(path.join(newInstallDir, 'manifest.json'))) {
    throw new Error(
      'Extracted archive does not contain expected qwen-code directory',
    );
  }
  const extracted = downloadedStandaloneManifest(newInstallDir);
  if (
    extracted.target !== target ||
    extracted.runtime !== runtime ||
    extracted.aot !== aot ||
    !semver.eq(extracted.version, packageVersion)
  ) {
    throw new Error(
      'Downloaded archive does not match the expected target, runtime and version',
    );
  }
  if (!expectedManagedLocal && extracted.managedLocal) {
    throw new Error('Unexpected managed payload in Node archive');
  }
  if (!hasStandaloneArchiveLayout(newInstallDir, target, runtime, aot)) {
    throw new Error(
      'Downloaded archive is missing the standalone executable layout (bundled runtime and lib/cli-entry.js)',
    );
  }
}

function recoveryStamp(current: string, previous: string) {
  return createHash('sha256')
    .update(JSON.stringify([process.pid, current, previous]))
    .digest('hex');
}

function readStandaloneBackupManifest(
  directory: string,
  fallbackTarget?: string,
) {
  try {
    if (
      !fs.lstatSync(directory).isDirectory() ||
      !fs.lstatSync(path.join(directory, 'manifest.json')).isFile()
    )
      return undefined;
    return downloadedStandaloneManifest(directory, fallbackTarget);
  } catch {
    return undefined;
  }
}

function restoreManagedPair(
  root: string,
  stamp: string,
  identify: (directory: string) => string,
) {
  const parent = path.dirname(root);
  const lock = path.join(parent, '.qwen-update.lock');
  if (!acquireLock(lock)) throw new Error('Another update is in progress');
  try {
    const backup = `${root}.old`;
    if (recoveryStamp(identify(root), identify(backup)) !== stamp)
      throw new Error('Managed installation changed before rollback');
    assertManagedStandaloneNoOverlap(root);
    let failed = `${root}.failed`;
    if (fs.existsSync(failed)) {
      if (readStandaloneBackupManifest(failed)) {
        removeTreeSync(failed);
      } else {
        failed = path.join(
          fs.mkdtempSync(path.join(parent, '.qwen-failed-')),
          'bundle',
        );
      }
    }
    fs.renameSync(root, failed);
    try {
      fs.renameSync(backup, root);
    } catch (error) {
      fs.renameSync(failed, root);
      throw error;
    }
    writeStderrLineSafe(`Preserved failed Managed installation at ${failed}.`);
  } finally {
    releaseLock(lock);
  }
}

function isManagedAdoptionMarkerPath(markerPath: string) {
  if (!path.isAbsolute(markerPath) || path.resolve(markerPath) !== markerPath)
    return false;
  const runtimeRoot = path.join(Storage.getGlobalQwenDir(), 'managed-runtime');
  const relative = path.relative(runtimeRoot, markerPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    return false;
  const parts = relative.split(path.sep);
  return (
    parts.length === 3 &&
    parts[2] === '.adopted-runtime' &&
    semver.valid(parts[0]) === parts[0] &&
    /^(?:darwin|linux)-(?:arm64|x64)$/u.test(parts[1] ?? '')
  );
}

export function recoverManagedUpdate(handoff: string): {
  file: string;
  args: string[];
} {
  const parsed = parseManagedRecoveryHandoff(handoff);
  const root = path.resolve(process.execPath, '../../..');
  if (process.execPath !== path.join(root, 'node', 'bin', 'node'))
    throw new Error('Invalid Managed recovery context');
  if (
    parsed.adoptionMarker &&
    !isManagedAdoptionMarkerPath(parsed.adoptionMarker.path)
  )
    throw new Error('Invalid Managed recovery context');
  const { target, runtime, managedLocal } = standaloneUpdateTarget(root);
  restoreManagedPair(root, parsed.stamp, (dir) =>
    managedLocal
      ? managedBundleIdentity(dir, target)
      : JSON.stringify(standaloneDirectoryIdentity(dir)),
  );
  if (parsed.adoptionMarker) {
    try {
      rollbackManagedAdoptionMarker(parsed.adoptionMarker);
    } catch (error) {
      writeStderrLineSafe(
        `Managed runtime adoption marker rollback skipped: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  const paths = standaloneRuntimePaths(root, target, runtime);
  const wrapper = path.join(path.dirname(root), '..', 'bin', 'qwen');
  const executableFile = (file: string) => {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile()) return false;
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const launcherUsable = executableFile(paths.launcher);
  const interpreterEntryUsable =
    executableFile(paths.interpreter) &&
    fs.lstatSync(paths.entryPoint, { throwIfNoEntry: false })?.isFile() ===
      true;
  const wrapperContent = () => {
    try {
      return fs.readFileSync(wrapper, 'utf8');
    } catch {
      return undefined;
    }
  };
  const wrapperExecutable = () => {
    try {
      fs.accessSync(wrapper, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const wrapperContentUsable = (content: string | undefined) => {
    if (content === undefined) return false;
    const lines = content.split(/\r?\n/u).map((line) => line.trim());
    const internalExec = `exec ${shellQuoteForSh(paths.launcher)} "$@"`;
    const launcherlessExec = `exec ${shellQuoteForSh(paths.interpreter)} ${shellQuoteForSh(paths.entryPoint)} "$@"`;
    if (lines.includes(internalExec) && launcherUsable) return true;
    return (
      interpreterEntryUsable &&
      lines.some(
        (line) =>
          line === launcherlessExec ||
          (line.startsWith('QWEN_CODE_LAUNCHER_PATH=') &&
            line.endsWith(launcherlessExec)),
      )
    );
  };
  const wrapperUsable = () =>
    wrapperContentUsable(wrapperContent()) && wrapperExecutable();
  const initialWrapper = wrapperContent();
  if (wrapperContentUsable(initialWrapper) && !wrapperExecutable()) {
    try {
      if (!fs.lstatSync(wrapper).isSymbolicLink()) {
        fs.chmodSync(wrapper, 0o755);
      }
    } catch {
      // Leave an unreadable or symlinked wrapper untouched.
    }
  }
  if (wrapperUsable()) {
    return { file: wrapper, args: [wrapper] };
  }
  if (launcherUsable) {
    return { file: paths.launcher, args: [paths.launcher] };
  }
  const staleWrapper = (() => {
    const info = fs.lstatSync(wrapper, { throwIfNoEntry: false });
    if (!info?.isFile() || info.isSymbolicLink()) return false;
    const content = wrapperContent();
    return (
      content !== undefined &&
      wrapperTargetsStandalone(content, root) &&
      !wrapperContentUsable(content)
    );
  })();
  if (
    (!fs.existsSync(wrapper) || staleWrapper) &&
    interpreterEntryUsable &&
    isStandardStandaloneInstallPath(root)
  ) {
    const content = `#!/usr/bin/env sh\nQWEN_CODE_LAUNCHER_PATH=${shellQuoteForSh(wrapper)} exec ${shellQuoteForSh(paths.interpreter)} ${shellQuoteForSh(paths.entryPoint)} "$@"\n`;
    try {
      fs.mkdirSync(path.dirname(wrapper), { recursive: true });
      if (!fs.existsSync(wrapper)) {
        fs.writeFileSync(wrapper, content, { mode: 0o755, flag: 'wx' });
      } else {
        const temp = `${wrapper}.recovery-${process.pid}`;
        try {
          fs.writeFileSync(temp, content, { mode: 0o755, flag: 'wx' });
          fs.chmodSync(temp, 0o755);
          fs.renameSync(temp, wrapper);
        } catch (error) {
          try {
            fs.rmSync(temp, { force: true });
          } catch {
            // Ignore cleanup failures for the temporary wrapper.
          }
          throw error;
        }
      }
    } catch (error) {
      writeStderrLineSafe(
        `Failed to repair Managed recovery launcher: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  if (wrapperUsable()) {
    return { file: wrapper, args: [wrapper] };
  }
  return {
    file: paths.interpreter,
    args: [paths.interpreter, paths.entryPoint],
  };
}

export async function prepareStandaloneUpdate(
  standaloneDir: string,
  newVersion: string,
  options?: StandaloneUpdateOptions,
): Promise<{
  activate(
    beforeActivate?: () => Promise<{ rollback?(): void } | undefined>,
  ): Promise<'done' | 'deferred'>;
  installedIdentity?: ReturnType<typeof standaloneDirectoryIdentity>;
  rollbackActivation?(): void;
  recoveryStamp?: string;
  managedRuntimeTarget?: ManagedRuntimeTarget;
  cleanup(): void;
}> {
  normalizeVersion(newVersion);
  assertManagedStandaloneNoOverlap(standaloneDir);
  const installation = standaloneUpdateTarget(standaloneDir);
  const { target, runtime, version, aot, managedLocal } = installation;
  const packageVersion = aot
    ? newVersion.replace(/-r[1-9]\d*$/, '')
    : newVersion;
  if (
    (managedLocal || options?.managedRuntime) &&
    version &&
    semver.valid(version) &&
    semver.gt(version, packageVersion)
  ) {
    throw new Error(
      'Installing an older version over a newer standalone installation is not allowed.',
    );
  }
  const baseUrl = resolveUpdateBaseUrl();
  const identity = standaloneDirectoryIdentity(standaloneDir);
  let filename = archiveFilename(target, runtime, aot);
  const tag = resolveStandaloneReleaseTag(newVersion, aot, options?.releaseTag);
  const parent = path.dirname(standaloneDir);
  const installed = managedLocal
    ? managedBundleIdentity(standaloneDir, target)
    : undefined;
  const directory = fs.mkdtempSync(
    managedLocal || options?.managedRuntime
      ? path.join(parent, '.qwen-code-update-')
      : path.join(os.tmpdir(), 'qwen-code-update-'),
  );
  const cleanup = () => {
    process.off('exit', cleanup);
    try {
      removeTreeSync(directory);
    } catch {
      // The process may exit with the archive stream still open on Windows.
    }
  };
  process.on('exit', cleanup);
  try {
    const sums = managedLocal
      ? await downloadChecksums(tag, baseUrl)
      : undefined;
    const dedicated = `qwen-code-managed-local-${target}.tar.gz`;
    if (sums && checksumLine(sums, dedicated)) filename = dedicated;
    const archivePath = path.join(directory, filename);
    const archiveHash = await downloadToFile(
      tag,
      filename,
      archivePath,
      baseUrl,
    );
    verifyChecksum(
      archiveHash,
      filename,
      sums ?? (await downloadChecksums(tag, baseUrl)),
    );
    if (managedLocal || options?.managedRuntime) {
      const extractDir = path.join(directory, 'extracted');
      await extractArchive(archivePath, extractDir, target, true);
      const staged = path.join(extractDir, 'qwen-code');
      validateStandaloneArchive(
        staged,
        target,
        runtime,
        aot,
        newVersion,
        managedLocal,
      );
      const readStagedPackage = (): unknown => {
        try {
          return JSON.parse(
            fs.readFileSync(path.join(staged, 'lib', 'package.json'), 'utf8'),
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT')
            return undefined;
          throw error;
        }
      };
      const runtimeTarget = readManagedRuntimeTarget(
        readStagedPackage(),
        tag.slice(1),
      );
      const checkTargetMetadata = () => {
        const current = readManagedRuntimeTarget(
          readStagedPackage(),
          tag.slice(1),
        );
        if (
          current.runtimeVersion !== runtimeTarget.runtimeVersion ||
          current.serverSha256 !== runtimeTarget.serverSha256
        )
          throw new Error(
            'Target CLI runtime metadata changed during download',
          );
      };
      const checkAdoption = () => {
        if (options?.managedRuntime !== 'explicit') return;
        const pkg = readStagedPackage();
        if (
          !pkg ||
          typeof pkg !== 'object' ||
          Array.isArray(pkg) ||
          (pkg as Record<string, unknown>)['managedRuntimeAdoption'] !== 1
        )
          throw new Error(
            'Target CLI does not support Managed runtime adoption.',
          );
      };
      checkAdoption();
      if (managedLocal)
        await stageManagedBundle(
          standaloneDir,
          staged,
          filename === dedicated,
          runtimeTarget,
        );
      await smokeTest(staged, target, runtime, newVersion, aot);
      const identify = (dir: string) =>
        managedLocal
          ? managedBundleIdentity(dir, target)
          : JSON.stringify(standaloneDirectoryIdentity(dir));
      const originalIdentity = installed ?? JSON.stringify(identity);
      const stagedIdentity = identify(staged);
      const checkPreparedInstallation = () => {
        if (
          identify(standaloneDir) !== originalIdentity ||
          identify(staged) !== stagedIdentity ||
          standaloneUpdateTarget(standaloneDir).version !== version
        ) {
          throw new Error(
            'The standalone installation changed during download',
          );
        }
        checkAdoption();
        checkTargetMetadata();
      };
      const lock = path.join(parent, '.qwen-update.lock');
      const stamp = recoveryStamp(stagedIdentity, originalIdentity);
      return {
        managedRuntimeTarget: runtimeTarget,
        installedIdentity: identity,
        recoveryStamp: stamp,
        rollbackActivation() {
          restoreManagedPair(standaloneDir, stamp, identify);
        },
        async activate(beforeActivate) {
          let activationRollback: { rollback?(): void } | undefined;
          try {
            if (!acquireLock(lock))
              throw new Error('Another update is already in progress');
            try {
              checkPreparedInstallation();
              if (managedLocal) {
                const { verifyBundledRuntime } = await import(
                  '@qwen-code/serve/managed-local-update.js'
                );
                await verifyBundledRuntime(
                  path.join(staged, 'lib', 'managed-runtime'),
                  runtimeTarget,
                );
              }
              activationRollback = await beforeActivate?.();
              checkPreparedInstallation();
              const result = atomicReplace(
                standaloneDir,
                staged,
                lock,
                installation,
              );
              writeStandaloneRollbackInfo(standaloneDir, newVersion, false);
              refreshStandaloneBinWrapper(
                standaloneDir,
                target,
                runtime,
                aot,
                false,
                false,
              );
              activationRollback = undefined;
              return result;
            } catch (error) {
              if (activationRollback?.rollback) {
                try {
                  activationRollback.rollback();
                } catch (rollbackError) {
                  throw new AggregateError(
                    [error, rollbackError],
                    'Update activation and Managed runtime adoption rollback failed.',
                  );
                }
              }
              throw error;
            } finally {
              releaseLock(lock);
            }
          } finally {
            cleanup();
          }
        },
        cleanup,
      };
    }
    return {
      installedIdentity: identity,
      async activate() {
        try {
          return await applyStandaloneUpdate(standaloneDir, newVersion, {
            directory,
            target,
            runtime,
            aot,
            version,
            identity,
            releaseTag: options?.releaseTag,
          });
        } finally {
          cleanup();
        }
      },
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export async function performStandaloneUpdate(
  standaloneDir: string,
  newVersion: string,
  options?: StandaloneUpdateOptions,
): Promise<'done' | 'deferred'> {
  return applyStandaloneUpdate(standaloneDir, newVersion, undefined, options);
}

async function applyStandaloneUpdate(
  standaloneDir: string,
  newVersion: string,
  preparedArchive?: {
    directory: string;
    target: string;
    runtime: JsRuntime;
    aot: boolean;
    version?: string;
    identity: ReturnType<typeof standaloneDirectoryIdentity>;
    releaseTag?: string;
  },
  options?: StandaloneUpdateOptions,
): Promise<'done' | 'deferred'> {
  normalizeVersion(newVersion);
  assertManagedStandaloneNoOverlap(standaloneDir);
  const installation = standaloneUpdateTarget(standaloneDir);
  const {
    target,
    runtime,
    aot,
    isFirstTimeMigration,
    managedLocal,
    version: installedVersion,
  } = installation;
  const packageVersion = aot
    ? newVersion.replace(/-r[1-9]\d*$/, '')
    : newVersion;
  const isDowngrade = Boolean(
    installedVersion &&
      semver.valid(installedVersion) &&
      semver.gt(installedVersion, packageVersion),
  );
  const runtimeMode = preparedArchive
    ? undefined
    : (options?.managedRuntime ??
      (!options?.releaseTag && runtime === 'node'
        ? await detectManagedRuntimeMode(standaloneDir, managedLocal)
        : undefined));
  if (isDowngrade && (managedLocal || runtimeMode)) {
    throw new Error(
      'Installing an older version over a newer standalone installation is not allowed.',
    );
  }
  if (managedLocal || (runtimeMode && !isFirstTimeMigration)) {
    if (preparedArchive)
      throw new Error('The standalone installation changed during download');
    const prepared = await prepareStandaloneUpdate(standaloneDir, newVersion, {
      ...options,
      ...(runtimeMode ? { managedRuntime: runtimeMode } : {}),
    });
    let runtimePreparer:
      | { commit(): Promise<{ rollback(): void } | undefined> }
      | undefined;
    try {
      runtimePreparer =
        runtimeMode && prepared.managedRuntimeTarget
          ? await prepareCliManagedRuntime(
              standaloneDir,
              prepared.managedRuntimeTarget,
            )
          : undefined;
    } catch (error) {
      try {
        await prepared.cleanup();
      } catch {
        // Keep the runtime preparation failure that blocked activation.
      }
      throw error;
    }
    return await prepared.activate(
      runtimePreparer ? () => runtimePreparer.commit() : undefined,
    );
  }
  const baseUrl = preparedArchive ? undefined : resolveUpdateBaseUrl();
  const filename = archiveFilename(target, runtime, aot);
  const tag = resolveStandaloneReleaseTag(
    newVersion,
    aot,
    preparedArchive?.releaseTag ?? options?.releaseTag,
  );
  const parentDir = path.dirname(standaloneDir);

  // Ensure the parent directory exists so the lock file can be created.
  // On first-time migration, standaloneDir (and its parent) may not exist yet.
  fs.mkdirSync(parentDir, { recursive: true });

  // Use a lockfile (+ .deferred marker on Windows) to prevent concurrent
  // updates. Acquire lock BEFORE creating standaloneDir to prevent a
  // concurrent process from seeing the empty directory and throwing a
  // misleading error.
  const lockPath = path.join(parentDir, '.qwen-update.lock');
  if (!acquireLock(lockPath, standaloneDir)) {
    throw new Error('Another update is already in progress');
  }

  // Download to a temp dir in os.tmpdir(), then extract to a sibling dir
  // of standaloneDir to avoid EXDEV (cross-device rename).
  // extractDir uses mkdtempSync (random suffix) to prevent symlink
  // pre-creation attacks on predictable directory names.
  const tempDir =
    preparedArchive?.directory ??
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-code-update-'));
  let extractDir: string;
  let updateResult: 'done' | 'deferred' | undefined;
  let migrationArtifacts: BinWrapperArtifacts | undefined;
  try {
    extractDir = fs.mkdtempSync(path.join(parentDir, '.qwen-code-update-'));
  } catch (err) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    releaseLock(lockPath);
    throw err;
  }

  try {
    if (preparedArchive) {
      const installed = standaloneUpdateTarget(standaloneDir);
      if (
        installed.managedLocal ||
        installed.target !== preparedArchive.target ||
        installed.aot !== preparedArchive.aot ||
        installed.runtime !== preparedArchive.runtime
      ) {
        throw new Error('The standalone installation changed during download');
      }
      if (
        installed.version &&
        semver.valid(installed.version) &&
        (packageVersion === newVersion
          ? semver.gte(installed.version, packageVersion)
          : semver.gt(installed.version, packageVersion))
      ) {
        return 'done';
      }
      const identity = standaloneDirectoryIdentity(standaloneDir);
      if (
        installed.version !== preparedArchive.version ||
        identity?.dev !== preparedArchive.identity?.dev ||
        identity?.ino !== preparedArchive.identity?.ino ||
        identity?.birthtimeMs !== preparedArchive.identity?.birthtimeMs
      ) {
        throw new Error('The standalone installation changed during download');
      }
    }
    if (isFirstTimeMigration) {
      fs.mkdirSync(standaloneDir, { recursive: true });
    }
    const archivePath = path.join(tempDir, filename);
    if (!preparedArchive) {
      debugLogger.info(`Downloading ${filename} (${tag})...`);
      updateEventEmitter.emit('update-info', {
        message: t('Downloading update...'),
      });
      const archiveHash = await downloadToFile(
        tag,
        filename,
        archivePath,
        baseUrl,
      );

      debugLogger.info('Verifying checksum...');
      verifyChecksum(
        archiveHash,
        filename,
        await downloadChecksums(tag, baseUrl),
      );
    }

    debugLogger.info('Extracting archive...');
    await extractArchive(archivePath, extractDir, target);

    const newInstallDir = path.join(extractDir, 'qwen-code');
    validateStandaloneArchive(
      newInstallDir,
      target,
      runtime,
      aot,
      packageVersion,
      managedLocal,
    );
    debugLogger.info('Running smoke test...');
    await smokeTest(newInstallDir, target, runtime, packageVersion, aot);

    debugLogger.info('Replacing installation...');
    updateResult = atomicReplace(
      standaloneDir,
      newInstallDir,
      lockPath,
      installation,
    );

    writeStandaloneRollbackInfo(
      standaloneDir,
      packageVersion,
      isFirstTimeMigration,
    );
    migrationArtifacts = refreshStandaloneBinWrapper(
      standaloneDir,
      target,
      runtime,
      aot,
      isFirstTimeMigration,
    );

    debugLogger.info('Standalone update complete.');
    return updateResult;
  } catch (err) {
    const pendingDir = `${standaloneDir}.new`;
    if (updateResult !== 'deferred' && fs.existsSync(pendingDir)) {
      fs.rmSync(pendingDir, { recursive: true, force: true });
    }
    cleanupEmptyStandaloneDir(standaloneDir);
    if (isFirstTimeMigration) {
      cleanupFirstTimeMigrationArtifacts(migrationArtifacts);
    }
    throw err;
  } finally {
    // Only keep the lock alive when the bat script was spawned (deferred).
    // On failure or on Unix, release immediately.
    if (updateResult !== 'deferred') {
      releaseLock(lockPath);
      // Clean up .deferred marker if a previous run's bat script exited
      // without removing it (e.g. crash). The current run's marker was
      // never created (non-deferred path), so this is always safe.
      const deferredMarker = `${standaloneDir}.deferred`;
      if (fs.existsSync(deferredMarker)) {
        try {
          fs.unlinkSync(deferredMarker);
        } catch {
          // already gone
        }
      }
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
    try {
      fs.rmSync(extractDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

export type RollbackResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'no-old' | 'no-manifest' | 'rename-failed';
      detail: string;
    };

/**
 * Rolls back a standalone installation to the previous version (.old directory).
 */
export function rollbackStandaloneUpdate(
  standaloneDir: string,
): RollbackResult {
  const lockPath = path.join(path.dirname(standaloneDir), '.qwen-update.lock');
  try {
    const pidStr = fs.readFileSync(lockPath, 'utf-8').trim();
    const pid = parseInt(pidStr, 10);
    if (!Number.isNaN(pid) && isProcessAlive(pid)) {
      return {
        ok: false,
        reason: 'rename-failed',
        detail:
          'An auto-update is currently in progress. Wait for it to finish before rolling back.',
      };
    }
  } catch {
    // No lock file — safe to proceed
  }

  const oldDir = `${standaloneDir}.old`;

  if (!fs.existsSync(oldDir)) {
    return { ok: false, reason: 'no-old', detail: `${oldDir} does not exist` };
  }

  const oldManifest = path.join(oldDir, 'manifest.json');
  if (!fs.existsSync(oldManifest)) {
    debugLogger.error('Rollback failed: .old directory has no manifest.json');
    return {
      ok: false,
      reason: 'no-manifest',
      detail: `${oldDir}/manifest.json missing — .old may be corrupt`,
    };
  }

  const failedDir = `${standaloneDir}.failed`;
  try {
    if (fs.existsSync(failedDir)) {
      fs.rmSync(failedDir, { recursive: true, force: true });
    }
    fs.renameSync(standaloneDir, failedDir);
    fs.renameSync(oldDir, standaloneDir);
    debugLogger.info('Rollback successful.');
    try {
      fs.rmSync(failedDir, { recursive: true, force: true });
    } catch {
      debugLogger.debug(`Leftover .failed dir at ${failedDir}, safe to delete`);
    }
    return { ok: true };
  } catch (err) {
    debugLogger.error('Rollback failed:', err);
    // Attempt to restore current if we moved it
    if (!fs.existsSync(standaloneDir) && fs.existsSync(failedDir)) {
      try {
        fs.renameSync(failedDir, standaloneDir);
        return {
          ok: false,
          reason: 'rename-failed',
          detail: `Filesystem error: ${(err as Error).message}. Current installation was restored automatically.`,
        };
      } catch {
        // Critical failure — both dirs are in bad state
      }
    }
    return {
      ok: false,
      reason: 'rename-failed',
      detail: `Filesystem error: ${(err as Error).message}. Manual recovery: mv "${oldDir}" "${standaloneDir}"`,
    };
  }
}
