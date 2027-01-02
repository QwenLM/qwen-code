/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';
import { getJsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { isDelegationFileSourced } from './managed-local-delegation-env.js';
import {
  assertExternalWorkspaceShellApprovalMode,
  buildManagedLocalExternalShellJavaEnv,
  MANAGED_LOCAL_EXTERNAL_SHELL_ENV_KEY,
  MANAGED_LOCAL_EXTERNAL_SHELL_TOOL_PUBLICATION_DEFAULTS,
} from './managed-local-external-shell.js';

export {
  assertExternalWorkspaceShellApprovalMode,
  MANAGED_LOCAL_EXTERNAL_SHELL_TOOL_PUBLICATION_DEFAULTS,
};

export const DEFAULT_WORKER_GATEWAY_HOST = '127.0.0.1';
export const DEFAULT_WORKER_GATEWAY_PUBLIC_PORT = 8780;
export const DEFAULT_WORKER_GATEWAY_PROVIDER_PORT = 8781;
export const DEFAULT_WORKER_GATEWAY_PROXY_PORT = 8782;
export const DEFAULT_WORKER_GATEWAY_HEALTH_PATH = '/healthz';
export const DEFAULT_WORKER_GATEWAY_READY_TIMEOUT_MS = 15_000;
export const DEFAULT_WORKER_GATEWAY_HEALTH_TIMEOUT_MS = 2_000;
export const DEFAULT_WORKER_GATEWAY_POLL_INTERVAL_MS = 150;
export const DEFAULT_WORKER_GATEWAY_STOP_GRACE_MS = 5_000;
export const MAX_WORKER_GATEWAY_HEALTH_BODY_BYTES = 64 * 1024;
const MAX_DIAGNOSTIC_TAIL_CHARS = 4_000;
// Keep in sync with REPLY_ENVELOPE_OVERHEAD_BYTES (64 KiB) and the ws
// signed 32-bit maxPayload ceiling in packages/worker-gateway/src/gateway-server.ts.
const MAX_MANAGED_WORKER_GATEWAY_PAYLOAD_BYTES = 2 ** 31 - 1 - 65_536;

export const MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS = Object.freeze({
  enabled: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY',
  url: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL',
  providerUrl: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_URL',
  proxyOrigin: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_ORIGIN',
  providerToken: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN',
  managementToken: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN',
  providerId: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_ID',
  entry: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY',
  publicHost: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_HOST',
  publicPort: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT',
  providerHost: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_HOST',
  providerPort: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT',
  proxyHost: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_HOST',
  proxyPort: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT',
  dbPath: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH',
  allowAnonymousDevicePairing:
    'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ALLOW_ANONYMOUS_PAIRING',
  minProtocolVersion: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MIN_PROTOCOL_VERSION',
  minClientVersion: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MIN_CLIENT_VERSION',
  maxPayloadBytes: 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MAX_PAYLOAD_BYTES',
  externalShell: MANAGED_LOCAL_EXTERNAL_SHELL_ENV_KEY,
} as const);

interface GatewaySpawnOptions {
  readonly allowAnonymousDevicePairing?: boolean;
  readonly minProtocolVersion?: number;
  readonly minClientVersion?: string;
  readonly maxPayloadBytes?: number;
}

export interface ManagedLocalWorkerGatewayInput extends GatewaySpawnOptions {
  readonly enabled?: boolean;
  readonly defaultEnabled?: boolean;
  readonly defaultPorts?: Partial<
    Pick<
      ManagedLocalWorkerGatewaySpawnConfig,
      'publicPort' | 'providerPort' | 'proxyPort'
    >
  >;
  readonly externalShell?: boolean;
  readonly url?: string;
  readonly providerUrl?: string;
  readonly proxyOrigin?: string;
  readonly providerToken?: string;
  readonly managementToken?: string;
  readonly providerId?: string;
  readonly dataDirectory?: string;
  readonly dbPath?: string;
  readonly entryPath?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly publicHost?: string;
  readonly publicPort?: number;
  readonly providerHost?: string;
  readonly providerPort?: number;
  readonly proxyHost?: string;
  readonly proxyPort?: number;
  readonly healthPath?: string;
  readonly javaApiUrl?: string;
  readonly javaOperatorToken?: string;
  readonly javaOperatorHeader?: string;
}

export interface ManagedLocalWorkerGatewayDisabledConfig {
  readonly mode: 'disabled';
  readonly enabled: false;
  /**
   * Set only when an implicit bundled default could not start. Explicit opt-in
   * still throws, and callers surface this as the reason for the notice.
   */
  readonly defaultUnavailable?: 'entry' | 'sqlite' | 'probe';
}

export interface ManagedLocalWorkerGatewayExternalConfig {
  readonly mode: 'external';
  readonly enabled: true;
  readonly externalShell?: boolean;
  readonly publicUrl: string;
  readonly providerUrl?: string;
  readonly proxyOrigin?: string;
  readonly providerToken?: string;
  readonly managementToken?: string;
  readonly managementTokenExplicit?: boolean;
  readonly providerId: string;
  readonly healthPath: string;
}

export interface ManagedLocalWorkerGatewaySpawnConfig
  extends GatewaySpawnOptions {
  readonly mode: 'spawn';
  readonly enabled: true;
  readonly externalShell?: boolean;
  readonly command: string;
  readonly args: readonly string[];
  readonly publicHost: string;
  readonly publicPort: number;
  readonly providerHost: string;
  readonly providerPort: number;
  readonly proxyHost: string;
  readonly proxyPort: number;
  readonly publicUrl: string;
  readonly providerUrl: string;
  readonly proxyOrigin: string;
  readonly providerToken: string;
  readonly managementToken?: string;
  readonly managementTokenExplicit?: boolean;
  readonly providerId: string;
  readonly dbPath: string;
  readonly healthPath: string;
  readonly javaApiUrl?: string;
  readonly javaOperatorToken?: string;
  readonly javaOperatorHeader?: string;
}

export type ManagedLocalWorkerGatewayConfig =
  | ManagedLocalWorkerGatewayDisabledConfig
  | ManagedLocalWorkerGatewayExternalConfig
  | ManagedLocalWorkerGatewaySpawnConfig;

export interface WorkerGatewayHealthResult {
  readonly ok: boolean;
  readonly url: string;
  readonly status?: number;
  readonly latencyMs: number;
  readonly body?: Record<string, unknown>;
  readonly error?: string;
}

export interface ManagedLocalWorkerGatewayStatus {
  readonly enabled: boolean;
  readonly mode: 'disabled' | 'external' | 'spawn';
  readonly healthy: boolean;
  readonly externalShellEnabled?: boolean;
  readonly publicUrl?: string;
  readonly providerUrl?: string;
  readonly proxyOrigin?: string;
  readonly pid?: number;
}

export interface ManagedLocalWorkerGatewayHandle {
  readonly enabled: boolean;
  readonly mode: 'disabled' | 'external' | 'spawn';
  readonly config: ManagedLocalWorkerGatewayConfig;
  readonly publicUrl?: string;
  readonly providerUrl?: string;
  readonly proxyOrigin?: string;
  readonly pid?: number;
  isProcessAlive: () => boolean;
  probeHealth: () => Promise<WorkerGatewayHealthResult>;
  getStatus: () => ManagedLocalWorkerGatewayStatus;
  stop: () => Promise<void>;
}

export interface StartManagedLocalWorkerGatewayOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly waitForReady?: boolean;
  readonly readyTimeoutMs?: number;
  readonly healthTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly stopGraceMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly spawnImpl?: typeof spawn;
  readonly onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  readonly onUnexpectedExit?: (
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => void;
}

function readTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseBooleanFlag(
  raw: string | undefined,
  envKey: string,
): boolean | undefined {
  const value = readTrimmed(raw)?.toLowerCase();
  if (value === undefined) {
    return undefined;
  }
  if (value === '1' || value === 'true' || value === 'yes' || value === 'on') {
    return true;
  }
  if (value === '0' || value === 'false' || value === 'no' || value === 'off') {
    return false;
  }
  throw new Error(
    `Invalid boolean value "${raw}" for ${envKey}: expected true/false or 1/0.`,
  );
}

function optionalPositiveInteger(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv,
  key: string,
  maxValue: number = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const raw = explicit ?? readTrimmed(env[key]);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (
    !/^\d+$/.test(String(raw)) ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > maxValue
  ) {
    throw new Error(`Invalid positive integer for ${key}: "${raw}".`);
  }
  return value;
}

function parsePort(
  explicit: number | undefined,
  envValue: string | undefined,
  fallback: number,
  label: string,
): number {
  if (explicit !== undefined) {
    if (!Number.isInteger(explicit) || explicit < 1 || explicit > 65535) {
      throw new Error(
        `Invalid ${label} "${explicit}": expected an integer port between 1 and 65535.`,
      );
    }
    return explicit;
  }
  const raw = readTrimmed(envValue);
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(
      `Invalid ${label} "${raw}": expected an integer port between 1 and 65535.`,
    );
  }
  return parsed;
}

