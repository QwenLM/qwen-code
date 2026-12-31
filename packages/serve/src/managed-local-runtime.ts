/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import {
  access,
  lstat,
  readFile,
  readdir,
  realpath,
  stat,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gt, prerelease, rcompare, valid } from 'semver';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { getServeHost } from './host.js';
import { writeStderrLine } from './support/utils/stdioHelpers.js';
import bundledRuntimeManifest from './managed-runtime-manifest.json' with { type: 'json' };
import {
  installManagedLocalRuntime,
  ManagedLocalDownloadError,
  type ManagedLocalDownloadFailureCategory,
} from './managed-local-download.js';

export interface ManagedLocalRuntimeFallback {
  requestedVersion: string;
  reason: ManagedLocalDownloadFailureCategory;
  mirrorDetails: string;
}

export type ManagedLocalRuntimeSource =
  | 'explicit'
  | 'colocated'
  | 'installed'
  | 'fallback';

export interface ManagedLocalRuntime {
  java: string;
  serverJar: string;
  cliEntry: string;
  serverSha256?: string;
  runtimeVersion?: string;
  protocolVersion?: number;
  source?: ManagedLocalRuntimeSource;
  requiresIsolatedDatabase?: boolean;
  adopted?: boolean;
  fallbackFrom?: ManagedLocalRuntimeFallback;
}

export interface ResolvedManagedRuntimeTarget {
  cliVersion: string;
  runtimeVersion: string;
  protocolVersion: number;
  pinnedServerSha256?: string;
}

export interface ResolveManagedLocalRuntimeOptions {
  bundledManifest?: unknown;
  preferBundledCacheFallback?: boolean;
  cacheOnly?: boolean;
}

const DEFAULT_LEGACY_PROTOCOL_VERSION = 1;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;
const FALLBACK_ELIGIBLE_CATEGORIES: ReadonlySet<ManagedLocalDownloadFailureCategory> =
  new Set(['unpublished', 'network', 'mixed-not-found-network']);

export function parseBundledManagedRuntimeManifest(
  raw: unknown,
  cliVersion: string,
): ResolvedManagedRuntimeTarget {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Embedded Managed runtime manifest must be a JSON object.');
  }
  const record = raw as Record<string, unknown>;
  if (record['schemaVersion'] !== 1) {
    throw new Error(
      `Unsupported embedded Managed runtime manifest schemaVersion: ${String(record['schemaVersion'])}.`,
    );
  }
  const protocolVersion = record['protocolVersion'];
  if (
    typeof protocolVersion !== 'number' ||
    !Number.isInteger(protocolVersion) ||
    protocolVersion < 1
  ) {
    throw new Error(
      'Embedded Managed runtime manifest requires a positive integer protocolVersion.',
    );
  }
  const rawRuntimeVersion = record['runtimeVersion'];
  let pinnedRuntimeVersion: string | undefined;
  if (rawRuntimeVersion !== null && rawRuntimeVersion !== undefined) {
    if (
      typeof rawRuntimeVersion !== 'string' ||
      rawRuntimeVersion.length > 128 ||
      valid(rawRuntimeVersion) !== rawRuntimeVersion
    ) {
      throw new Error(
        `Embedded Managed runtime manifest has invalid runtimeVersion: ${String(rawRuntimeVersion)}.`,
      );
    }
    pinnedRuntimeVersion = rawRuntimeVersion;
  } else if (
    typeof cliVersion !== 'string' ||
    cliVersion.length === 0 ||
    cliVersion.length > 128 ||
    valid(cliVersion) !== cliVersion
  ) {
    throw new Error(
      `Embedded Managed runtime manifest has invalid CLI version fallback: ${String(cliVersion)}.`,
    );
  }
  const rawServerSha256 = record['serverSha256'];
  let pinnedServerSha256: string | undefined;
  if (rawServerSha256 !== null && rawServerSha256 !== undefined) {
    if (
      typeof rawServerSha256 !== 'string' ||
      !SHA256_HEX_PATTERN.test(rawServerSha256)
    ) {
      throw new Error(
        'Embedded Managed runtime manifest serverSha256 must be a 64-character lowercase hex SHA-256.',
      );
    }
    if (!pinnedRuntimeVersion) {
      throw new Error(
        'Embedded Managed runtime manifest cannot pin serverSha256 without pinning runtimeVersion.',
      );
    }
    pinnedServerSha256 = rawServerSha256;
  }
  return {
    cliVersion,
    runtimeVersion: pinnedRuntimeVersion ?? cliVersion,
    protocolVersion,
    ...(pinnedServerSha256 ? { pinnedServerSha256 } : {}),
  };
}

