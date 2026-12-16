/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ManagedExtensionCache } from './managed-extension-cache.js';

const MAX_FETCH_BYTES = 32 * 1024 * 1024;
const runFile = promisify(execFile);
const inFlightFetches = new WeakMap<
  ManagedExtensionCache,
  Map<string, Promise<void>>
>();

export class InvalidExtensionFetchRequestError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InvalidExtensionFetchRequestError';
  }
}

interface FetchCli {
  executable: string;
  timeoutEnv: string;
  origins: ReadonlySet<string>;
}

export function managedExtensionFetchCli(): FetchCli | undefined {
  const executable = process.env['QWEN_MANAGED_EXTENSION_FETCH_CLI'];
  const allowed = process.env['QWEN_MANAGED_EXTENSION_FETCH_ORIGINS'];
  if (!executable || !allowed) return undefined;
  const timeoutEnv =
    process.env['QWEN_MANAGED_EXTENSION_FETCH_TIMEOUT_ENV'] ??
    'QWEN_MANAGED_EXTENSION_FETCH_TIMEOUT_MS';
  if (
    !path.isAbsolute(executable) ||
    !/^[A-Z][A-Z0-9_]*_TIMEOUT_MS$/u.test(timeoutEnv)
  )
    throw new Error('Invalid extension fetch CLI configuration.');
  const origins = new Set<string>();
  for (const entry of allowed.split(',')) {
    const value = entry.trim();
    if (!URL.canParse(value))
      throw new Error('Invalid extension fetch origin.');
    const origin = new URL(value);
    if (origin.protocol !== 'https:' || origin.origin !== value)
      throw new Error('Invalid extension fetch origin.');
    origins.add(origin.origin);
  }
  return { executable, timeoutEnv, origins };
}

async function invokeSuite(
  cli: FetchCli,
  command: 'fetch' | 'cleanup',
  request: {
    cwd: string;
    attemptId: string;
    signedGetUrl?: string;
    expectedBytes?: number;
  },
): Promise<{ path: string; bytes?: number }> {
  const timeout = command === 'fetch' ? 120_000 : 5_000;
  const result = runFile(cli.executable, ['suite', command], {
    cwd: request.cwd,
    env: { [cli.timeoutEnv]: String(timeout) },
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024,
    encoding: 'utf8',
  });
  let inputFailed = false;
  result.child.stdin!.on('error', () => {
    inputFailed = true;
    result.child.kill('SIGKILL');
  });
  result.child.stdin!.end(JSON.stringify(request));
  let receipt: { path?: unknown; bytes?: number } | null;
  try {
    const { stdout } = await result;
    receipt = JSON.parse(stdout);
  } catch {
    // Child output can contain the signed URL. Keep it out of errors.
    throw new Error('Package helper failed.');
  }
  if (
    inputFailed ||
    typeof receipt?.path !== 'string' ||
    !receipt.path.startsWith(request.cwd + path.sep) ||
    path.resolve(receipt.path) !== receipt.path
  )
    throw new Error('Invalid package helper receipt.');
  return { path: receipt.path, bytes: receipt.bytes };
}

export async function fetchManagedExtensionPackage(
  cache: ManagedExtensionCache,
  cli: FetchCli,
  digest: string,
  body: Record<string, unknown>,
): Promise<void> {
  if (
    !body ||
    Object.keys(body).sort().join(',') !== 'expectedBytes,signedGetUrl'
  )
    throw new InvalidExtensionFetchRequestError(
      'Invalid package fetch request.',
    );
  const { signedGetUrl, expectedBytes } = body;
  if (
    !/^[a-f0-9]{64}$/u.test(digest) ||
    typeof expectedBytes !== 'number' ||
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes < 1 ||
    expectedBytes > MAX_FETCH_BYTES ||
    typeof signedGetUrl !== 'string'
  )
    throw new InvalidExtensionFetchRequestError(
      'Invalid package fetch request.',
    );
  if (!URL.canParse(signedGetUrl))
    throw new InvalidExtensionFetchRequestError('Invalid package fetch URL.');
  const source = new URL(signedGetUrl);
  if (
    source.protocol !== 'https:' ||
    !cli.origins.has(source.origin) ||
    !signedGetUrl.startsWith(`${source.origin}/`) ||
    !source.search ||
    source.username ||
    source.password ||
    source.hash
  )
    throw new InvalidExtensionFetchRequestError('Invalid package fetch URL.');

  if (await cache.hasArchive(digest)) return;

  let active = inFlightFetches.get(cache);
  if (!active) {
    active = new Map();
    inFlightFetches.set(cache, active);
  }
  let existing: Promise<void> | undefined;
  while ((existing = active.get(digest)) !== undefined) {
    try {
      await existing;
      return;
    } catch {
      // Fall through so a caller with a fresh signed URL can retry.
    }
    if (await cache.hasArchive(digest)) return;
  }

  const run = runManagedExtensionFetch(
    cache,
    cli,
    digest,
    signedGetUrl,
    expectedBytes,
  );
  active.set(digest, run);
  try {
    await run;
  } finally {
    if (active.get(digest) === run) active.delete(digest);
  }
}

async function runManagedExtensionFetch(
  cache: ManagedExtensionCache,
  cli: FetchCli,
  digest: string,
  signedGetUrl: string,
  expectedBytes: number,
): Promise<void> {
  await fs.mkdir(cache.directory, { recursive: true, mode: 0o700 });
  const cwd = await fs.mkdtemp(
    path.join(await fs.realpath(cache.directory), '.fetch-'),
  );
  const target = { cwd, attemptId: randomUUID() };
  let archive: string | undefined;
  let failure: { error: unknown } | undefined;
  try {
    const fetched = await invokeSuite(cli, 'fetch', {
      ...target,
      signedGetUrl,
      expectedBytes,
    });
    archive = fetched.path;
    const info = await fs.lstat(archive);
    if (
      fetched.bytes !== expectedBytes ||
      !info.isFile() ||
      info.size !== expectedBytes ||
      (await fs.realpath(archive)) !== archive
    )
      throw new InvalidExtensionFetchRequestError('Invalid fetched archive.');
    const sourceStream = createReadStream(archive, { end: expectedBytes - 1 });
    try {
      await cache.upload(digest, sourceStream);
    } catch (error) {
      throw new InvalidExtensionFetchRequestError('Invalid fetched archive.', {
        cause: error,
      });
    } finally {
      sourceStream.destroy();
    }
  } catch (error) {
    failure = { error };
  }
  try {
    const cleaned = await invokeSuite(cli, 'cleanup', target);
    if (archive && cleaned.path !== archive)
      throw new Error('Invalid package cleanup receipt.');
    const remaining = await fs
      .lstat(cleaned.path)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
    if (remaining) throw new Error('Incomplete package cleanup.');
  } catch (error) {
    failure ??= { error };
  }
  try {
    await fs.rm(cwd, { recursive: true, force: true });
  } catch (error) {
    failure ??= { error };
  }
  if (failure) throw failure.error;
}