function normalizeHost(
  explicit: string | undefined,
  envValue: string | undefined,
  label: string,
): string {
  const value =
    readTrimmed(explicit) ??
    readTrimmed(envValue) ??
    DEFAULT_WORKER_GATEWAY_HOST;
  // eslint-disable-next-line no-control-regex
  if (/[\s/?#@\\\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Invalid ${label} "${value}".`);
  }
  if (value.includes(':')) {
    const bare =
      value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
    const colonCount = (bare.match(/:/g) ?? []).length;
    if (colonCount < 2 || !/^[0-9a-fA-F:.]+$/.test(bare)) {
      throw new Error(
        `Invalid ${label} "${value}": expected a hostname, IPv4, or IPv6 literal without a port.`,
      );
    }
    return bare;
  }
  if (value.startsWith('[') || value.endsWith(']')) {
    throw new Error(`Invalid ${label} "${value}".`);
  }
  return value;
}

function formatOrigin(host: string, port: number, label: string): string {
  const originHost = isWildcardBindHost(host)
    ? DEFAULT_WORKER_GATEWAY_HOST
    : host;
  const formattedHost =
    originHost.includes(':') && !originHost.startsWith('[')
      ? `[${originHost}]`
      : originHost;
  const candidate = `http://${formattedHost}:${port}`;
  const validated = validateManagedLocalWorkerGatewayUrl(candidate, label);
  const parsed = new URL(validated);
  const effectivePort = parsed.port || '80';
  if (effectivePort !== String(port)) {
    throw new Error(`Invalid ${label}: "${candidate}".`);
  }
  return validated;
}

function isWildcardBindHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    normalized === '0.0.0.0' ||
    normalized === '::' ||
    normalized === '::0' ||
    normalized === '0:0:0:0:0:0:0:0'
  );
}

function bindAddressesCollide(
  hostA: string,
  portA: number,
  hostB: string,
  portB: number,
): boolean {
  if (!portA || portA !== portB) {
    return false;
  }
  const a = hostA.replace(/^\[|\]$/g, '').toLowerCase();
  const b = hostB.replace(/^\[|\]$/g, '').toLowerCase();
  return a === b || isWildcardBindHost(a) || isWildcardBindHost(b);
}

export function validateManagedLocalWorkerGatewayUrl(
  raw: string,
  label = 'worker gateway URL',
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${label} must not be empty.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: "${raw}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http:// or https://: "${raw}".`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `${label} must not contain credentials, query parameters, or fragments.`,
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeHealthPath(raw: string | undefined): string {
  const value = readTrimmed(raw) ?? DEFAULT_WORKER_GATEWAY_HEALTH_PATH;
  if (!value.startsWith('/') || value.includes('..') || /\s/.test(value)) {
    throw new Error(`Invalid worker gateway healthPath "${value}".`);
  }
  return value;
}

const PROVIDER_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{16,4096}$/;

function validateProviderToken(raw: string): string {
  if (!PROVIDER_TOKEN_PATTERN.test(raw)) {
    throw new Error(
      'Worker gateway provider token must be 16-4096 safe characters ([A-Za-z0-9._~+/=-]).',
    );
  }
  if (raw.startsWith('replace-')) {
    throw new Error(
      'Worker gateway provider token must not use a replace- template placeholder.',
    );
  }
  return raw;
}

function isLoopbackGatewayHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  ) {
    return true;
  }
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
    normalized,
  );
}

function validateStrictOriginUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: "${raw}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http:// or https://: "${raw}".`);
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== '/' && parsed.pathname !== '')
  ) {
    throw new Error(
      `${label} must not contain path, query, fragment, or credentials: "${raw}".`,
    );
  }
  if (trimmed.endsWith('/')) {
    throw new Error(`${label} must not end with a trailing slash: "${raw}".`);
  }
  return parsed.origin;
}

function validateEntryFile(entryPath: string, cwd: string): void {
  const resolved = path.resolve(cwd, entryPath);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new Error(
      `Worker gateway entry file does not exist: "${entryPath}" (resolved to "${resolved}").`,
    );
  }
  if (!stat.isFile()) {
    throw new Error(
      `Worker gateway entry path is not a file: "${entryPath}" (resolved to "${resolved}").`,
    );
  }
}

const SUPPORTED_WORKER_GATEWAY_VFS = new Set(
  process.platform === 'win32'
    ? [
        'win32',
        'win32-longpath',
        'win32-none',
        'win32-dotfile',
        'win32-longpath-dotfile',
        'memdb',
      ]
    : ['unix', 'unix-excl', 'unix-dotfile', 'unix-none', 'memdb'],
);

function invalidWorkerGatewayDbPathUri(rawPath: string): Error {
  return new Error(`Invalid worker gateway dbPath file URI: "${rawPath}".`);
}

