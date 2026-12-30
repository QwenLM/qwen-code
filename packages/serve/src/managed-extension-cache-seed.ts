/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import {
  MANAGED_EXTENSION_ARCHIVE_MAX_BYTES,
  ManagedExtensionCache,
  resolveManagedExtensionPackagesCacheDir,
  type ManagedExtensionCacheScope,
} from './managed-extension-cache.js';
import {
  isCanonicalDecimalText,
  isManagedIdentifier,
} from './managed-workspace-binding.js';
import { openNoFollowRegularFileForRead } from './no-follow-open.js';

export const SEED_EXTENSION_CACHE_EXIT_MISSING = 2;
export const MAX_SEED_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_SEED_PACKAGES = 256;

const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const SEED_CONCURRENCY = 6;
const USAGE =
  'Usage: qwen managed-runtime-worker seed-extension-cache --cache-dir <abs-path> [--tenant-id <id> --workspace-id <id> --workspace-generation <id>] (--manifest <file> | --stdin)';

export interface SeedExtensionCacheArgs {
  readonly help?: true;
  readonly cacheDir?: string;
  readonly scopeRoot?: string;
  readonly manifestPath?: string;
  readonly stdin?: true;
}

export interface SeedExtensionCachePackageEntry {
  readonly digest: string;
  readonly archivePath?: string;
}

export interface SeedExtensionCacheFailure {
  readonly digest: string;
  readonly error: string;
}

export interface SeedExtensionCacheSummary {
  readonly cacheDir: string;
  readonly seeded: string[];
  readonly reused: string[];
  readonly missing: string[];
  readonly failed: SeedExtensionCacheFailure[];
}

export interface SeedExtensionCacheCliIo {
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly setExitCode?: (code: number) => void;
}

export function parseSeedExtensionCacheArgs(
  args: string[],
): SeedExtensionCacheArgs | undefined {
  if (args.length === 0) return undefined;
  try {
    const { values } = parseArgs({
      args,
      allowPositionals: false,
      options: {
        'cache-dir': { type: 'string', multiple: true },
        'tenant-id': { type: 'string', multiple: true },
        'workspace-id': { type: 'string', multiple: true },
        'workspace-generation': { type: 'string', multiple: true },
        manifest: { type: 'string', multiple: true },
        stdin: { type: 'boolean', multiple: true },
        help: { type: 'boolean', short: 'h', multiple: true },
      },
    });
    if (values.help !== undefined) {
      if (
        values.help.length !== 1 ||
        values['cache-dir'] !== undefined ||
        values['tenant-id'] !== undefined ||
        values['workspace-id'] !== undefined ||
        values['workspace-generation'] !== undefined ||
        values.manifest !== undefined ||
        values.stdin !== undefined
      ) {
        return undefined;
      }
      return { help: true };
    }
    const cacheDirs = values['cache-dir'];
    if (
      !cacheDirs ||
      cacheDirs.length !== 1 ||
      !cacheDirs[0] ||
      cacheDirs[0].includes('\0') ||
      !path.isAbsolute(cacheDirs[0])
    ) {
      return undefined;
    }
    const tenantIds = values['tenant-id'];
    const workspaceIds = values['workspace-id'];
    const workspaceGenerations = values['workspace-generation'];
    const scopeFlagsPresent = [
      tenantIds !== undefined,
      workspaceIds !== undefined,
      workspaceGenerations !== undefined,
    ].filter(Boolean).length;
    if (scopeFlagsPresent !== 0 && scopeFlagsPresent !== 3) {
      return undefined;
    }
    let scope: ManagedExtensionCacheScope | undefined;
    if (scopeFlagsPresent === 3) {
      const tenantId =
        tenantIds && tenantIds.length === 1 && isManagedIdentifier(tenantIds[0])
          ? tenantIds[0]
          : undefined;
      const workspaceId =
        workspaceIds &&
        workspaceIds.length === 1 &&
        isManagedIdentifier(workspaceIds[0])
          ? workspaceIds[0]
          : undefined;
      const workspaceGeneration =
        workspaceGenerations &&
        workspaceGenerations.length === 1 &&
        isCanonicalDecimalText(workspaceGenerations[0])
          ? workspaceGenerations[0]
          : undefined;
      if (!tenantId || !workspaceId || !workspaceGeneration) {
        return undefined;
      }
      scope = { tenantId, workspaceId, workspaceGeneration };
    }
    const resolvedBase = path.resolve(cacheDirs[0]);
    const cacheDir = scope
      ? resolveManagedExtensionPackagesCacheDir(resolvedBase, scope)
      : resolvedBase;
    const manifests = values.manifest;
    const stdins = values.stdin;
    const hasManifest = manifests !== undefined;
    const hasStdin = stdins !== undefined;
    if (hasManifest === hasStdin) return undefined;
    if (hasManifest) {
      if (
        manifests.length !== 1 ||
        !manifests[0] ||
        manifests[0].includes('\0')
      ) {
        return undefined;
      }
      return {
        cacheDir,
        ...(scope ? { scopeRoot: resolvedBase } : {}),
        manifestPath: manifests[0],
      };
    }
    if (stdins!.length !== 1) return undefined;
    return {
      cacheDir,
      ...(scope ? { scopeRoot: resolvedBase } : {}),
      stdin: true,
    };
  } catch {
    return undefined;
  }
}

