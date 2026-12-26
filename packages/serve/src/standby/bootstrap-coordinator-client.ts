/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { openSyncNoFollow } from '@qwen-code/qwen-code-core/noFollowOpen';
import type { WorkspaceRegistry } from '../workspace-registry.js';

export const DEFAULT_BOOTSTRAP_COORDINATOR_PORT = 8090;
export const DEFAULT_BOOTSTRAP_RECEIPT_REL_PATH =
  '.qwen/configuration-receipt.json';
export const ZERO_CONFIG_DIGEST = '0'.repeat(64);
const MAX_COORDINATOR_RESPONSE_BYTES = 64 * 1024;
const MAX_RECEIPT_FILE_BYTES = 512 * 1024;
const HEX64_RE = /^[a-f0-9]{64}$/;

export interface BootstrapAwaitInput {
  readonly workspaceCwd: string;
  readonly expectedConfigDigest: string;
  readonly bootstrapWaitMs: number;
  readonly workspaceRegistry: WorkspaceRegistry;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly fallbackToken?: string;
  readonly signal?: AbortSignal;
}

export type BootstrapAwaitResult =
  | { readonly ok: true; readonly bootstrapHit: boolean }
  | { readonly ok: false; readonly actualConfigDigest: string };

export type BootstrapAwaitFn = (
  input: BootstrapAwaitInput,
) => Promise<BootstrapAwaitResult>;

export function isValidHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX64_RE.test(value);
}

function parseCoordinatorPort(
  env?: Readonly<NodeJS.ProcessEnv>,
): number | null {
  const raw = env
    ? env['QWEN_BOOTSTRAP_COORDINATOR_PORT']
    : process.env['QWEN_BOOTSTRAP_COORDINATOR_PORT'];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_BOOTSTRAP_COORDINATOR_PORT;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return null;
  return port;
}

function resolveCoordinatorToken(
  env: Readonly<NodeJS.ProcessEnv> | undefined,
  fallbackToken: string | undefined,
): string | undefined {
  const coordinatorToken = env
    ? env['QWEN_BOOTSTRAP_COORDINATOR_TOKEN']
    : process.env['QWEN_BOOTSTRAP_COORDINATOR_TOKEN'];
  const serverToken = env
    ? env['QWEN_SERVER_TOKEN']
    : process.env['QWEN_SERVER_TOKEN'];
  return coordinatorToken || serverToken || fallbackToken;
}

function parseReceiptRelativeSegments(
  env?: Readonly<NodeJS.ProcessEnv>,
): readonly string[] | null {
  const raw =
    (env
      ? env['QWEN_BOOTSTRAP_RECEIPT_REL_PATH']
      : process.env['QWEN_BOOTSTRAP_RECEIPT_REL_PATH']) ??
    DEFAULT_BOOTSTRAP_RECEIPT_REL_PATH;
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.includes('\0') ||
    raw.includes('\\') ||
    raw.startsWith('/') ||
    path.isAbsolute(raw) ||
    /^[A-Za-z]:/.test(raw)
  ) {
    return null;
  }
  const segments = raw.split('/');
  if (
    segments.length === 0 ||
    segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')
  ) {
    return null;
  }
  return segments;
}

/**
 * Reads `<workspaceCwd>/<receiptRelPath>` without following symlinks at any
 * segment or leaf, enforcing regular file type and `<= 512 KiB` size limit.
 * Returns the validated 64-char lowercase hex `configurationDigest` or
 * `undefined` if missing, escaped, oversized, or malformed.
 */
export function readConfigurationReceiptDigest(
  workspaceCwd: string,
  env?: Readonly<NodeJS.ProcessEnv>,
): string | undefined {
  const segments = parseReceiptRelativeSegments(env);
  if (!segments) return undefined;

  let current = path.resolve(workspaceCwd);
  try {
    const rootStat = fs.statSync(current);
    if (!rootStat.isDirectory()) return undefined;
  } catch {
    return undefined;
  }

  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]!);
    try {
      const segStat = fs.lstatSync(current);
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
        return undefined;
      }
    } catch {
      return undefined;
    }
  }

  const leafPath = path.join(current, segments[segments.length - 1]!);
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(leafPath, { nonBlocking: true });
    const fileStat = fs.fstatSync(fd);
    if (!fileStat.isFile() || fileStat.size > MAX_RECEIPT_FILE_BYTES) {
      return undefined;
    }
    const maxRead = MAX_RECEIPT_FILE_BYTES + 1;
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(
      Math.min(Math.max(fileStat.size, 4096), 65_536),
    );
    let total = 0;
    while (total < maxRead) {
      const bytesRead = fs.readSync(
        fd,
        buf,
        0,
        Math.min(buf.length, maxRead - total),
        null,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_RECEIPT_FILE_BYTES) return undefined;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    const text = Buffer.concat(chunks, total).toString('utf8');
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return undefined;
    }
    const digest = (parsed as Record<string, unknown>)['configurationDigest'];
    return isValidHex64(digest) ? digest : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor close.
      }
    }
  }
}

function resolveActiveTrustedWorkspaceCwd(
  workspaceRegistry: WorkspaceRegistry,
  workspaceCwd: string,
): string | undefined {
  const entry = workspaceRegistry.getEntryByWorkspaceCwd(workspaceCwd);
  if (!entry || entry.state !== 'active' || !entry.current?.runtime) {
    return undefined;
  }
  if (!entry.current.runtime.trusted) return undefined;
  try {
    entry.current.guard.assertOpen();
  } catch {
    return undefined;
  }
  return entry.current.runtime.workspaceCwd;
}