function isWorkerGatewayImmutableEnabled(value: string): boolean {
  const normalized = value.toLowerCase();
  if (normalized === 'true' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (!/^[0-9]/.test(value)) {
    return false;
  }
  if (/^0x/i.test(value)) {
    return /^0x0*[1-9a-f]/i.test(value);
  }
  return /^0*[1-9]/.test(value);
}

function assertWorkerGatewayDbPathWritable(
  targetPath: string,
  rawPath: string,
  kind: 'target' | 'parent',
  resolved: string,
): void {
  try {
    accessSync(
      targetPath,
      kind === 'parent'
        ? constants.W_OK | constants.X_OK
        : constants.R_OK | constants.W_OK,
    );
  } catch {
    const requirement =
      kind === 'parent'
        ? 'parent is not writable'
        : 'target must be readable and writable';
    throw new Error(
      `Worker gateway dbPath ${requirement}: "${rawPath}" (resolved to "${resolved}").`,
    );
  }
}

function resolveWorkerGatewayDbPath(rawPath: string, cwd: string): string {
  if (rawPath === ':memory:') {
    return rawPath;
  }
  const isFileUri = rawPath.startsWith('file:');
  let filePath = rawPath;
  let fileMode: string | undefined;
  if (isFileUri) {
    let rest = rawPath.slice('file:'.length).split('#', 1)[0];
    const queryIndex = rest.indexOf('?');
    let isMemoryMode = false;
    let immutable: string | undefined;
    if (queryIndex !== -1) {
      // SQLite decodes names and values case-sensitively, validates every
      // cache, rejects permission escalation between mode parameters, and
      // keeps only the final vfs.
      const query = new URLSearchParams(rest.slice(queryIndex));
      let selectedMode: string | undefined;
      let vfs: string | undefined;
      for (const [key, value] of query) {
        if (key.includes('\0') || value.includes('\0')) {
          throw invalidWorkerGatewayDbPathUri(rawPath);
        }
        if (key === 'mode') {
          if (!['memory', 'ro', 'rw', 'rwc'].includes(value)) {
            throw invalidWorkerGatewayDbPathUri(rawPath);
          }
          if (
            (selectedMode === 'ro' && value === 'rw') ||
            ((selectedMode === 'ro' || selectedMode === 'rw') &&
              value === 'rwc')
          ) {
            throw invalidWorkerGatewayDbPathUri(rawPath);
          }
          if (value === 'memory') {
            selectedMode = undefined;
            isMemoryMode = true;
          } else {
            selectedMode = value;
            isMemoryMode = false;
          }
        } else if (key === 'cache') {
          if (value !== 'private' && value !== 'shared') {
            throw invalidWorkerGatewayDbPathUri(rawPath);
          }
        } else if (key === 'vfs') {
          vfs = value;
        } else if (key === 'immutable' && immutable === undefined) {
          immutable = value;
        }
      }
      if (vfs !== undefined && !SUPPORTED_WORKER_GATEWAY_VFS.has(vfs)) {
        throw invalidWorkerGatewayDbPathUri(rawPath);
      }
      fileMode = selectedMode;
      rest = rest.slice(0, queryIndex);
    }
    if (rest.startsWith('//')) {
      const slashIndex = rest.indexOf('/', 2);
      const authority =
        slashIndex === -1 ? rest.slice(2) : rest.slice(2, slashIndex);
      if (
        slashIndex === -1 ||
        (authority !== '' && authority !== 'localhost')
      ) {
        throw invalidWorkerGatewayDbPathUri(rawPath);
      }
      rest = rest.slice(slashIndex);
    }
    try {
      filePath = decodeURIComponent(rest);
    } catch {
      throw invalidWorkerGatewayDbPathUri(rawPath);
    }
    if (filePath.includes('\0')) {
      throw invalidWorkerGatewayDbPathUri(rawPath);
    }
    if (fileMode === 'ro') {
      throw new Error(
        `Worker gateway dbPath cannot use read-only SQLite mode=ro: "${rawPath}".`,
      );
    }
    if (isMemoryMode || filePath === ':memory:') {
      return rawPath;
    }
    if (immutable !== undefined && isWorkerGatewayImmutableEnabled(immutable)) {
      throw new Error(
        `Worker gateway dbPath cannot use immutable SQLite option: "${rawPath}".`,
      );
    }
    if (!filePath) {
      throw invalidWorkerGatewayDbPathUri(rawPath);
    }
  }
  if (filePath.includes('\0')) {
    throw new Error(`Invalid worker gateway dbPath: "${rawPath}".`);
  }
  const resolved = path.resolve(cwd, filePath);
  const returnPath = isFileUri ? rawPath : resolved;
  let target;
  try {
    target = statSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR') {
      throw new Error(
        `Worker gateway dbPath parent is not a directory: "${rawPath}" (resolved to "${resolved}").`,
      );
    }
    if (code !== 'ENOENT') {
      throw error;
    }
  }
  if (target) {
    if (!target.isFile()) {
      throw new Error(
        `Worker gateway dbPath target is not a regular file: "${rawPath}" (resolved to "${resolved}").`,
      );
    }
    assertWorkerGatewayDbPathWritable(resolved, rawPath, 'target', resolved);
    const realTarget = realpathSync(resolved);
    assertWorkerGatewayDbPathWritable(realTarget, rawPath, 'target', resolved);
    assertWorkerGatewayDbPathWritable(
      path.dirname(realTarget),
      rawPath,
      'parent',
      resolved,
    );
    return returnPath;
  }
  let link;
  try {
    link = lstatSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw error;
    }
  }
  if (link?.isSymbolicLink()) {
    throw new Error(
      `Worker gateway dbPath target is not a regular file: "${rawPath}" (resolved to "${resolved}").`,
    );
  }
  if (isFileUri) {
    if (fileMode === 'ro' || fileMode === 'rw') {
      throw new Error(
        `Worker gateway dbPath target is not a regular file: "${rawPath}" (resolved to "${resolved}").`,
      );
    }
    const parent = path.dirname(resolved);
    let parentInfo;
    try {
      parentInfo = statSync(parent);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      let parentLink;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        try {
          parentLink = lstatSync(parent);
        } catch (lstatError) {
          const lstatCode = (lstatError as NodeJS.ErrnoException).code;
          if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
            throw lstatError;
          }
        }
      }
      if (
        parentLink?.isSymbolicLink() ||
        code === 'ENOENT' ||
        code === 'ENOTDIR'
      ) {
        throw new Error(
          `Worker gateway dbPath parent is not a directory: "${rawPath}" (parent "${parent}").`,
        );
      }
      throw error;
    }
    if (!parentInfo.isDirectory()) {
      throw new Error(
        `Worker gateway dbPath parent is not a directory: "${rawPath}" (parent "${parent}").`,
      );
    }
    assertWorkerGatewayDbPathWritable(parent, rawPath, 'parent', resolved);
    return returnPath;
  }
  let ancestor = path.dirname(resolved);
  for (;;) {
    let info;
    try {
      info = statSync(ancestor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTDIR') {
        throw new Error(
          `Worker gateway dbPath parent is not a directory: "${rawPath}" (ancestor "${ancestor}").`,
        );
      }
      if (code === 'ENOENT') {
        let ancestorLink;
        try {
          ancestorLink = lstatSync(ancestor);
        } catch (lstatError) {
          const lstatCode = (lstatError as NodeJS.ErrnoException).code;
          if (lstatCode !== 'ENOENT') {
            throw lstatError;
          }
        }
        if (ancestorLink?.isSymbolicLink()) {
          throw new Error(
            `Worker gateway dbPath parent is not a directory: "${rawPath}" (ancestor "${ancestor}").`,
          );
        }
        const parent = path.dirname(ancestor);
        if (parent === ancestor) {
          break;
        }
        ancestor = parent;
        continue;
      }
      throw error;
    }
    if (!info.isDirectory()) {
      throw new Error(
        `Worker gateway dbPath parent is not a directory: "${rawPath}" (ancestor "${ancestor}").`,
      );
    }
    assertWorkerGatewayDbPathWritable(ancestor, rawPath, 'parent', resolved);
    break;
  }
  return returnPath;
}

const BUNDLED_DEFAULT_SUPPRESSOR_ENV_KEYS = [
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.entry,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.publicHost,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerHost,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.proxyHost,
] as const;

function hasBundledWorkerGatewayDefaultSuppressor(
  env: NodeJS.ProcessEnv,
): boolean {
  return (
    !readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]) &&
    BUNDLED_DEFAULT_SUPPRESSOR_ENV_KEYS.some((key) =>
      Boolean(readTrimmed(env[key])),
    )
  );
}