export function parseSeedExtensionCacheManifest(
  raw: string,
): readonly SeedExtensionCachePackageEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid seed manifest JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Seed manifest must be a JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  const topKeys = Object.keys(obj);
  if (topKeys.length !== 1 || topKeys[0] !== 'packages') {
    throw new Error('Seed manifest must contain only a "packages" array.');
  }
  if (!Array.isArray(obj['packages'])) {
    throw new Error('Seed manifest "packages" must be an array.');
  }
  if (obj['packages'].length > MAX_SEED_PACKAGES) {
    throw new Error(
      `Seed manifest exceeds the limit of ${MAX_SEED_PACKAGES} packages.`,
    );
  }
  const seen = new Set<string>();
  const entries: SeedExtensionCachePackageEntry[] = [];
  for (const item of obj['packages']) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each seed manifest package entry must be an object.');
    }
    const entry = item as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (key !== 'digest' && key !== 'archivePath') {
        throw new Error(`Unsupported seed manifest entry field "${key}".`);
      }
    }
    const digest = entry['digest'];
    if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest)) {
      throw new Error('Invalid package digest in seed manifest.');
    }
    if (seen.has(digest)) {
      throw new Error(`Duplicate package digest in seed manifest: ${digest}.`);
    }
    seen.add(digest);
    const archivePath = entry['archivePath'];
    if (archivePath !== undefined) {
      if (
        typeof archivePath !== 'string' ||
        archivePath.length === 0 ||
        archivePath.includes('\0') ||
        !path.isAbsolute(archivePath)
      ) {
        throw new Error(
          `Invalid archivePath for package ${digest}: must be an absolute path.`,
        );
      }
      entries.push({ digest, archivePath });
    } else {
      entries.push({ digest });
    }
  }
  return entries;
}

async function readStreamBounded(
  stream: Readable,
  maxBytes: number,
  label: string,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.byteLength;
    if (total > maxBytes) {
      stream.destroy();
      throw new Error(`${label} exceeds size limit (${maxBytes} bytes).`);
    }
    chunks.push(buf);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(
    Buffer.concat(chunks),
  );
}

function hasTrailingPathSeparator(filePath: string): boolean {
  return (
    filePath.endsWith('/') ||
    (process.platform === 'win32' && filePath.endsWith('\\'))
  );
}

async function readManifestFile(filePath: string): Promise<string> {
  if (hasTrailingPathSeparator(filePath)) {
    throw new Error('Seed manifest path must be a regular non-symlink file.');
  }
  const opened = await openNoFollowRegularFileForRead(filePath);
  if (!opened.ok) {
    if (opened.kind === 'missing') {
      throw new Error(`Seed manifest file not found: ${filePath}`);
    }
    throw new Error('Seed manifest path must be a regular non-symlink file.');
  }
  try {
    if (opened.stat.size > MAX_SEED_MANIFEST_BYTES) {
      throw new Error(
        `Seed manifest exceeds size limit (${MAX_SEED_MANIFEST_BYTES} bytes).`,
      );
    }
    const content = await opened.handle.readFile();
    if (content.byteLength > MAX_SEED_MANIFEST_BYTES) {
      throw new Error(
        `Seed manifest exceeds size limit (${MAX_SEED_MANIFEST_BYTES} bytes).`,
      );
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(content);
  } finally {
    await opened.handle.close();
  }
}

async function ensureSafeCacheDir(
  cacheDir: string,
  createIfMissing: boolean,
  scopeRoot?: string,
): Promise<boolean> {
  if (
    !path.isAbsolute(cacheDir) ||
    cacheDir.includes('\0') ||
    (scopeRoot !== undefined &&
      (!path.isAbsolute(scopeRoot) || scopeRoot.includes('\0')))
  ) {
    throw new Error('Cache directory must be an absolute path.');
  }
  const dirs =
    scopeRoot !== undefined
      ? [scopeRoot, path.dirname(cacheDir), cacheDir]
      : [cacheDir];
  for (let i = 0; i < dirs.length; i += 1) {
    const dir = dirs[i]!;
    try {
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory()) {
        throw new Error('Cache directory must be a non-symlink directory.');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!createIfMissing) return false;
      try {
        await fs.mkdir(dir, { recursive: i === 0, mode: 0o700 });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw mkdirError;
        }
      }
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory()) {
        throw new Error('Cache directory must be a non-symlink directory.');
      }
    }
  }
  return true;
}