function isDevCheckoutMode(cliEntry: string): boolean {
  if (process.env['DEV'] === 'true') return true;
  const normalized = cliEntry.replace(/\\/g, '/');
  const marker = '/packages/cli/';
  const index = normalized.lastIndexOf(marker);
  if (index <= 0) return false;
  const repoRoot = cliEntry.slice(0, index);
  return existsSync(path.join(repoRoot, 'scripts', 'managed-local-dev.mjs'));
}

function isStrictRuntimeMode(): boolean {
  const raw = process.env['QWEN_MANAGED_LOCAL_STRICT_RUNTIME']
    ?.trim()
    .toLowerCase();
  return raw === '1' || raw === 'true';
}

const JAVA_21_RELEASE_PATTERN =
  /^JAVA_VERSION="21(?:[.\-+][^"\r\n]*)?"[ \t]*\r?$/mu;

async function tryVerifyJava21FromReleaseFile(
  javaPath: string,
): Promise<boolean> {
  const binDir = path.dirname(javaPath);
  if (path.basename(binDir) !== 'bin') return false;
  try {
    const release = await readFile(
      path.join(path.dirname(binDir), 'release'),
      'utf8',
    );
    return JAVA_21_RELEASE_PATTERN.test(release);
  } catch {
    return false;
  }
}

export interface ManagedLocalRuntimeMetadata {
  cliVersion?: string;
  runtimeVersion?: string;
  protocolVersion?: number;
  javaVersion?: string;
  javaSource?: 'bundled' | 'system';
  serverSha256Prefix?: string;
}

export async function readManagedLocalRuntimeMetadata(
  runtime: Pick<
    ManagedLocalRuntime,
    'serverJar' | 'runtimeVersion' | 'protocolVersion'
  >,
): Promise<ManagedLocalRuntimeMetadata> {
  const directory = path.dirname(runtime.serverJar);
  const metadata: ManagedLocalRuntimeMetadata = {};
  try {
    const raw = await readFile(path.join(directory, 'manifest.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return metadata;
    }
    const manifest = parsed as Record<string, unknown>;
    if (
      typeof manifest['cliVersion'] === 'string' &&
      manifest['cliVersion'].trim().length > 0
    ) {
      metadata.cliVersion = manifest['cliVersion'].trim();
    }
    if (
      typeof manifest['runtimeVersion'] === 'string' &&
      manifest['runtimeVersion'].trim().length > 0
    ) {
      metadata.runtimeVersion = manifest['runtimeVersion'].trim();
    } else if (runtime.runtimeVersion) {
      metadata.runtimeVersion = runtime.runtimeVersion;
    } else if (metadata.cliVersion) {
      metadata.runtimeVersion = metadata.cliVersion;
    }
    if (
      typeof manifest['protocolVersion'] === 'number' &&
      Number.isInteger(manifest['protocolVersion']) &&
      manifest['protocolVersion'] >= 1
    ) {
      metadata.protocolVersion = manifest['protocolVersion'];
    } else if (runtime.protocolVersion !== undefined) {
      metadata.protocolVersion = runtime.protocolVersion;
    }
    const javaSource: 'bundled' | 'system' =
      manifest['javaSource'] === 'system' ? 'system' : 'bundled';
    metadata.javaSource = javaSource;
    if (
      typeof manifest['serverSha256'] === 'string' &&
      SHA256_HEX_PATTERN.test(manifest['serverSha256'])
    ) {
      metadata.serverSha256Prefix = manifest['serverSha256'].slice(0, 12);
    }
    if (javaSource === 'bundled') {
      try {
        const release = await readFile(
          path.join(directory, 'jre', 'release'),
          'utf8',
        );
        const match = /^JAVA_VERSION="([^"]+)"/m.exec(release);
        if (match?.[1]) {
          metadata.javaVersion = match[1].trim();
        }
      } catch {
        // Fall back to manifest.javaMajor below when jre/release is absent.
      }
    }
    if (
      !metadata.javaVersion &&
      typeof manifest['javaMajor'] === 'number' &&
      Number.isInteger(manifest['javaMajor']) &&
      manifest['javaMajor'] > 0
    ) {
      metadata.javaVersion = String(manifest['javaMajor']);
    }
  } catch {
    // Runtime metadata is best-effort for diagnostics display.
  }
  return metadata;
}