const MAX_PAIRING_OWNERSHIP_RESPONSE_BYTES = 1024 * 1024;

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Worker gateway node lookup response exceeded limit.');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('Worker gateway node lookup response exceeded limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function ownsBundledGatewayPairing(
  params: {
    publicUrl: string;
    managementToken: string;
    tenantId: string;
    actorId: string;
  },
  nodeId: string,
): Promise<boolean> {
  const response = await fetch(
    `${params.publicUrl}/v1/personal-workers/nodes?includeRevoked=true`,
    {
      headers: {
        'X-Qwen-Management-Token': params.managementToken,
        'X-Qwen-Tenant-Id': params.tenantId,
        'X-Qwen-Actor-Id': params.actorId,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    },
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Worker gateway node lookup failed (${response.status}).`);
  }
  const text = await readBoundedResponseText(
    response,
    MAX_PAIRING_OWNERSHIP_RESPONSE_BYTES,
  );
  const body = JSON.parse(text) as {
    nodes?: Array<{ nodeId?: unknown }>;
  };
  if (!Array.isArray(body?.nodes)) {
    throw new Error('Invalid worker gateway node lookup response.');
  }
  return body.nodes.some((node) => node?.nodeId === nodeId);
}

export function inspectManagedLocalDataDirectoryPreflight(
  directory: string,
): 'symlink' | 'not_directory' | 'invalid' | undefined {
  if (!directory) return undefined;
  if (directory.includes('\0')) return 'invalid';
  let cursor = path.resolve(directory);
  let leaf = true;
  for (;;) {
    try {
      const stat = lstatSync(cursor, { throwIfNoEntry: false });
      if (stat) {
        if (stat.isSymbolicLink()) {
          if (leaf) return 'symlink';
          try {
            const target = statSync(cursor);
            return target.isDirectory() ? undefined : 'not_directory';
          } catch {
            return 'not_directory';
          }
        }
        return stat.isDirectory() ? undefined : 'not_directory';
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
    leaf = false;
  }
}

export function scrubFileSourcedWorkerGatewayEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    const normalized = key.replace(/\./g, '_').toUpperCase();
    if (
      (normalized === 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY' ||
        normalized.startsWith('QWEN_MANAGED_LOCAL_WORKER_GATEWAY_')) &&
      isDelegationFileSourced(key)
    ) {
      delete env[key];
    }
  }
}

export function describeDisabledDefaultWorkerGatewayNotice(
  config: ManagedLocalWorkerGatewayConfig,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (config.mode !== 'disabled') return undefined;
  if (config.defaultUnavailable === 'sqlite') {
    return 'qwen serve --managed: built-in Worker Gateway is disabled because this runtime lacks node:sqlite (Node.js >= 22.13). Set QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true to require it.';
  }
  if (config.defaultUnavailable === 'probe') {
    return 'qwen serve --managed: built-in Worker Gateway is disabled because the node:sqlite probe could not run (spawn failure or signal), not because SQLite is known to be missing. Set QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true to require it.';
  }
  if (config.defaultUnavailable === 'entry') {
    return 'qwen serve --managed: built-in Worker Gateway is disabled because the bundled worker-gateway entry was not found. Build the workspace or set QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true to require it.';
  }
  if (hasBundledWorkerGatewayDefaultSuppressor(env)) {
    return 'qwen serve --managed: built-in Worker Gateway is disabled because custom entry or bind host settings require explicit QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true.';
  }
  return undefined;
}

/**
 * Only personal Managed Local launches opt into the bundled default. Validate
 * the entry and SQLite path relative to the gateway child's working directory.
 */
export function resolveManagedLocalWorkerGatewayConfig(
  input: ManagedLocalWorkerGatewayInput = {},
  env: NodeJS.ProcessEnv = {},
  cwd: string = process.cwd(),
): ManagedLocalWorkerGatewayConfig {
  const envUrl = readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url]);
  const explicitUrl = readTrimmed(input.url);
  const resolvedUrl = explicitUrl ?? envUrl;

  const enabled =
    input.enabled ??
    parseBooleanFlag(
      env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled],
      MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled,
    );
  const externalShell =
    input.externalShell ??
    parseBooleanFlag(
      env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell],
      MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell,
    ) ??
    false;

  if (enabled === false) {
    if (externalShell) {
      throw new Error(
        `External workspace Shell (${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell}=true) requires the worker gateway to be enabled (set ${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled}=true or ${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url}).`,
      );
    }
    return { mode: 'disabled', enabled: false };
  }

  const providerId =
    readTrimmed(input.providerId) ??
    readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerId]) ??
    'worker-gateway';
  const healthPath = normalizeHealthPath(input.healthPath);
  const managementToken =
    readTrimmed(input.managementToken) ??
    readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.managementToken]);

  if (resolvedUrl !== undefined) {
    const publicUrl = validateManagedLocalWorkerGatewayUrl(
      resolvedUrl,
      'worker gateway URL',
    );
    const rawProviderUrl =
      readTrimmed(input.providerUrl) ??
      readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerUrl]);
    const rawProxyOrigin =
      readTrimmed(input.proxyOrigin) ??
      readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.proxyOrigin]);
    const providerToken =
      readTrimmed(input.providerToken) ??
      readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerToken]);
    if (externalShell && (!rawProviderUrl || !providerToken)) {
      throw new Error(
        `External workspace Shell (${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell}=true) in external worker gateway mode requires both ${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerUrl} and ${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerToken}.`,
      );
    }
    return {
      mode: 'external',
      enabled: true,
      ...(externalShell ? { externalShell: true } : {}),
      publicUrl,
      ...(managementToken &&
      (publicUrl.startsWith('https://') ||
        isLoopbackGatewayHost(new URL(publicUrl).hostname))
        ? { managementToken }
        : {}),
      managementTokenExplicit: Boolean(managementToken),
      ...(rawProviderUrl
        ? {
            providerUrl: validateManagedLocalWorkerGatewayUrl(
              rawProviderUrl,
              'worker gateway provider URL',
            ),
          }
        : {}),
      ...(rawProxyOrigin
        ? {
            proxyOrigin: validateStrictOriginUrl(
              rawProxyOrigin,
              'worker gateway proxy origin',
            ),
          }
        : {}),
      ...(providerToken
        ? {
            providerToken: rawProviderUrl
              ? validateProviderToken(providerToken)
              : providerToken,
          }
        : {}),
      providerId,
      healthPath,
    };
  }

  // Implicit default only starts the bundled loopback gateway so ambient
  // custom entry paths or non-loopback bind hosts still require explicit opt-in.
  const useBundledDefault =
    input.defaultEnabled &&
    !input.entryPath &&
    !input.command &&
    !input.args &&
    !input.publicHost &&
    !input.providerHost &&
    !input.proxyHost &&
    !BUNDLED_DEFAULT_SUPPRESSOR_ENV_KEYS.some((key) => readTrimmed(env[key]));
  if (enabled !== true && !useBundledDefault) {
    if (externalShell) {
      throw new Error(
        `External workspace Shell (${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell}=true) requires the worker gateway to be enabled (set ${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled}=true or ${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url}).`,
      );
    }
    return { mode: 'disabled', enabled: false };
  }

  if (healthPath !== DEFAULT_WORKER_GATEWAY_HEALTH_PATH) {
    throw new Error(
      `Worker gateway spawn mode only supports healthPath "${DEFAULT_WORKER_GATEWAY_HEALTH_PATH}"; custom healthPath is only supported for external gateways.`,
    );
  }

  // Only implicit startup defers missing ports to the locked instance state.
  const allocatePorts = enabled === undefined && useBundledDefault;
  const publicHost = normalizeHost(
    input.publicHost,
    env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.publicHost],
    'worker gateway publicHost',
  );
  const publicPort = parsePort(
    input.publicPort,
    env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.publicPort],
    allocatePorts
      ? (input.defaultPorts?.publicPort ?? 0)
      : DEFAULT_WORKER_GATEWAY_PUBLIC_PORT,
    'worker gateway publicPort',
  );
  const providerHost = normalizeHost(
    input.providerHost,
    env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerHost],
    'worker gateway providerHost',
  );
  const providerPort = parsePort(
    input.providerPort,
    env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerPort],
    allocatePorts
      ? (input.defaultPorts?.providerPort ?? 0)
      : DEFAULT_WORKER_GATEWAY_PROVIDER_PORT,
    'worker gateway providerPort',
  );
  const proxyHost = normalizeHost(
    input.proxyHost,
    env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.proxyHost],
    'worker gateway proxyHost',
  );
  const proxyPort = parsePort(
    input.proxyPort,
    env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.proxyPort],
    allocatePorts
      ? (input.defaultPorts?.proxyPort ?? 0)
      : DEFAULT_WORKER_GATEWAY_PROXY_PORT,
    'worker gateway proxyPort',
  );

  if (
    bindAddressesCollide(publicHost, publicPort, providerHost, providerPort)
  ) {
    throw new Error(
      `Worker gateway publicPort (${publicPort}) conflicts with providerPort (${providerPort}).`,
    );
  }
  if (bindAddressesCollide(publicHost, publicPort, proxyHost, proxyPort)) {
    throw new Error(
      `Worker gateway publicPort (${publicPort}) conflicts with proxyPort (${proxyPort}).`,
    );
  }
  if (bindAddressesCollide(providerHost, providerPort, proxyHost, proxyPort)) {
    throw new Error(
      `Worker gateway providerPort (${providerPort}) conflicts with proxyPort (${proxyPort}).`,
    );
  }

  const publicUrl = formatOrigin(
    publicHost,
    publicPort,
    'worker gateway public URL',
  );
  const providerUrl = formatOrigin(
    providerHost,
    providerPort,
    'worker gateway provider URL',
  );
  const rawProxyOrigin =
    readTrimmed(input.proxyOrigin) ??
    readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.proxyOrigin]);
  const proxyOrigin =
    rawProxyOrigin !== undefined
      ? validateStrictOriginUrl(rawProxyOrigin, 'worker gateway proxy origin')
      : formatOrigin(proxyHost, proxyPort, 'worker gateway proxy origin');

  const entryPath =
    readTrimmed(input.entryPath) ??
    readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.entry]) ??
    (input.command === undefined && input.args === undefined
      ? resolveDefaultManagedWorkerGatewayEntry()
      : undefined);
  const command =
    readTrimmed(input.command) ??
    getJsInterpreterCommand(import.meta.url).command;
  const args =
    input.args !== undefined
      ? [...input.args]
      : entryPath !== undefined
        ? [entryPath]
        : [];
  if (input.command === undefined && args.length === 0) {
    // An implicit bundled default must never stop `serve --managed` from
    // starting on a checkout or install without the gateway bundle, unless
    // externalShell explicitly requires the gateway.
    if (useBundledDefault && enabled !== true && !externalShell) {
      return { mode: 'disabled', enabled: false, defaultUnavailable: 'entry' };
    }
    throw new Error(
      `Spawn mode requires entryPath, command/args, or ${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.entry} pointing to worker-gateway CLI.`,
    );
  }
  if (input.args === undefined && entryPath !== undefined) {
    validateEntryFile(entryPath, cwd);
  }

  const rawDbPath =
    readTrimmed(input.dbPath) ??
    readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.dbPath]) ??
    (input.dataDirectory
      ? path.join(input.dataDirectory, 'worker-gateway', 'worker-gateway.db')
      : 'worker-gateway.db');
  const dbPath = resolveWorkerGatewayDbPath(rawDbPath, cwd);

  const providerToken = validateProviderToken(
    readTrimmed(input.providerToken) ??
      readTrimmed(env[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerToken]) ??
      `wg_prov_${randomBytes(24).toString('hex')}`,
  );
  if (!isLoopbackGatewayHost(publicHost) && !managementToken) {
    throw new Error(
      `Worker gateway managementToken (${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.managementToken}) is required when publicHost "${publicHost}" is not a loopback address.`,
    );
  }
  const officialEntry = isOfficialWorkerGatewayCommand(command, args);
  if (officialEntry) {
    try {
      assertWorkerGatewaySqliteSupport(command);
    } catch (error) {
      // Node 22.0-22.12 and locked-down runtimes cannot run the bundled
      // gateway; keep the daemon usable instead of failing every startup,
      // unless externalShell explicitly requires the gateway.
      if (useBundledDefault && enabled !== true && !externalShell) {
        return {
          mode: 'disabled',
          enabled: false,
          defaultUnavailable:
            error instanceof WorkerGatewaySqliteProbeError &&
            error.kind === 'absent'
              ? 'sqlite'
              : 'probe',
        };
      }
      throw error;
    }
  }
  const effectiveManagementToken =
    managementToken ??
    (officialEntry && isLoopbackGatewayBinding(publicHost, publicUrl)
      ? `wg_mgmt_${randomBytes(24).toString('hex')}`
      : undefined);

  const keys = MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS;
  const minClientVersion =
    readTrimmed(input.minClientVersion) ??
    readTrimmed(env[keys.minClientVersion]);
  if (minClientVersion) {
    const core = /^v?(\d+\.\d+(?:\.\d+)?)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/i.exec(
      minClientVersion,
    )?.[1];
    if (
      !core ||
      !core.split('.').every((part) => Number.isSafeInteger(Number(part)))
    ) {
      throw new Error(
        `Invalid client version for ${keys.minClientVersion}: "${minClientVersion}".`,
      );
    }
  }

  return {
    mode: 'spawn',
    enabled: true,
    ...(externalShell ? { externalShell: true } : {}),
    allowAnonymousDevicePairing:
      input.allowAnonymousDevicePairing ??
      parseBooleanFlag(
        env[keys.allowAnonymousDevicePairing],
        keys.allowAnonymousDevicePairing,
      ),
    minProtocolVersion: optionalPositiveInteger(
      input.minProtocolVersion,
      env,
      keys.minProtocolVersion,
    ),
    minClientVersion,
    maxPayloadBytes: optionalPositiveInteger(
      input.maxPayloadBytes,
      env,
      keys.maxPayloadBytes,
      MAX_MANAGED_WORKER_GATEWAY_PAYLOAD_BYTES,
    ),
    command,
    args,
    publicHost,
    publicPort,
    providerHost,
    providerPort,
    proxyHost,
    proxyPort,
    publicUrl,
    providerUrl,
    proxyOrigin,
    providerToken,
    ...(effectiveManagementToken
      ? { managementToken: effectiveManagementToken }
      : {}),
    managementTokenExplicit: Boolean(managementToken),
    providerId,
    dbPath,
    healthPath,
    ...(readTrimmed(input.javaApiUrl)
      ? { javaApiUrl: validateManagedLocalWorkerGatewayUrl(input.javaApiUrl!) }
      : {}),
    ...(readTrimmed(input.javaOperatorToken)
      ? { javaOperatorToken: readTrimmed(input.javaOperatorToken) }
      : {}),
    ...(readTrimmed(input.javaOperatorHeader)
      ? { javaOperatorHeader: readTrimmed(input.javaOperatorHeader) }
      : {}),
  };
}

function isServeWorkspaceBundleDir(dir: string): boolean {
  const leaf = path.basename(dir);
  return (
    (leaf === 'src' || leaf === 'dist') &&
    path.basename(path.dirname(dir)) === 'serve' &&
    path.basename(path.dirname(path.dirname(dir))) === 'packages'
  );
}

function resolveCanonicalGatewayCandidate(
  anchorDir: string,
  ...relativeSegments: string[]
): string | undefined {
  try {
    const realAnchor = realpathSync(anchorDir);
    const expected = path.join(realAnchor, ...relativeSegments);
    return realpathSync(expected) === expected && statSync(expected).isFile()
      ? expected
      : undefined;
  } catch {
    return undefined;
  }
}

function trustedManagedWorkerGatewayEntries(): string[] {
  // ENTRY can point to any script. Anchor trust to this installation, never cwd.
  const dir = resolveBundleDir(import.meta.url);
  if (isServeWorkspaceBundleDir(dir)) {
    const repoRoot = path.resolve(dir, '../../..');
    const candidates = [
      resolveCanonicalGatewayCandidate(
        repoRoot,
        'packages',
        'worker-gateway',
        'dist',
        'cli.js',
      ),
      resolveCanonicalGatewayCandidate(
        repoRoot,
        'dist',
        'worker-gateway',
        'cli.js',
      ),
    ];
    return candidates.filter((entry): entry is string => entry !== undefined);
  }
  const bundled = resolveCanonicalGatewayCandidate(
    dir,
    'worker-gateway',
    'cli.js',
  );
  return bundled ? [bundled] : [];
}

export function resolveDefaultManagedWorkerGatewayEntry(): string | undefined {
  return trustedManagedWorkerGatewayEntries()[0];
}

function isOfficialWorkerGatewayCommand(
  command: string,
  args: readonly string[],
): boolean {
  if (
    command !== getJsInterpreterCommand(import.meta.url).command ||
    args.length !== 1
  ) {
    return false;
  }
  const rawArg = args[0];
  const resolvedArg = path.resolve(rawArg);
  const normalizedArg =
    process.platform === 'win32' ? rawArg.replaceAll('/', '\\') : rawArg;
  if (normalizedArg !== resolvedArg) {
    return false;
  }
  try {
    if (realpathSync(rawArg) !== resolvedArg) {
      return false;
    }
  } catch {
    return false;
  }
  return trustedManagedWorkerGatewayEntries().includes(resolvedArg);
}

let verifiedSqliteInterpreter: string | undefined;
// A failure is memoized too: the implicit default resolves twice per startup,
// and a transient first failure followed by a success would leave the port
// allocation skipped while the second resolve asks for spawn ports.
let failedSqliteProbe:
  | {
      command: string;
      kind: 'absent' | 'probe';
      message: string;
      cause?: unknown;
    }
  | undefined;

export class WorkerGatewaySqliteProbeError extends Error {
  constructor(
    readonly kind: 'absent' | 'probe',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'WorkerGatewaySqliteProbeError';
  }
}

/** Test-only: the memo is process-global and would hide later probe results. */
export function resetWorkerGatewaySqliteProbeForTesting(): void {
  verifiedSqliteInterpreter = undefined;
  failedSqliteProbe = undefined;
}

function assertWorkerGatewaySqliteSupport(command: string): void {
  // Startup and restart resolve the same config repeatedly. The child may use
  // a different interpreter or run without the parent's experimental flags.
  if (verifiedSqliteInterpreter === command) return;
  if (failedSqliteProbe?.command === command) {
    throw new WorkerGatewaySqliteProbeError(
      failedSqliteProbe.kind,
      failedSqliteProbe.message,
      failedSqliteProbe.cause === undefined
        ? undefined
        : { cause: failedSqliteProbe.cause },
    );
  }
  const fail = (
    kind: 'absent' | 'probe',
    message: string,
    cause?: unknown,
  ): never => {
    failedSqliteProbe = { command, kind, message, cause };
    throw new WorkerGatewaySqliteProbeError(
      kind,
      message,
      cause === undefined ? undefined : { cause },
    );
  };
  const result = spawnSync(
    command,
    ['--input-type=module', '-e', "import { DatabaseSync } from 'node:sqlite'"],
    { env: {}, stdio: 'ignore', timeout: 5_000 },
  );
  if (result.error) {
    fail(
      'probe',
      `Could not run the node:sqlite probe: ${result.error.message}`,
      result.error,
    );
  }
  if (result.status === null) {
    fail(
      'probe',
      `The node:sqlite probe was terminated by ${result.signal ?? 'a signal'}.`,
    );
  }
  if (result.status !== 0) {
    fail(
      'absent',
      'The bundled worker gateway requires node:sqlite. Use Node.js 22.13 or newer with SQLite enabled.',
    );
  }
  verifiedSqliteInterpreter = command;
}

function isLoopbackGatewayBinding(
  publicHost: string,
  publicUrl: string,
): boolean {
  return (
    isLoopbackGatewayHost(publicHost) &&
    isLoopbackGatewayHost(new URL(publicUrl).hostname)
  );
}

export function isManagedWorkerGatewayEntry(
  config: ManagedLocalWorkerGatewaySpawnConfig,
): boolean {
  return (
    isLoopbackGatewayBinding(config.publicHost, config.publicUrl) &&
    isOfficialWorkerGatewayCommand(config.command, config.args)
  );
}

export function assertWorkerGatewaySpawnPortsAvailable(
  config: Pick<
    ManagedLocalWorkerGatewaySpawnConfig,
    'publicPort' | 'providerPort' | 'proxyPort'
  >,
  reservedPorts: ReadonlyMap<number, string>,
): void {
  for (const [label, port] of [
    ['publicPort', config.publicPort],
    ['providerPort', config.providerPort],
    ['proxyPort', config.proxyPort],
  ] as const) {
    if (port === 0) continue;
    const conflict = reservedPorts.get(port);
    if (conflict) {
      throw new Error(
        `Worker gateway ${label} (${port}) conflicts with ${conflict} ${port}.`,
      );
    }
  }
}

export function buildManagedLocalWorkerGatewaySpawnEnv(
  config: ManagedLocalWorkerGatewaySpawnConfig,
  baseEnv: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  if (!config.publicPort || !config.providerPort || !config.proxyPort) {
    throw new Error('Worker gateway ports have not been allocated.');
  }
  const sanitizedBaseEnv = Object.fromEntries(
    Object.entries(baseEnv).filter(
      ([name]) =>
        !name.replace(/[.-]/g, '_').toUpperCase().startsWith('WORKER_GATEWAY_'),
    ),
  );
  return {
    ...sanitizedBaseEnv,
    WORKER_GATEWAY_PROVIDER_TOKEN: config.providerToken,
    WORKER_GATEWAY_PROVIDER_ID: config.providerId,
    WORKER_GATEWAY_DB_PATH: config.dbPath,
    WORKER_GATEWAY_PUBLIC_HOST: config.publicHost,
    WORKER_GATEWAY_PUBLIC_PORT: String(config.publicPort),
    WORKER_GATEWAY_PROVIDER_HOST: config.providerHost,
    WORKER_GATEWAY_PROVIDER_PORT: String(config.providerPort),
    WORKER_GATEWAY_PROXY_HOST: config.proxyHost,
    WORKER_GATEWAY_PROXY_PORT: String(config.proxyPort),
    WORKER_GATEWAY_PROXY_PUBLIC_ORIGIN: config.proxyOrigin,
    ...(config.allowAnonymousDevicePairing !== undefined
      ? {
          WORKER_GATEWAY_ALLOW_ANONYMOUS_PAIRING: String(
            config.allowAnonymousDevicePairing,
          ),
        }
      : {}),
    ...(config.minProtocolVersion !== undefined
      ? {
          WORKER_GATEWAY_MIN_PROTOCOL_VERSION: String(
            config.minProtocolVersion,
          ),
        }
      : {}),
    ...(config.minClientVersion
      ? { WORKER_GATEWAY_MIN_CLIENT_VERSION: config.minClientVersion }
      : {}),
    ...(config.maxPayloadBytes !== undefined
      ? { WORKER_GATEWAY_MAX_PAYLOAD_BYTES: String(config.maxPayloadBytes) }
      : {}),
    ...(config.managementToken
      ? { WORKER_GATEWAY_MANAGEMENT_TOKEN: config.managementToken }
      : {}),
    ...(config.javaApiUrl
      ? { WORKER_GATEWAY_JAVA_API_URL: config.javaApiUrl }
      : {}),
    ...(config.javaOperatorToken
      ? { WORKER_GATEWAY_JAVA_OPERATOR_TOKEN: config.javaOperatorToken }
      : {}),
    ...(config.javaOperatorHeader
      ? { WORKER_GATEWAY_JAVA_OPERATOR_HEADER: config.javaOperatorHeader }
      : {}),
  };
}

export function buildManagedLocalWorkerGatewayJavaEnv(
  handle: Pick<
    ManagedLocalWorkerGatewayHandle,
    'enabled' | 'publicUrl' | 'providerUrl' | 'proxyOrigin' | 'config'
  >,
  options?: {
    readonly approvalMode?: string;
    readonly publicationServiceBaseUrl?: string;
  },
): Record<string, string> {
  if (!handle.enabled || handle.config.mode === 'disabled') {
    return {};
  }
  const hasProviderEndpoint = Boolean(handle.providerUrl);
  const hasProviderToken = Boolean(handle.config.providerToken?.trim());
  const hasProviderId = Boolean(handle.config.providerId?.trim());
  const externalProviderReady =
    hasProviderEndpoint && hasProviderToken && hasProviderId;
  let externalShellEnv: Record<string, string> = {};
  if (handle.config.externalShell === true) {
    if (!externalProviderReady) {
      throw new Error(
        `External workspace Shell (${MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell}=true) requires configured external workspace files (provider URL, token, and provider ID).`,
      );
    }
    externalShellEnv = buildManagedLocalExternalShellJavaEnv({
      approvalMode: options?.approvalMode,
      publicationServiceBaseUrl: options?.publicationServiceBaseUrl,
      validateOrigin: validateStrictOriginUrl,
      isLoopbackHost: isLoopbackGatewayHost,
    });
  }
  return {
    ...(handle.publicUrl
      ? { QWEN_MANAGED_WORKER_GATEWAY_PUBLIC_URL: handle.publicUrl }
      : {}),
    ...(handle.providerUrl
      ? {
          QWEN_MANAGED_WORKER_GATEWAY_PROVIDER_URL: handle.providerUrl,
          QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_URL: handle.providerUrl,
        }
      : {}),
    ...(handle.proxyOrigin
      ? { QWEN_MANAGED_WORKER_GATEWAY_PROXY_ORIGIN: handle.proxyOrigin }
      : {}),
    ...(handle.config.providerToken
      ? {
          QWEN_MANAGED_WORKER_GATEWAY_PROVIDER_TOKEN:
            handle.config.providerToken,
          ...(hasProviderEndpoint
            ? {
                QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_TOKEN:
                  handle.config.providerToken,
              }
            : {}),
        }
      : {}),
    QWEN_MANAGED_WORKER_GATEWAY_PROVIDER_ID: handle.config.providerId,
    ...(hasProviderEndpoint
      ? {
          QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_ID:
            handle.config.providerId,
        }
      : {}),
    ...(externalProviderReady
      ? {
          QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED: 'true',
          QWEN_MANAGED_AGENT_EXTERNAL_OWNER_RECOVERY_ENABLED: 'true',
        }
      : {}),
    ...externalShellEnv,
  };
}

async function readBoundedHealthText(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const body = response.body;
  if (!body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return {
        ok: false,
        error: `Health check response exceeded ${maxBytes} byte limit.`,
      };
    }
    return { ok: true, text };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          error: `Health check response exceeded ${maxBytes} byte limit.`,
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

export async function probeWorkerGatewayHealth(
  baseUrl: string,
  options: {
    readonly healthPath?: string;
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
  } = {},
): Promise<WorkerGatewayHealthResult> {
  const healthPath = normalizeHealthPath(options.healthPath);
  const url = `${baseUrl.replace(/\/+$/, '')}${healthPath}`;
  const timeoutMs = Math.max(
    1,
    Math.floor(options.timeoutMs ?? DEFAULT_WORKER_GATEWAY_HEALTH_TIMEOUT_MS),
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-store',
      },
      signal,
    });
    const bounded = await readBoundedHealthText(
      response,
      MAX_WORKER_GATEWAY_HEALTH_BODY_BYTES,
    );
    const latencyMs = Date.now() - startedAt;
    if (!bounded.ok) {
      return {
        ok: false,
        url,
        status: response.status,
        latencyMs,
        error: bounded.error,
      };
    }
    const text = bounded.text;
    let body: Record<string, unknown> | undefined;
    if (text.trim().length > 0) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        // Non-JSON 2xx healthz responses are still accepted.
      }
    }
    if (!response.ok) {
      return {
        ok: false,
        url,
        status: response.status,
        latencyMs,
        ...(body ? { body } : {}),
        error: `Health check failed with HTTP ${response.status}.`,
      };
    }
    if (body && body['ok'] === false) {
      return {
        ok: false,
        url,
        status: response.status,
        latencyMs,
        body,
        error: 'Worker gateway reported ok=false.',
      };
    }
    return {
      ok: true,
      url,
      status: response.status,
      latencyMs,
      ...(body ? { body } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      url,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const WORKER_GATEWAY_LISTENING_LINE_RE =
  /\[worker-gateway\]\s+listening\s+public=(\S+)\s+provider=(\S+)\s+proxy=(\S+)/;

function normalizeOriginUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    let host = parsed.hostname;
    if (host === '0.0.0.0' || host === '::' || host === '[::]') {
      host = '127.0.0.1';
    }
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    return `${parsed.protocol}//${host}:${port}`;
  } catch {
    return null;
  }
}

function isWorkerGatewayListeningLine(
  line: string,
  config: ManagedLocalWorkerGatewaySpawnConfig,
): boolean {
  const match = WORKER_GATEWAY_LISTENING_LINE_RE.exec(line);
  if (!match) return false;
  const publicOrigin = normalizeOriginUrl(match[1]!);
  const providerOrigin = normalizeOriginUrl(match[2]!);
  const proxyOrigin = normalizeOriginUrl(match[3]!);
  const expectedPublicOrigin = normalizeOriginUrl(config.publicUrl);
  const expectedProviderOrigin = normalizeOriginUrl(config.providerUrl);
  const expectedProxyOrigin = normalizeOriginUrl(config.proxyOrigin);
  return (
    publicOrigin !== null &&
    providerOrigin !== null &&
    proxyOrigin !== null &&
    publicOrigin === expectedPublicOrigin &&
    providerOrigin === expectedProviderOrigin &&
    proxyOrigin === expectedProxyOrigin
  );
}

async function waitForStartupPhase<T>(
  promise: Promise<T>,
  deadline: number,
  timeoutMessage: string | (() => string),
): Promise<T> {
  const remaining = Math.max(1, deadline - Date.now());
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                typeof timeoutMessage === 'function'
                  ? timeoutMessage()
                  : timeoutMessage,
              ),
            ),
          remaining,
        );
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function startManagedLocalWorkerGateway(
  config: ManagedLocalWorkerGatewayConfig,
  options: StartManagedLocalWorkerGatewayOptions = {},
): Promise<ManagedLocalWorkerGatewayHandle> {
  if (
    config.mode === 'spawn' &&
    (!config.publicPort || !config.providerPort || !config.proxyPort)
  ) {
    throw new Error('Worker gateway ports have not been allocated.');
  }
  if (config.mode === 'disabled') {
    return {
      enabled: false,
      mode: 'disabled',
      config,
      isProcessAlive: () => false,
      probeHealth: async () => ({
        ok: false,
        url: '',
        latencyMs: 0,
        error: 'Worker gateway is disabled.',
      }),
      getStatus: () => ({
        enabled: false,
        mode: 'disabled',
        healthy: false,
      }),
      stop: async () => {},
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const waitForReady = options.waitForReady ?? true;
  const readyTimeoutMs =
    options.readyTimeoutMs ?? DEFAULT_WORKER_GATEWAY_READY_TIMEOUT_MS;
  const healthTimeoutMs =
    options.healthTimeoutMs ?? DEFAULT_WORKER_GATEWAY_HEALTH_TIMEOUT_MS;
  const pollIntervalMs =
    options.pollIntervalMs ?? DEFAULT_WORKER_GATEWAY_POLL_INTERVAL_MS;

  if (config.mode === 'external') {
    if (options.signal?.aborted) {
      throw new Error(
        `External worker gateway (${config.publicUrl}) startup aborted.`,
      );
    }
    let healthy = false;
    const probeHealth = async (): Promise<WorkerGatewayHealthResult> => {
      const result = await probeWorkerGatewayHealth(config.publicUrl, {
        healthPath: config.healthPath,
        timeoutMs: healthTimeoutMs,
        fetchImpl,
      });
      healthy = result.ok;
      return result;
    };
    if (waitForReady) {
      await waitForHealthReady({
        label: `External worker gateway (${config.publicUrl})`,
        probe: (remainingMs) =>
          probeWorkerGatewayHealth(config.publicUrl, {
            healthPath: config.healthPath,
            timeoutMs: Math.min(healthTimeoutMs, remainingMs),
            fetchImpl,
            signal: options.signal,
          }),
        readyTimeoutMs,
        pollIntervalMs,
        signal: options.signal,
      });
      healthy = true;
    }
    return {
      enabled: true,
      mode: 'external',
      config,
      publicUrl: config.publicUrl,
      providerUrl: config.providerUrl,
      proxyOrigin: config.proxyOrigin,
      isProcessAlive: () => true,
      probeHealth,
      getStatus: () => ({
        enabled: true,
        mode: 'external',
        healthy,
        externalShellEnabled: config.externalShell === true,
        publicUrl: config.publicUrl,
        ...(config.providerUrl ? { providerUrl: config.providerUrl } : {}),
        ...(config.proxyOrigin ? { proxyOrigin: config.proxyOrigin } : {}),
      }),
      stop: async () => {},
    };
  }

  if (options.signal?.aborted) {
    throw new Error(`Worker gateway (${config.publicUrl}) startup aborted.`);
  }

  const spawnImpl = options.spawnImpl ?? spawn;
  const stopGraceMs =
    options.stopGraceMs ?? DEFAULT_WORKER_GATEWAY_STOP_GRACE_MS;
  if (config.dbPath !== ':memory:' && !config.dbPath.startsWith('file:')) {
    mkdirSync(path.dirname(config.dbPath), { recursive: true, mode: 0o700 });
  }
  const childEnv = buildManagedLocalWorkerGatewaySpawnEnv(
    config,
    options.baseEnv,
  );
  // Keep the bundled proxy available for the launcher's shutdown drain.
  const managed = isManagedWorkerGatewayEntry(config);
  const child = spawnImpl(config.command, [...config.args], {
    cwd: options.cwd,
    env: childEnv,
    detached: managed && process.platform !== 'win32',
    stdio: managed
      ? ['ignore', 'pipe', 'pipe', 'ipc']
      : ['ignore', 'pipe', 'pipe'],
  });

  let stderrTail = '';
  let stdoutBuffer = '';
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | undefined;
  let stopping = false;
  let healthy = false;
  let stopPromise: Promise<void> | undefined;
  let listeningConfirmed = false;
  let resolveListening: (() => void) | undefined;
  const listeningPromise = new Promise<void>((resolve) => {
    resolveListening = resolve;
  });
  let startupActive = true;
  let startupFailureSent = false;
  let triggerStartupFailure: ((error: Error) => void) | undefined;
  const startupFailure = new Promise<never>((_, reject) => {
    triggerStartupFailure = (error: Error) => {
      if (startupFailureSent) return;
      startupFailureSent = true;
      reject(error);
    };
  });
  // Prevent an unhandled rejection if the child exits after startup completes
  // while the race promise still exists.
  startupFailure.catch(() => {});

  const appendTail = (chunk: string): void => {
    stderrTail += chunk;
    if (stderrTail.length > MAX_DIAGNOSTIC_TAIL_CHARS) {
      stderrTail = stderrTail.slice(-MAX_DIAGNOSTIC_TAIL_CHARS);
    }
  };

  const describeTimeoutError = (message: string): string => {
    const tail = stderrTail.trim();
    return tail ? `${message} ${tail}` : message;
  };

  const exitDiagnostic = (): Error => {
    if (spawnError) {
      return new Error(`Worker gateway failed to spawn: ${spawnError.message}`);
    }
    const reason =
      exitSignal !== null
        ? `signal ${exitSignal}`
        : `exit code ${exitCode ?? 'unknown'}`;
    const tail = stderrTail.trim();
    return new Error(
      tail
        ? `Worker gateway exited prematurely (${reason}): ${tail}`
        : `Worker gateway exited prematurely (${reason}).`,
    );
  };

  const failStartupIfActive = (): void => {
    if (!startupActive) return;
    if (spawnError || exited) {
      triggerStartupFailure?.(exitDiagnostic());
    }
  };

  child.stdout?.on('data', (buf: Buffer | string) => {
    const text = typeof buf === 'string' ? buf : buf.toString('utf8');
    options.onOutput?.('stdout', text);
    if (listeningConfirmed) {
      return;
    }
    stdoutBuffer += text;
    let newlineIndex = stdoutBuffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '');
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (isWorkerGatewayListeningLine(line, config)) {
        listeningConfirmed = true;
        resolveListening?.();
        stdoutBuffer = '';
        return;
      }
      newlineIndex = stdoutBuffer.indexOf('\n');
    }
    if (
      isWorkerGatewayListeningLine(stdoutBuffer, config) ||
      isWorkerGatewayListeningLine(stdoutBuffer.trimEnd(), config)
    ) {
      listeningConfirmed = true;
      resolveListening?.();
      stdoutBuffer = '';
      return;
    }
    if (stdoutBuffer.length > 16_384) {
      stdoutBuffer = stdoutBuffer.slice(-4_096);
    }
  });
  child.stderr?.on('data', (buf: Buffer | string) => {
    const text = typeof buf === 'string' ? buf : buf.toString('utf8');
    appendTail(text);
    options.onOutput?.('stderr', text);
  });

  const exitPromise = new Promise<void>((resolve) => {
    child.once('error', (error: Error) => {
      spawnError = error;
      exited = true;
      healthy = false;
      failStartupIfActive();
      resolve();
    });
    let unexpectedExitNotified = false;
    const notifyUnexpectedExit = () => {
      if (unexpectedExitNotified || spawnError || stopping) return;
      unexpectedExitNotified = true;
      options.onUnexpectedExit?.(exitCode, exitSignal);
    };
    child.once('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      healthy = false;
      notifyUnexpectedExit();
      resolve();
    });
    // 'exit' can fire before the final stderr chunks are delivered; wait for
    // stdio to close so diagnostics include the child's trailing error output.
    child.once('close', (code, signal) => {
      if (!exited) {
        exited = true;
        exitCode = code;
        exitSignal = signal;
        healthy = false;
      }
      notifyUnexpectedExit();
      failStartupIfActive();
      resolve();
    });
  });

  const stop = async (): Promise<void> => {
    if (stopPromise) {
      return stopPromise;
    }
    stopping = true;
    healthy = false;
    stopPromise = stopChildProcess(
      child,
      exitPromise,
      () => exited,
      stopGraceMs,
    );
    return stopPromise;
  };

  const probeHealth = async (): Promise<WorkerGatewayHealthResult> => {
    if (exited || stopping || spawnError) {
      healthy = false;
      return {
        ok: false,
        url: `${config.publicUrl}${config.healthPath}`,
        latencyMs: 0,
        error: 'Worker gateway process has exited.',
      };
    }
    const result = await probeWorkerGatewayHealth(config.publicUrl, {
      healthPath: config.healthPath,
      timeoutMs: healthTimeoutMs,
      fetchImpl,
    });
    if (exited || stopping || spawnError) {
      healthy = false;
      return {
        ok: false,
        url: result.url,
        latencyMs: result.latencyMs,
        error: 'Worker gateway process has exited.',
      };
    }
    healthy = result.ok;
    return result;
  };

  if (waitForReady) {
    const onAbort = () => {
      triggerStartupFailure?.(
        new Error(`Worker gateway (${config.publicUrl}) startup aborted.`),
      );
    };
    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener('abort', onAbort, { once: true });
    }
    const deadline = Date.now() + readyTimeoutMs;
    try {
      if (spawnError || exited) {
        failStartupIfActive();
      }
      // Wait for this child to confirm it bound all three configured listener
      // ports before probing /healthz. A pre-existing process on the same port
      // can answer /healthz immediately (or after a delay) while the new child
      // fails with EADDRINUSE; gating on the child's own listening announcement
      // prevents treating that foreign response as readiness.
      if (!listeningConfirmed) {
        await waitForStartupPhase(
          Promise.race([listeningPromise, startupFailure]),
          deadline,
          () =>
            describeTimeoutError(
              `Worker gateway (${config.publicUrl}) did not confirm listening on its configured ports within ${readyTimeoutMs}ms.`,
            ),
        );
      }
      if (spawnError || exited) {
        throw exitDiagnostic();
      }
      if (options.signal?.aborted) {
        throw new Error(
          `Worker gateway (${config.publicUrl}) startup aborted.`,
        );
      }
      let lastError = 'not ready';
      while (true) {
        if (spawnError || exited) {
          throw exitDiagnostic();
        }
        if (options.signal?.aborted) {
          throw new Error(
            `Worker gateway (${config.publicUrl}) startup aborted.`,
          );
        }
        const remainingBeforeProbe = deadline - Date.now();
        if (remainingBeforeProbe <= 0) {
          throw new Error(
            describeTimeoutError(
              `Worker gateway (${config.publicUrl}) did not become healthy within ${readyTimeoutMs}ms: ${lastError}`,
            ),
          );
        }
        const result = await waitForStartupPhase(
          Promise.race([
            probeWorkerGatewayHealth(config.publicUrl, {
              healthPath: config.healthPath,
              timeoutMs: Math.min(healthTimeoutMs, remainingBeforeProbe),
              fetchImpl,
              signal: options.signal,
            }),
            startupFailure,
          ]),
          deadline,
          () =>
            describeTimeoutError(
              `Worker gateway (${config.publicUrl}) did not become healthy within ${readyTimeoutMs}ms: ${lastError}`,
            ),
        );
        if (result.ok) {
          // Give a pending child exit event one turn to be delivered before
          // committing to the ready state, then re-check exit and abort.
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (spawnError || exited) {
            throw exitDiagnostic();
          }
          if (options.signal?.aborted) {
            throw new Error(
              `Worker gateway (${config.publicUrl}) startup aborted.`,
            );
          }
          healthy = true;
          break;
        }
        lastError = result.error ?? `HTTP ${result.status ?? 'unknown'}`;
        if (Date.now() >= deadline) {
          throw new Error(
            describeTimeoutError(
              `Worker gateway (${config.publicUrl}) did not become healthy within ${readyTimeoutMs}ms: ${lastError}`,
            ),
          );
        }
        const remaining = Math.max(0, deadline - Date.now());
        await waitForStartupPhase(
          Promise.race([
            sleep(Math.min(pollIntervalMs, remaining), options.signal),
            startupFailure,
          ]),
          deadline,
          () =>
            describeTimeoutError(
              `Worker gateway (${config.publicUrl}) did not become healthy within ${readyTimeoutMs}ms: ${lastError}`,
            ),
        );
      }
    } catch (error) {
      await stop();
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      startupActive = false;
    }
  } else {
    startupActive = false;
  }

  return {
    enabled: true,
    mode: 'spawn',
    config,
    publicUrl: config.publicUrl,
    providerUrl: config.providerUrl,
    proxyOrigin: config.proxyOrigin,
    pid: child.pid,
    isProcessAlive: () => !exited && !stopping && !spawnError,
    probeHealth,
    getStatus: () => ({
      enabled: true,
      mode: 'spawn',
      healthy: !exited && healthy,
      externalShellEnabled: config.externalShell === true,
      publicUrl: config.publicUrl,
      providerUrl: config.providerUrl,
      proxyOrigin: config.proxyOrigin,
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
    }),
    stop,
  };
}