function readTrustedWorkspaceReceiptDigest(
  workspaceRegistry: WorkspaceRegistry,
  workspaceCwd: string,
  env?: Readonly<NodeJS.ProcessEnv>,
): { readonly trusted: boolean; readonly digest: string | undefined } {
  const trustedCwd = resolveActiveTrustedWorkspaceCwd(
    workspaceRegistry,
    workspaceCwd,
  );
  if (trustedCwd === undefined) {
    return { trusted: false, digest: undefined };
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync.native(trustedCwd);
  } catch {
    return { trusted: false, digest: undefined };
  }
  return {
    trusted: true,
    digest: readConfigurationReceiptDigest(canonicalRoot, env),
  };
}

function getLoopbackCoordinatorBody(options: {
  readonly port: number;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}): Promise<string | null> {
  if (options.signal?.aborted) {
    return Promise.reject(
      options.signal.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise<string | null>((resolve, reject) => {
    let settled = false;
    let activeRes: http.IncomingMessage | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    // Use node:http directly (already loaded by Express) to avoid Node's lazy
    // undici initialization (~20ms) on the first Turn-1 coordinator check.
    // Loopback-only, no redirects followed, bounded timeout and response size.
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: 'GET',
        path: options.path,
        headers: options.headers,
        agent: false,
      },
      (res) => {
        activeRes = res;
        res.on('error', () => finish(null));
        if (settled) {
          res.destroy();
          return;
        }
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          finish(null);
          return;
        }
        const rawLength = res.headers['content-length'];
        const lengthStr = Array.isArray(rawLength) ? rawLength[0] : rawLength;
        if (lengthStr !== undefined && /^\d+$/.test(lengthStr.trim())) {
          const declared = Number.parseInt(lengthStr.trim(), 10);
          if (declared > options.maxBytes) {
            res.destroy();
            req.destroy();
            finish(null);
            return;
          }
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk, 'utf8');
          total += buf.length;
          if (total > options.maxBytes) {
            res.destroy();
            req.destroy();
            finish(null);
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          if (!res.complete) {
            finish(null);
            return;
          }
          finish(Buffer.concat(chunks, total).toString('utf8'));
        });
        res.on('aborted', () => finish(null));
        res.on('close', () => {
          if (!settled) finish(null);
        });
      },
    );

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      activeRes?.destroy();
      req.destroy();
      reject(
        options.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
      );
    };
    const timer = setTimeout(() => {
      activeRes?.destroy();
      req.destroy();
      finish(null);
    }, options.timeoutMs);
    timer.unref?.();
    options.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', () => finish(null));
    req.end();
  });
}

function evaluateDiskReceiptFallback(
  workspaceCwd: string,
  expectedConfigDigest: string,
  workspaceRegistry: WorkspaceRegistry,
  env?: Readonly<NodeJS.ProcessEnv>,
): BootstrapAwaitResult {
  const { trusted, digest } = readTrustedWorkspaceReceiptDigest(
    workspaceRegistry,
    workspaceCwd,
    env,
  );
  if (trusted && digest === expectedConfigDigest) {
    return { ok: true, bootstrapHit: false };
  }
  return {
    ok: false,
    actualConfigDigest: digest ?? ZERO_CONFIG_DIGEST,
  };
}

/**
 * Awaits the loopback bootstrap coordinator for `workspaceCwd` and falls back
 * to verifying the on-disk configuration receipt (`O_NOFOLLOW`) when the
 * coordinator skips, times out, or is unreachable.
 */
export async function awaitBootstrapCoordinator(
  input: BootstrapAwaitInput,
): Promise<BootstrapAwaitResult> {
  const env = input.env;
  const port = parseCoordinatorPort(env);
  if (port !== null) {
    const token = resolveCoordinatorToken(env, input.fallbackToken);
    const boundedWaitMs = Math.min(Math.max(0, input.bootstrapWaitMs), 300);
    const httpTimeoutMs = boundedWaitMs + 250;
    const requestPath =
      `/internal/bootstrap/await` +
      `?workspaceCwd=${encodeURIComponent(input.workspaceCwd)}` +
      `&expectedConfigDigest=${encodeURIComponent(input.expectedConfigDigest)}` +
      `&timeoutMs=${boundedWaitMs}`;

    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const text = await getLoopbackCoordinatorBody({
        port,
        path: requestPath,
        headers,
        timeoutMs: httpTimeoutMs,
        maxBytes: MAX_COORDINATOR_RESPONSE_BYTES,
        signal: input.signal,
      });
      if (text !== null) {
        const parsed: unknown = JSON.parse(text);
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          !Array.isArray(parsed)
        ) {
          const record = parsed as Record<string, unknown>;
          const state = record['state'];
          if (state === 'READY') {
            return { ok: true, bootstrapHit: true };
          }
          if (state === 'MISMATCH') {
            const actual = isValidHex64(record['actualConfigDigest'])
              ? record['actualConfigDigest']
              : (readTrustedWorkspaceReceiptDigest(
                  input.workspaceRegistry,
                  input.workspaceCwd,
                  env,
                ).digest ?? ZERO_CONFIG_DIGEST);
            return { ok: false, actualConfigDigest: actual };
          }
        }
      }
    } catch {
      if (input.signal?.aborted) {
        throw input.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      // Fall through to disk receipt verification.
    }
  }

  if (input.signal?.aborted) {
    throw input.signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  return evaluateDiskReceiptFallback(
    input.workspaceCwd,
    input.expectedConfigDigest,
    input.workspaceRegistry,
    env,
  );
}