const execFileAsync = promisify(execFile);

const JAVA_REQUIREMENT = 'Managed local serve requires local Java 21.';
const JAVA_SETUP_GUIDANCE =
  'Set JAVA_HOME=/path/to/jdk-21, configure "managed.javaHome" in ~/.qwen/settings.json, or put Java 21 first on PATH.';

function expandHomePrefix(rawPath: string): string {
  if (rawPath === '~') return os.homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function readConfiguredManagedJavaHome(): string | undefined {
  const { merged } = loadSettings(process.cwd(), {
    consumeCorruptionEnvVars: false,
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
    workspaceTrusted: false,
  });
  const raw: unknown = merged.managed?.javaHome;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new Error(
      `${JAVA_REQUIREMENT} Setting "managed.javaHome" must be a string path. ${JAVA_SETUP_GUIDANCE}`,
    );
  }
  const trimmed = raw.trim();
  return trimmed ? expandHomePrefix(trimmed) : undefined;
}

async function resolveSystemJava(): Promise<string> {
  const envJavaHome = process.env['JAVA_HOME'];
  const configuredJavaHome = envJavaHome
    ? undefined
    : readConfiguredManagedJavaHome();
  const explicitJavaHome = envJavaHome || configuredJavaHome;
  const source = envJavaHome
    ? 'JAVA_HOME'
    : configuredJavaHome
      ? 'managed.javaHome'
      : 'PATH';
  const candidates = explicitJavaHome
    ? [path.resolve(explicitJavaHome, 'bin', 'java')]
    : (process.env['PATH'] ?? '')
        .split(path.delimiter)
        .filter(Boolean)
        .map((directory) => path.resolve(directory, 'java'));
  let java: string | undefined;
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      if (!(await stat(candidate)).isFile()) continue;
      java = await realpath(candidate);
      break;
    } catch {
      continue;
    }
  }
  if (!java) {
    const location =
      source === 'JAVA_HOME'
        ? `in JAVA_HOME/bin (${envJavaHome})`
        : source === 'managed.javaHome'
          ? `in managed.javaHome/bin (${configuredJavaHome})`
          : 'on PATH';
    throw new Error(
      `${JAVA_REQUIREMENT} No executable java found ${location}. ${JAVA_SETUP_GUIDANCE}`,
    );
  }
  if (await tryVerifyJava21FromReleaseFile(java)) {
    return java;
  }
  let output: string;
  try {
    const { stdout, stderr } = await execFileAsync(
      java,
      ['-XshowSettings:properties', '-version'],
      { timeout: 10_000, maxBuffer: 64 * 1024 },
    );
    output = `${stdout}\n${stderr}`;
  } catch {
    throw new Error(
      `${JAVA_REQUIREMENT} Could not verify Java 21 at ${java} (from ${source}). ${JAVA_SETUP_GUIDANCE}`,
    );
  }
  const match = /^\s*java\.specification\.version\s*=\s*(\S+)\s*$/mu.exec(
    output,
  );
  if (!match) {
    throw new Error(
      `${JAVA_REQUIREMENT} Could not verify Java 21 at ${java} (from ${source}). ${JAVA_SETUP_GUIDANCE}`,
    );
  }
  const detectedVersion = match[1];
  if (detectedVersion !== '21') {
    throw new Error(
      `${JAVA_REQUIREMENT} Found Java ${detectedVersion} at ${java} (from ${source}), but Java 21 is required. ${JAVA_SETUP_GUIDANCE}`,
    );
  }
  return java;
}