async function waitForHealthReady(params: {
  readonly label: string;
  readonly probe: (remainingMs: number) => Promise<WorkerGatewayHealthResult>;
  readonly readyTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const deadline = Date.now() + params.readyTimeoutMs;
  let lastError = 'not ready';

  while (true) {
    if (params.signal?.aborted) {
      throw new Error(`${params.label} startup aborted.`);
    }
    const remainingBeforeProbe = deadline - Date.now();
    if (remainingBeforeProbe <= 0) {
      throw new Error(
        `${params.label} did not become healthy within ${params.readyTimeoutMs}ms: ${lastError}`,
      );
    }
    const result = await params.probe(remainingBeforeProbe);
    if (result.ok) {
      return;
    }
    lastError = result.error ?? `HTTP ${result.status ?? 'unknown'}`;

    if (Date.now() >= deadline) {
      throw new Error(
        `${params.label} did not become healthy within ${params.readyTimeoutMs}ms: ${lastError}`,
      );
    }
    const remaining = Math.max(0, deadline - Date.now());
    await sleep(Math.min(params.pollIntervalMs, remaining), params.signal);
  }
}

async function stopChildProcess(
  child: ChildProcess,
  exitPromise: Promise<void>,
  hasExited: () => boolean,
  stopGraceMs: number,
): Promise<void> {
  if (hasExited() || child.pid === undefined) {
    await exitPromise;
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    await exitPromise;
    return;
  }
  let killTimer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) => {
        killTimer = setTimeout(() => {
          if (!hasExited()) {
            try {
              child.kill('SIGKILL');
            } catch {
              // Ignore if already exited.
            }
          }
          resolve();
        }, stopGraceMs);
        killTimer.unref();
      }),
    ]);
    await exitPromise;
  } finally {
    if (killTimer) {
      clearTimeout(killTimer);
    }
  }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