async function openArchiveReadStream(archivePath: string): Promise<Readable> {
  if (hasTrailingPathSeparator(archivePath)) {
    throw new Error('Package archive must be a regular non-symlink file.');
  }
  const opened = await openNoFollowRegularFileForRead(archivePath);
  if (!opened.ok) {
    if (opened.kind === 'missing') {
      throw new Error(`Package archive not found: ${archivePath}`);
    }
    throw new Error('Package archive must be a regular non-symlink file.');
  }
  try {
    if (opened.stat.size <= 0) {
      throw new Error('Package archive is empty.');
    }
    if (opened.stat.size > MANAGED_EXTENSION_ARCHIVE_MAX_BYTES) {
      throw new Error('Package archive exceeds its size limit.');
    }
    return opened.handle.createReadStream({ autoClose: true });
  } catch (error) {
    await opened.handle.close();
    throw error;
  }
}

function formatError(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error ?? 'unknown error');
  return message.replace(/\s+/gu, ' ').trim() || 'unknown error';
}

export async function seedManagedExtensionCache(
  cacheDir: string,
  entries: readonly SeedExtensionCachePackageEntry[],
  options?: { readonly scopeRoot?: string },
): Promise<SeedExtensionCacheSummary> {
  if (!path.isAbsolute(cacheDir) || cacheDir.includes('\0')) {
    throw new Error('Cache directory must be an absolute path.');
  }
  const resolvedCacheDir = path.resolve(cacheDir);
  let resolvedScopeRoot: string | undefined;
  if (options?.scopeRoot !== undefined) {
    if (
      !path.isAbsolute(options.scopeRoot) ||
      options.scopeRoot.includes('\0')
    ) {
      throw new Error('Cache directory must be an absolute path.');
    }
    resolvedScopeRoot = path.resolve(options.scopeRoot);
  }
  const hasUploads = entries.some((entry) => entry.archivePath !== undefined);
  const dirExists = await ensureSafeCacheDir(
    resolvedCacheDir,
    hasUploads,
    resolvedScopeRoot,
  );

  const seeded: string[] = [];
  const reused: string[] = [];
  const missing: string[] = [];
  const failed: SeedExtensionCacheFailure[] = [];

  if (!dirExists) {
    for (const entry of entries) {
      missing.push(entry.digest);
    }
    missing.sort();
    return { cacheDir: resolvedCacheDir, seeded, reused, missing, failed };
  }

  const cache = new ManagedExtensionCache(resolvedCacheDir);
  let next = 0;
  const workerCount = Math.min(SEED_CONCURRENCY, entries.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < entries.length) {
        const entry = entries[next++]!;
        try {
          if (await cache.hasArchive(entry.digest)) {
            const snapshot = cache.snapshotPath(entry.digest);
            try {
              await cache.verifyMaterialized(entry.digest, snapshot);
              reused.push(entry.digest);
              continue;
            } catch {
              await cache.prematerialize(entry.digest);
              await cache.verifyMaterialized(entry.digest, snapshot);
              seeded.push(entry.digest);
              continue;
            }
          }
          if (entry.archivePath === undefined) {
            missing.push(entry.digest);
            continue;
          }
          const stream = await openArchiveReadStream(entry.archivePath);
          try {
            await cache.upload(entry.digest, stream);
          } finally {
            stream.destroy();
          }
          await cache.prematerialize(entry.digest);
          await cache.verifyMaterialized(
            entry.digest,
            cache.snapshotPath(entry.digest),
          );
          seeded.push(entry.digest);
        } catch (error) {
          failed.push({ digest: entry.digest, error: formatError(error) });
        }
      }
    }),
  );

  seeded.sort();
  reused.sort();
  missing.sort();
  failed.sort((a, b) => a.digest.localeCompare(b.digest));
  return { cacheDir: resolvedCacheDir, seeded, reused, missing, failed };
}

export async function runSeedExtensionCacheCli(
  args: string[],
  io: SeedExtensionCacheCliIo = {},
): Promise<void> {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const setExitCode =
    io.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });

  const parsed = parseSeedExtensionCacheArgs(args);
  if (!parsed) {
    stderr.write(`${USAGE}\n`);
    setExitCode(1);
    return;
  }
  if (parsed.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }

  let entries: readonly SeedExtensionCachePackageEntry[];
  try {
    const raw = parsed.stdin
      ? await readStreamBounded(stdin, MAX_SEED_MANIFEST_BYTES, 'Seed manifest')
      : await readManifestFile(parsed.manifestPath!);
    entries = parseSeedExtensionCacheManifest(raw);
  } catch (error) {
    stderr.write(`${formatError(error)}\n`);
    setExitCode(1);
    return;
  }

  try {
    const summary = await seedManagedExtensionCache(
      parsed.cacheDir!,
      entries,
      parsed.scopeRoot ? { scopeRoot: parsed.scopeRoot } : undefined,
    );
    stdout.write(`${JSON.stringify(summary)}\n`);
    if (summary.failed.length > 0) {
      setExitCode(1);
    } else if (summary.missing.length > 0) {
      setExitCode(SEED_EXTENSION_CACHE_EXIT_MISSING);
    }
  } catch (error) {
    stderr.write(`${formatError(error)}\n`);
    setExitCode(1);
  }
}