type RuntimeDirectorySource =
  | 'explicit'
  | 'colocated'
  | 'installed'
  | 'fallback';

interface VerifiedRuntimeDirectory {
  java: string;
  serverJar: string;
  serverSha256: string;
  runtimeVersion: string;
  protocolVersion: number;
}

function formatMissingManifestError(params: {
  directory: string;
  source: RuntimeDirectorySource;
  cliVersion: string;
  runtimeVersion: string;
  target: string;
  devMode: boolean;
}): Error {
  const { directory, source, cliVersion, runtimeVersion, target, devMode } =
    params;
  const devHint = devMode
    ? ' In a source checkout, run `npm run dev:managed-local` or set QWEN_MANAGED_LOCAL_RUNTIME_DIR to a locally built runtime directory.'
    : '';
  if (source === 'explicit') {
    return new Error(
      `Managed runtime is missing or invalid at ${directory} (from QWEN_MANAGED_LOCAL_RUNTIME_DIR). Point QWEN_MANAGED_LOCAL_RUNTIME_DIR to a valid runtime directory for v${runtimeVersion} (${target}), or unset it to use the default Managed runtime.${devHint}`,
    );
  }
  if (source === 'colocated') {
    return new Error(
      `Bundled Managed runtime is missing or invalid at ${directory} (expected v${runtimeVersion}, ${target}). Reinstall Qwen Code to restore the packaged runtime.${devHint}`,
    );
  }
  const versionDetail =
    cliVersion !== runtimeVersion
      ? `v${runtimeVersion} (required by CLI v${cliVersion}, ${target})`
      : `v${runtimeVersion} (${target})`;
  return new Error(
    `Managed runtime is missing or invalid at ${directory} (${versionDetail}). Remove the damaged directory to re-download a clean copy.${devHint}`,
  );
}

async function assertPathNotSymlinkIfExists(targetPath: string): Promise<void> {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new Error(
        `Managed runtime verification failed: ${targetPath} must not be a symbolic link.`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

export async function verifyRuntimeDirectory(params: {
  directory: string;
  target: string;
  expectedProtocolVersion: number;
  acceptedVersions: readonly string[];
  pinnedServerSha256?: string;
  requireNoSymlinks: boolean;
  systemJava?: string;
  source: RuntimeDirectorySource;
  cliVersion: string;
  runtimeVersion: string;
  devMode: boolean;
}): Promise<VerifiedRuntimeDirectory> {
  const directory = path.resolve(params.directory);
  const manifestPath = path.join(directory, 'manifest.json');
  const serverJar = path.join(directory, 'server.jar');
  if (params.requireNoSymlinks) {
    let dirStats;
    try {
      dirStats = await lstat(directory);
    } catch {
      throw formatMissingManifestError(params);
    }
    if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) {
      throw new Error(
        `Managed runtime verification failed: ${directory} must be a regular directory (symlinks are not allowed).`,
      );
    }
  }
  if (params.requireNoSymlinks) {
    let manifestStats;
    try {
      manifestStats = await lstat(manifestPath);
    } catch {
      throw formatMissingManifestError(params);
    }
    if (manifestStats.isSymbolicLink()) {
      throw new Error(
        `Managed runtime verification failed: ${manifestPath} must not be a symbolic link.`,
      );
    }
    if (!manifestStats.isFile()) {
      throw formatMissingManifestError(params);
    }
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    throw formatMissingManifestError(params);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(
      `Managed runtime must match CLI ${params.cliVersion} (runtime ${params.runtimeVersion}), ${params.target}, and Java 21.`,
    );
  }
  const record = manifest as Record<string, unknown>;
  const rawRuntimeVersion = record['runtimeVersion'];
  const rawCliVersion = record['cliVersion'];
  const effectiveRuntimeVersion =
    rawRuntimeVersion !== undefined
      ? typeof rawRuntimeVersion === 'string' && rawRuntimeVersion.length > 0
        ? rawRuntimeVersion
        : undefined
      : typeof rawCliVersion === 'string' && rawCliVersion.length > 0
        ? rawCliVersion
        : undefined;
  const rawProtocolVersion = record['protocolVersion'];
  let effectiveProtocolVersion: number | undefined;
  if (rawProtocolVersion === undefined) {
    effectiveProtocolVersion = DEFAULT_LEGACY_PROTOCOL_VERSION;
  } else if (
    typeof rawProtocolVersion === 'number' &&
    Number.isInteger(rawProtocolVersion) &&
    rawProtocolVersion >= 1
  ) {
    effectiveProtocolVersion = rawProtocolVersion;
  }

  if (
    record['schemaVersion'] !== 1 ||
    !effectiveRuntimeVersion ||
    typeof rawCliVersion !== 'string' ||
    record['target'] !== params.target ||
    record['javaMajor'] !== 21 ||
    (record['javaSource'] !== undefined &&
      record['javaSource'] !== 'bundled' &&
      record['javaSource'] !== 'system') ||
    typeof record['serverSha256'] !== 'string' ||
    !SHA256_HEX_PATTERN.test(record['serverSha256']) ||
    effectiveProtocolVersion === undefined
  ) {
    throw new Error(
      `Managed runtime must match CLI ${params.cliVersion} (runtime ${params.runtimeVersion}), ${params.target}, and Java 21.`,
    );
  }
  if (effectiveProtocolVersion !== params.expectedProtocolVersion) {
    throw new Error(
      `Managed runtime at ${directory} uses protocolVersion ${effectiveProtocolVersion}, but this CLI requires protocolVersion ${params.expectedProtocolVersion}.`,
    );
  }
  if (!params.acceptedVersions.includes(effectiveRuntimeVersion)) {
    throw new Error(
      `Managed runtime must match CLI ${params.cliVersion} (runtime ${params.runtimeVersion}), ${params.target}, and Java 21.`,
    );
  }
  if (
    params.pinnedServerSha256 !== undefined &&
    record['serverSha256'] !== params.pinnedServerSha256
  ) {
    throw new Error(
      `Managed runtime verification failed: Pinned server checksum mismatch (expected ${params.pinnedServerSha256}, manifest has ${record['serverSha256']}).`,
    );
  }

  let java = path.join(directory, 'jre', 'bin', 'java');
  const digest = createHash('sha256');
  try {
    if (params.requireNoSymlinks) {
      const jarStats = await lstat(serverJar);
      if (!jarStats.isFile() || jarStats.isSymbolicLink()) {
        throw new Error('Not a regular server JAR file');
      }
    }
    for await (const chunk of createReadStream(serverJar)) digest.update(chunk);
    const actualSha256 = digest.digest('hex');
    if (actualSha256 !== record['serverSha256']) {
      throw new Error('Server checksum mismatch');
    }
    if (
      params.pinnedServerSha256 !== undefined &&
      actualSha256 !== params.pinnedServerSha256
    ) {
      throw new Error('Pinned server checksum mismatch');
    }
    if (!(await stat(serverJar)).isFile()) throw new Error('Not a server JAR');
    if (record['javaSource'] === 'system') {
      java = params.systemJava ?? (await resolveSystemJava());
    } else {
      await access(java, constants.X_OK);
      const release = await readFile(
        path.join(directory, 'jre', 'release'),
        'utf8',
      );
      if (!JAVA_21_RELEASE_PATTERN.test(release)) {
        throw new Error('Java runtime is not Java 21');
      }
    }
  } catch (error) {
    throw new Error(
      `Managed runtime verification failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    java,
    serverJar,
    serverSha256: record['serverSha256'],
    runtimeVersion: effectiveRuntimeVersion,
    protocolVersion: effectiveProtocolVersion,
  };
}

interface FallbackScanResult {
  candidate?: VerifiedRuntimeDirectory;
  rejectedReasons: string[];
}

async function findCompatibleCachedRuntime(params: {
  runtimeRoot: string;
  target: string;
  runtimeTarget: ResolvedManagedRuntimeTarget;
  systemJava?: string;
  devMode: boolean;
}): Promise<FallbackScanResult> {
  let versionEntries: string[];
  try {
    versionEntries = await readdir(params.runtimeRoot);
  } catch {
    return { rejectedReasons: [] };
  }
  const targetVersion = params.runtimeTarget.runtimeVersion;
  const targetIsValidSemver = valid(targetVersion) === targetVersion;
  const targetIsPrerelease =
    targetIsValidSemver && prerelease(targetVersion) !== null;
  const candidateVersions: string[] = [];
  const rejectedReasons: string[] = [];
  for (const entry of versionEntries) {
    if (entry.startsWith('.')) continue;
    if (entry === targetVersion) continue;
    if (valid(entry) !== entry) continue;
    const versionDir = path.join(params.runtimeRoot, entry);
    let versionStats;
    try {
      versionStats = await lstat(versionDir);
    } catch {
      continue;
    }
    if (!versionStats.isDirectory() || versionStats.isSymbolicLink()) {
      rejectedReasons.push(`v${entry}: symlink or non-directory skipped`);
      continue;
    }
    const candidateDir = path.join(versionDir, params.target);
    try {
      const targetStats = await lstat(candidateDir);
      if (!targetStats.isDirectory() || targetStats.isSymbolicLink()) {
        rejectedReasons.push(`v${entry}: symlink or non-directory skipped`);
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      rejectedReasons.push(`v${entry}: unreadable cache directory`);
      continue;
    }
    // Never auto-select a runtime newer than the target version: shared caches
    // may hold a future release with newer Flyway migrations that would upgrade
    // this data directory and block switching back once mirrors recover.
    if (targetIsValidSemver && gt(entry, targetVersion)) {
      rejectedReasons.push(
        `v${entry}: newer than target v${targetVersion} (skipped to avoid forward-migrating local database)`,
      );
      continue;
    }
    candidateVersions.push(entry);
  }
  candidateVersions.sort((left, right) => {
    if (!targetIsPrerelease) {
      const leftPre = prerelease(left) !== null;
      const rightPre = prerelease(right) !== null;
      if (leftPre !== rightPre) {
        return leftPre ? 1 : -1;
      }
    }
    return rcompare(left, right);
  });

  for (const candidateVersion of candidateVersions) {
    const candidateDir = path.join(
      params.runtimeRoot,
      candidateVersion,
      params.target,
    );
    try {
      const verified = await verifyRuntimeDirectory({
        directory: candidateDir,
        target: params.target,
        expectedProtocolVersion: params.runtimeTarget.protocolVersion,
        acceptedVersions: [candidateVersion],
        requireNoSymlinks: true,
        systemJava: params.systemJava,
        source: 'fallback',
        cliVersion: params.runtimeTarget.cliVersion,
        runtimeVersion: candidateVersion,
        devMode: params.devMode,
      });
      return { candidate: verified, rejectedReasons };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      rejectedReasons.push(`v${candidateVersion}: ${reason}`);
    }
  }
  return { rejectedReasons };
}

function appendDownloadErrorContext(
  downloadError: ManagedLocalDownloadError,
  suffix: string,
): ManagedLocalDownloadError {
  return new ManagedLocalDownloadError(`${downloadError.message} ${suffix}`, {
    category: downloadError.category,
    runtimeVersion: downloadError.runtimeVersion,
    target: downloadError.target,
    mirrorDetails: downloadError.mirrorDetails,
  });
}

export async function resolveManagedLocalRuntime(
  cliEntry = process.argv[1],
  runtimeDirectory = process.env['QWEN_MANAGED_LOCAL_RUNTIME_DIR'],
  options?: ResolveManagedLocalRuntimeOptions,
): Promise<ManagedLocalRuntime> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new Error('Managed local serve supports native macOS and Linux.');
  }
  if (
    'bun' in process.versions ||
    Number(process.versions.node.split('.')[0]) < 22
  ) {
    throw new Error(
      'Managed local serve requires Node.js 22 or newer; Bun is unsupported.',
    );
  }
  if (!cliEntry) throw new Error('Cannot determine the installed CLI entry.');
  const entry = await realpath(cliEntry);
  if (/\.[cm]?tsx?$/iu.test(entry)) {
    throw new Error(
      `Managed local serve requires a built JavaScript CLI entry, not TypeScript source (${entry}). ` +
        'Run "npm run dev:managed-local" (or "npm run dev:managed-agent" for source-mode harness with external Spring).',
    );
  }
  const cliVersion = await getServeHost().getVersion();
  const runtimeTarget = parseBundledManagedRuntimeManifest(
    options?.bundledManifest ?? bundledRuntimeManifest,
    cliVersion,
  );
  const target = `${process.platform}-${process.arch}`;
  const devMode = isDevCheckoutMode(entry);
  const runtimeRoot = path.join(Storage.getGlobalQwenDir(), 'managed-runtime');
  const installed = path.join(
    runtimeRoot,
    runtimeTarget.runtimeVersion,
    target,
  );

  let directory = runtimeDirectory;
  let source: RuntimeDirectorySource = 'explicit';
  let systemJava: string | undefined;
  let fallbackFrom: ManagedLocalRuntimeFallback | undefined;

  let adopted = false;
  if (
    directory &&
    path.isAbsolute(directory) &&
    valid(runtimeTarget.runtimeVersion) === runtimeTarget.runtimeVersion
  ) {
    const marker = path.join(installed, '.adopted-runtime');
    let markerMatches = false;
    try {
      const info = await lstat(marker);
      markerMatches =
        info.isFile() &&
        info.uid === process.getuid?.() &&
        (info.mode & 0o077) === 0 &&
        (await readFile(marker, 'utf8')) === path.resolve(directory);
    } catch {
      // An unavailable or unreadable adoption marker means this path is not
      // adopted; continue with the verified explicit runtime.
    }
    if (markerMatches) {
      await assertPathNotSymlinkIfExists(runtimeRoot);
      await assertPathNotSymlinkIfExists(path.dirname(installed));
      await assertPathNotSymlinkIfExists(installed);
      directory = installed;
      adopted = true;
    }
  }
  if (directory === undefined) {
    const colocated = path.join(path.dirname(entry), 'managed-runtime');
    try {
      await lstat(colocated);
      directory = colocated;
      source = 'colocated';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await assertPathNotSymlinkIfExists(runtimeRoot);
      await assertPathNotSymlinkIfExists(path.dirname(installed));
      directory = installed;
      source = 'installed';
      try {
        await lstat(installed);
      } catch (installedError) {
        if ((installedError as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw installedError;
        }
        if (
          options?.preferBundledCacheFallback &&
          runtimeTarget.pinnedServerSha256 === undefined
        ) {
          const cached = await findCompatibleCachedRuntime({
            runtimeRoot,
            target,
            runtimeTarget,
            devMode,
          });
          if (cached.candidate) {
            if (isStrictRuntimeMode()) {
              throw new Error(
                `A verified compatible local runtime cache v${cached.candidate.runtimeVersion} (protocolVersion=${cached.candidate.protocolVersion}) is installed, but fallback is disabled by QWEN_MANAGED_LOCAL_STRICT_RUNTIME. Unset QWEN_MANAGED_LOCAL_STRICT_RUNTIME to reuse it.`,
              );
            }
            return {
              java: cached.candidate.java,
              serverJar: cached.candidate.serverJar,
              cliEntry: entry,
              serverSha256: cached.candidate.serverSha256,
              runtimeVersion: cached.candidate.runtimeVersion,
              protocolVersion: cached.candidate.protocolVersion,
              source: 'fallback',
              ...(devMode ? { requiresIsolatedDatabase: true } : {}),
            };
          }
        }
        if (options?.cacheOnly) {
          throw new Error('No compatible Managed runtime cache is available.');
        }
        systemJava = await resolveSystemJava();
        try {
          await installManagedLocalRuntime(
            runtimeTarget.runtimeVersion,
            target,
            installed,
            {
              cliVersion: runtimeTarget.cliVersion,
              protocolVersion: runtimeTarget.protocolVersion,
              expectedServerSha256: runtimeTarget.pinnedServerSha256,
              devMode,
            },
          );
        } catch (downloadError) {
          if (
            !(downloadError instanceof ManagedLocalDownloadError) ||
            !FALLBACK_ELIGIBLE_CATEGORIES.has(downloadError.category)
          ) {
            throw downloadError;
          }
          if (runtimeTarget.pinnedServerSha256 !== undefined) {
            throw appendDownloadErrorContext(
              downloadError,
              `Compatible cache fallback is disabled because this CLI pins serverSha256 for v${runtimeTarget.runtimeVersion}.`,
            );
          }
          const scan = await findCompatibleCachedRuntime({
            runtimeRoot,
            target,
            runtimeTarget,
            systemJava,
            devMode,
          });
          if (scan.candidate) {
            if (isStrictRuntimeMode()) {
              throw appendDownloadErrorContext(
                downloadError,
                `A verified compatible local runtime cache v${scan.candidate.runtimeVersion} (protocolVersion=${scan.candidate.protocolVersion}) is installed, but fallback is disabled by QWEN_MANAGED_LOCAL_STRICT_RUNTIME. Unset QWEN_MANAGED_LOCAL_STRICT_RUNTIME to reuse it.`,
              );
            }
            fallbackFrom = {
              requestedVersion: runtimeTarget.runtimeVersion,
              reason: downloadError.category,
              mirrorDetails: downloadError.mirrorDetails,
            };
            writeStderrLine(
              `Warning: Managed runtime v${runtimeTarget.runtimeVersion} is currently unavailable (${downloadError.category}); using verified local cached runtime v${scan.candidate.runtimeVersion} (protocolVersion=${scan.candidate.protocolVersion}). Set QWEN_MANAGED_LOCAL_STRICT_RUNTIME=1 to require the exact runtime version.`,
            );
            return {
              java: scan.candidate.java,
              serverJar: scan.candidate.serverJar,
              cliEntry: entry,
              serverSha256: scan.candidate.serverSha256,
              runtimeVersion: scan.candidate.runtimeVersion,
              protocolVersion: scan.candidate.protocolVersion,
              source: 'fallback',
              ...(devMode ? { requiresIsolatedDatabase: true } : {}),
              fallbackFrom,
            };
          }
          if (scan.rejectedReasons.length > 0) {
            throw appendDownloadErrorContext(
              downloadError,
              `No compatible local cached runtime could be reused (${scan.rejectedReasons.join('; ')}).`,
            );
          }
          throw downloadError;
        }
      }
    }
  }

  const acceptedVersions =
    source === 'installed'
      ? [runtimeTarget.runtimeVersion]
      : [...new Set([runtimeTarget.runtimeVersion, runtimeTarget.cliVersion])];
  const verified = await verifyRuntimeDirectory({
    directory,
    target,
    expectedProtocolVersion: runtimeTarget.protocolVersion,
    acceptedVersions,
    pinnedServerSha256:
      adopted || source === 'installed'
        ? runtimeTarget.pinnedServerSha256
        : undefined,
    requireNoSymlinks: adopted || source === 'installed',
    systemJava,
    source,
    cliVersion: runtimeTarget.cliVersion,
    runtimeVersion: runtimeTarget.runtimeVersion,
    devMode,
  });

  return {
    java: verified.java,
    serverJar: verified.serverJar,
    cliEntry: entry,
    serverSha256: verified.serverSha256,
    runtimeVersion: verified.runtimeVersion,
    protocolVersion: verified.protocolVersion,
    ...(adopted ? { adopted: true } : {}),
    ...(devMode ||
    (source === 'explicit' &&
      verified.serverSha256 !== runtimeTarget.pinnedServerSha256)
      ? { requiresIsolatedDatabase: true }
      : {}),
    source,
  };
}
