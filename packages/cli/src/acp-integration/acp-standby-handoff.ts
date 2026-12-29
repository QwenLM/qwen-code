/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import stripJsonComments from 'strip-json-comments';
import {
  EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
} from '@qwen-code/acp-bridge/externalToolGuard';
import {
  ACP_STANDBY_BIND_MARKER,
  ACP_STANDBY_BOUND_MARKER,
  ACP_STANDBY_MAX_CONTROL_LINE_BYTES,
  ACP_STANDBY_READY_MARKER,
  isProtectedStandbyEnvKey,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
  PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV,
  type StandbyExtensionPin,
  type StandbyModelSpec,
} from '@qwen-code/acp-bridge/standbyChannelPool';
import { applyInheritedEnvProvenanceFromEnv } from '@qwen-code/settings/config/environment.js';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { resetAcpStartupProfilerForStandbyClaim } from '../utils/acp-startup-profiler.js';

const STANDBY_PRECONNECT_STALE_MS = 55_000;

export interface AcpDirectBindBootstrap {
  readonly standbyOnlyLightweightBootstrap?: true;
  readonly compiledIndexPath?: string;
  readonly extensionPins?: readonly StandbyExtensionPin[];
}

export interface AcpStandbyBindResult extends AcpDirectBindBootstrap {
  readonly privateParentCapability?: string;
  readonly conversationsRuntime: boolean;
  readonly externalToolGuard?: typeof EXTERNAL_TOOL_GUARD_REQUIRED_VALUE;
  readonly externalToolGuardProvider?: typeof EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE;
}

export interface AcpStandbyHandoffDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly argv?: readonly string[];
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly pid?: number;
  readonly preloadModules?: () => Promise<void>;
  readonly preconnectOrigin?: (
    baseUrl: string,
    proxyUrl?: string,
  ) => Promise<boolean>;
  readonly now?: () => number;
  readonly chdir?: (cwd: string) => void;
  readonly exit?: (code: number) => never;
  readonly onSignal?: (
    signal: NodeJS.Signals,
    handler: () => void,
  ) => () => void;
  readonly resetProfiler?: () => void;
}

function tokensMatchConstantTime(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  if (expectedBuf.length === 0 || expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

async function defaultPreloadModules(): Promise<void> {
  await Promise.all([
    import('../core/initializer.js'),
    import('../config/config.js'),
    import('../config/settings-cache.js'),
    import('../i18n/index.js')
      .then((mod) => {
        mod.detectSystemLanguage();
      })
      .catch(() => undefined),
    import('./acpAgent.js'),
    import('@qwen-code/qwen-code-core/extension/compiled-extension-catalog.js'),
    import('@qwen-code/qwen-code-core/utils/memoryImportProcessor.js')
      .then((mod) => {
        const tmpDir = os.tmpdir();
        return mod.processImports(
          '# prewarm\n\n```ts\nconst x = 1;\n```\n',
          tmpDir,
          undefined,
          tmpDir,
        );
      })
      .catch(() => undefined),
    import('@qwen-code/qwen-code-core/core/xml-tool-call-fallback.js'),
    import('@qwen-code/qwen-code-core/utils/runtimeFetchOptions.js').then(
      (mod) => mod.preloadRuntimeFetchModule(),
    ),
    import('@qwen-code/qwen-code-core/core/openaiContentGenerator/index.js'),
    import('@qwen-code/qwen-code-core/core/loggingContentGenerator/index.js'),
    import('../ui/themes/theme-manager.js'),
    import('@qwen-code/qwen-code-core/utils/ripgrepUtils.js')
      .then((mod) => mod.canUseRipgrep(true))
      .catch(() => undefined),
    import('@qwen-code/qwen-code-core/utils/schemaValidator.js')
      .then((mod) => {
        mod.SchemaValidator.compileStrict({ type: 'object', properties: {} });
      })
      .catch(() => undefined),
  ]);
}

async function defaultPreconnectOrigin(
  baseUrl: string,
  proxyUrl?: string,
): Promise<boolean> {
  try {
    const [fetchMod, proxyMod] = await Promise.all([
      import('@qwen-code/qwen-code-core/utils/runtimeFetchOptions.js'),
      import('@qwen-code/qwen-code-core/utils/proxyUtils.js'),
    ]);
    let normalizedProxy: string | undefined;
    if (proxyUrl) {
      try {
        normalizedProxy = proxyMod.normalizeProxyUrl(proxyUrl);
      } catch {
        // Unsupported/SOCKS proxy syntax — skip preconnect rather than failing bind.
        return false;
      }
    }
    return await fetchMod.preconnectRuntimeOrigin(baseUrl, normalizedProxy);
  } catch {
    return false;
  }
}

function parseProxyFromArgv(argv: readonly string[]): string | undefined {
  let proxy: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') break;
    if (arg.startsWith('--proxy=')) {
      const value = arg.slice('--proxy='.length).trim();
      proxy = value.length > 0 ? value : undefined;
    } else if (arg === '--proxy') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        const value = next.trim();
        proxy = value.length > 0 ? value : undefined;
        i++;
      }
    }
  }
  return proxy;
}

type ProxySettingLookup =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly value: string | undefined;
      readonly invalid?: true;
    };

function expandProxyEnvVars(
  raw: string,
  env: Readonly<NodeJS.ProcessEnv>,
): { readonly value: string; readonly unresolved: boolean } {
  let unresolved = false;
  const value = raw.replace(
    /\$(?:(\w+)|\{([^}]+)\})/g,
    (match, varName1: string | undefined, varName2: string | undefined) => {
      const varName = varName1 || varName2;
      if (!varName) {
        unresolved = true;
        return match;
      }
      const resolved = env[varName];
      if (typeof resolved === 'string') {
        return resolved;
      }
      unresolved = true;
      return match;
    },
  );
  return { value, unresolved };
}

function isValidPreconnectProxy(proxy: string): boolean {
  if (/^socks[a-z0-9]*:\/\//i.test(proxy)) return false;
  const candidate = /^https?:\/\//i.test(proxy) ? proxy : `http://${proxy}`;
  try {
    const parsed = new URL(candidate);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function readProxySettingFromFile(
  filePath: string,
  env: Readonly<NodeJS.ProcessEnv>,
): ProxySettingLookup {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(
      stripJsonComments(raw.replace(/^\uFEFF/, '')),
    );
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.prototype.hasOwnProperty.call(parsed, 'proxy')
    ) {
      const proxy = (parsed as Record<string, unknown>)['proxy'];
      if (typeof proxy === 'string') {
        const expanded = expandProxyEnvVars(proxy, env);
        if (expanded.unresolved) {
          return { found: true, value: undefined, invalid: true };
        }
        const trimmed = expanded.value.trim();
        if (trimmed.length === 0) {
          return { found: true, value: undefined };
        }
        if (!isValidPreconnectProxy(trimmed)) {
          return { found: true, value: undefined, invalid: true };
        }
        return { found: true, value: trimmed };
      }
      if (proxy === null) {
        return { found: true, value: undefined };
      }
      return { found: true, value: undefined, invalid: true };
    }
  } catch {
    // Missing, unreadable, or malformed settings file — ignore for best-effort preconnect.
  }
  return { found: false };
}

function readProxyFromSettings(env: Readonly<NodeJS.ProcessEnv>): {
  readonly value: string | undefined;
  readonly invalid?: true;
} {
  // Only operator-controlled scopes in loadSettings precedence order
  // (System > User > SystemDefaults). Never read <workspaceCwd>/.qwen/settings.json
  // before folder-trust evaluation.
  const candidates: string[] = [];
  try {
    candidates.push(getSystemSettingsPath(env));
  } catch {
    // Ignore malformed environment values.
  }
  try {
    candidates.push(path.join(getGlobalQwenDirLite(env), 'settings.json'));
  } catch {
    // Ignore malformed environment values.
  }
  try {
    candidates.push(getSystemDefaultsPath(env));
  } catch {
    // Ignore malformed environment values.
  }
  for (const filePath of candidates) {
    const lookup = readProxySettingFromFile(filePath, env);
    if (lookup.found) {
      return lookup.invalid
        ? { value: undefined, invalid: true }
        : { value: lookup.value };
    }
  }
  return { value: undefined };
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const { protocol } = new URL(raw);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function resolveRawUrl(
  raw: unknown,
  env: Readonly<NodeJS.ProcessEnv>,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const expanded = expandProxyEnvVars(raw, env);
  if (expanded.unresolved) return undefined;
  const trimmed = expanded.value.trim();
  return trimmed && isValidHttpUrl(trimmed) ? trimmed : undefined;
}

function readSettingsJson(
  filePath: string,
): Record<string, unknown> | undefined {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(
      stripJsonComments(raw.replace(/^\uFEFF/, '')),
    );
    return typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function pickProviderBaseUrl(
  settingsObj: Record<string, unknown>,
  env: Readonly<NodeJS.ProcessEnv>,
  modelSpec?: StandbyModelSpec,
): { matchedSpec: boolean; baseUrl: string } | undefined {
  const providers = settingsObj['modelProviders'];
  const modelObj =
    typeof settingsObj['model'] === 'object' && settingsObj['model'] !== null
      ? (settingsObj['model'] as Record<string, unknown>)
      : undefined;
  const authObj =
    typeof settingsObj['security'] === 'object' &&
    settingsObj['security'] !== null &&
    typeof (settingsObj['security'] as Record<string, unknown>)['auth'] ===
      'object' &&
    (settingsObj['security'] as Record<string, unknown>)['auth'] !== null
      ? ((settingsObj['security'] as Record<string, unknown>)['auth'] as Record<
          string,
          unknown
        >)
      : undefined;
  const specProvider = modelSpec?.provider;
  const specModel = modelSpec?.model;
  const wantedProvider =
    specProvider ||
    (typeof authObj?.['selectedType'] === 'string'
      ? authObj['selectedType']
      : undefined);
  const wantedModel =
    specModel ||
    (typeof modelObj?.['name'] === 'string' ? modelObj['name'] : undefined);

  if (
    typeof providers === 'object' &&
    providers !== null &&
    !Array.isArray(providers)
  ) {
    const providerMap = providers as Record<string, unknown>;
    const candidateKeys = wantedProvider
      ? [
          wantedProvider,
          ...Object.keys(providerMap).filter((k) => k !== wantedProvider),
        ]
      : Object.keys(providerMap);
    let firstFallback: string | undefined;
    let specProviderFallback: string | undefined;
    let settingsModelFallback: string | undefined;
    for (const key of candidateKeys) {
      const entries = providerMap[key];
      if (!Array.isArray(entries)) continue;
      const inSpecProvider = !specProvider || key === specProvider;
      for (const entry of entries) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
          continue;
        const rec = entry as Record<string, unknown>;
        const url = resolveRawUrl(rec['baseUrl'], env);
        if (!url) continue;
        const id = typeof rec['id'] === 'string' ? rec['id'] : undefined;
        if (specModel) {
          if (inSpecProvider && id === specModel) {
            return { matchedSpec: true, baseUrl: url };
          }
        } else if (specProvider && key === specProvider) {
          if (wantedModel && id === wantedModel) {
            return { matchedSpec: true, baseUrl: url };
          }
          specProviderFallback ??= url;
        } else if (wantedModel && id === wantedModel) {
          settingsModelFallback ??= url;
        }
        firstFallback ??= url;
      }
    }
    if (specProviderFallback) {
      return { matchedSpec: true, baseUrl: specProviderFallback };
    }
    const fallback = settingsModelFallback ?? firstFallback;
    if (fallback) {
      return { matchedSpec: false, baseUrl: fallback };
    }
  }

  const direct =
    resolveRawUrl(modelObj?.['baseUrl'], env) ??
    resolveRawUrl(authObj?.['baseUrl'], env);
  return direct ? { matchedSpec: false, baseUrl: direct } : undefined;
}

function readBaseUrlFromSettings(
  env: Readonly<NodeJS.ProcessEnv>,
  modelSpec?: StandbyModelSpec,
): { matchedSpec: boolean; baseUrl: string } | undefined {
  // Only operator-controlled settings (System > User > SystemDefaults) are read
  // before folder-trust evaluation; workspace `.qwen/settings.json` is skipped
  // to prevent untrusted-repo SSRF / env-var exfiltration.
  const candidates: string[] = [];
  try {
    candidates.push(getSystemSettingsPath(env));
  } catch {
    // Ignore malformed environment values.
  }
  try {
    candidates.push(path.join(getGlobalQwenDirLite(env), 'settings.json'));
  } catch {
    // Ignore malformed environment values.
  }
  try {
    candidates.push(getSystemDefaultsPath(env));
  } catch {
    // Ignore malformed environment values.
  }
  let fallback: { matchedSpec: boolean; baseUrl: string } | undefined;
  for (const filePath of candidates) {
    const parsed = readSettingsJson(filePath);
    if (!parsed) continue;
    const hit = pickProviderBaseUrl(parsed, env, modelSpec);
    if (!hit) continue;
    if (hit.matchedSpec) return hit;
    fallback ??= hit;
  }
  return fallback;
}

function resolveStandbyPreconnectTarget(
  env: Readonly<NodeJS.ProcessEnv>,
  argv: readonly string[],
  options?: {
    readonly modelSpec?: StandbyModelSpec;
  },
): { baseUrl: string; proxyUrl?: string } | undefined {
  if (env['QWEN_CODE_DISABLE_PRECONNECT'] === '1') {
    return undefined;
  }
  const envBaseUrl =
    env['OPENAI_BASE_URL']?.trim() || env['DASHSCOPE_BASE_URL']?.trim();
  const settingsHit = readBaseUrlFromSettings(env, options?.modelSpec);
  const baseUrl =
    (settingsHit?.matchedSpec ? settingsHit.baseUrl : undefined) ||
    envBaseUrl ||
    settingsHit?.baseUrl ||
    env['ANTHROPIC_BASE_URL']?.trim();
  if (!baseUrl || !isValidHttpUrl(baseUrl)) return undefined;
  const cliProxy = parseProxyFromArgv(argv);
  let proxyUrl: string | undefined;
  if (cliProxy) {
    proxyUrl = cliProxy;
  } else {
    const settingsProxy = readProxyFromSettings(env);
    if (settingsProxy.invalid) {
      return undefined;
    }
    proxyUrl =
      settingsProxy.value ||
      env['HTTPS_PROXY']?.trim() ||
      env['https_proxy']?.trim() ||
      env['HTTP_PROXY']?.trim() ||
      env['http_proxy']?.trim() ||
      undefined;
  }
  if (proxyUrl && !isValidPreconnectProxy(proxyUrl)) {
    return undefined;
  }
  return { baseUrl, ...(proxyUrl ? { proxyUrl } : {}) };
}

function getPreconnectKey(
  target: { baseUrl: string; proxyUrl?: string },
  env: Readonly<NodeJS.ProcessEnv>,
): string {
  const qwenTlsInsecure = env['QWEN_TLS_INSECURE']?.trim() ?? '';
  const tlsInsecure =
    /^(1|true|yes|on)$/i.test(qwenTlsInsecure) ||
    env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0'
      ? '1'
      : '0';
  return `${target.baseUrl}\0${target.proxyUrl ?? ''}\0${tlsInsecure}`;
}

function applyStandbyEnvOverrides(
  env: NodeJS.ProcessEnv,
  rawOverrides: unknown,
): void {
  if (
    typeof rawOverrides !== 'object' ||
    rawOverrides === null ||
    Array.isArray(rawOverrides)
  ) {
    return;
  }
  for (const [key, value] of Object.entries(rawOverrides)) {
    if (isProtectedStandbyEnvKey(key)) continue;
    if (value === null) {
      delete env[key];
    } else if (typeof value === 'string') {
      env[key] = value;
    }
  }
}

function defaultRegisterSignal(
  signal: NodeJS.Signals,
  handler: () => void,
): () => void {
  process.on(signal, handler);
  return () => {
    process.removeListener(signal, handler);
  };
}

function readStandbyBindLine(
  stdin: Readable,
  maxBytes: number,
): Promise<
  { kind: 'line'; line: string } | { kind: 'eof' } | { kind: 'oversized' }
> {
  return new Promise((resolve) => {
    let settled = false;
    let chunks: Buffer[] = [];
    let totalBytes = 0;

    const cleanup = () => {
      stdin.removeListener('readable', onReadable);
      stdin.removeListener('end', onEof);
      stdin.removeListener('close', onEof);
      stdin.removeListener('error', onEof);
    };

    const finish = (
      result:
        | { kind: 'line'; line: string }
        | { kind: 'eof' }
        | { kind: 'oversized' },
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onReadable = () => {
      while (!settled) {
        const raw = stdin.read() as Buffer | string | null;
        if (raw === null) return;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
        const nlIndex = buf.indexOf(0x0a);
        if (nlIndex !== -1) {
          const beforeNl = buf.subarray(0, nlIndex);
          const afterNl = buf.subarray(nlIndex + 1);
          totalBytes += beforeNl.length;
          if (totalBytes > maxBytes) {
            finish({ kind: 'oversized' });
            return;
          }
          chunks.push(beforeNl);
          const line = Buffer.concat(chunks)
            .toString('utf8')
            .replace(/\r$/, '');
          chunks = [];
          // Detach listeners before unshifting any bytes meant for ACP stdin.
          cleanup();
          stdin.pause();
          if (afterNl.length > 0) {
            stdin.unshift(afterNl);
          }
          settled = true;
          resolve({ kind: 'line', line });
          return;
        }
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          finish({ kind: 'oversized' });
          return;
        }
        chunks.push(buf);
      }
    };

    const onEof = () => {
      finish({ kind: 'eof' });
    };

    stdin.on('readable', onReadable);
    stdin.on('end', onEof);
    stdin.on('close', onEof);
    stdin.on('error', onEof);
    onReadable();
  });
}

function parseStandbyCompiledIndexPath(raw: unknown): string | undefined {
  if (
    typeof raw !== 'string' ||
    raw.trim().length === 0 ||
    raw.includes('\0') ||
    !path.isAbsolute(raw)
  ) {
    return undefined;
  }
  return raw;
}

const EXTENSION_PIN_NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;
const EXTENSION_PIN_VERSION_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const EXTENSION_PIN_SHA256_RE = /^[a-f0-9]{64}$/;
const PROTO_PIN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function parseStandbyExtensionPins(
  raw: unknown,
): readonly StandbyExtensionPin[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64) {
    return undefined;
  }
  const pins: StandbyExtensionPin[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return undefined;
    }
    const rec = item as Record<string, unknown>;
    const { name, version, sha256 } = rec;
    if (
      typeof name !== 'string' ||
      !EXTENSION_PIN_NAME_RE.test(name) ||
      PROTO_PIN_NAMES.has(name.toLowerCase()) ||
      typeof version !== 'string' ||
      !EXTENSION_PIN_VERSION_RE.test(version) ||
      typeof sha256 !== 'string' ||
      !EXTENSION_PIN_SHA256_RE.test(sha256)
    ) {
      return undefined;
    }
    pins.push({ name, version, sha256 });
  }
  return Object.freeze(pins);
}

/**
 * Reads and immediately scrubs the private direct-bind bootstrap env var used
 * when a standby claim misses and `spawnChannel` falls back to a cold ACP
 * spawn. Returns `undefined` when absent, malformed, or outside non-bare ACP.
 */
export function consumeColdDirectBindBootstrapEnv(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): AcpDirectBindBootstrap | undefined {
  const raw = env[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV];
  delete env[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV];
  const isAcpArg =
    argv.includes('--acp') || argv.includes('--experimental-acp');
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    !isAcpArg ||
    argv.includes('--bare') ||
    Buffer.byteLength(raw, 'utf8') > ACP_STANDBY_MAX_CONTROL_LINE_BYTES
  ) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const standbyOnlyLightweightBootstrap =
    record['standbyOnlyLightweightBootstrap'] === true;
  const deferMcpDiscovery = record['deferMcpDiscovery'] === true;
  const compiledIndexPath = parseStandbyCompiledIndexPath(
    record['compiledIndexPath'],
  );
  const extensionPins = parseStandbyExtensionPins(record['extensionPins']);
  if (
    !standbyOnlyLightweightBootstrap &&
    !deferMcpDiscovery &&
    compiledIndexPath === undefined &&
    extensionPins === undefined
  ) {
    return undefined;
  }
  return {
    ...(standbyOnlyLightweightBootstrap
      ? { standbyOnlyLightweightBootstrap: true as const }
      : {}),
    ...(deferMcpDiscovery ? { deferMcpDiscovery: true as const } : {}),
    ...(compiledIndexPath !== undefined ? { compiledIndexPath } : {}),
    ...(extensionPins !== undefined ? { extensionPins } : {}),
  };
}

function parseStandbyModelSpec(raw: unknown): StandbyModelSpec | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const pick = (v: unknown): string | undefined =>
    typeof v === 'string' &&
    !v.includes('\0') &&
    v.trim().length > 0 &&
    v.length <= 256
      ? v.trim()
      : undefined;
  const provider = pick(rec['provider']);
  const model = pick(rec['model']);
  const mode = pick(rec['mode']);
  if (!provider && !model && !mode) return undefined;
  return Object.freeze({
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(mode ? { mode } : {}),
  });
}

function writeLine(stream: Writable, payload: Record<string, unknown>): void {
  stream.write(`${JSON.stringify(payload)}\n`);
}

/**
 * When spawned by `StandbyChannelPool`, parks this ACP child after pre-loading
 * heavy workspace-independent modules and before any workspace settings, env
 * files, hooks, skills, or MCP servers are read.
 *
 * Returns `undefined` when not launched in standby mode.
 */
export async function maybeAwaitAcpStandbyBind(
  deps: AcpStandbyHandoffDeps = {},
): Promise<AcpStandbyBindResult | undefined> {
  const env = deps.env ?? process.env;
  const argv = deps.argv ?? process.argv;
  const rawToken = env[PRIVATE_ACP_STANDBY_TOKEN_ENV];
  delete env[PRIVATE_ACP_STANDBY_TOKEN_ENV];

  const isAcpArg =
    argv.includes('--acp') || argv.includes('--experimental-acp');
  if (
    typeof rawToken !== 'string' ||
    rawToken.length === 0 ||
    !isAcpArg ||
    argv.includes('--bare')
  ) {
    return undefined;
  }

  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const pid = deps.pid ?? process.pid;
  const preloadModules = deps.preloadModules ?? defaultPreloadModules;
  const preconnectOrigin = deps.preconnectOrigin ?? defaultPreconnectOrigin;
  const now = deps.now ?? Date.now;
  const chdir = deps.chdir ?? ((cwd: string) => process.chdir(cwd));
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const onSignal = deps.onSignal ?? defaultRegisterSignal;
  const resetProfiler =
    deps.resetProfiler ?? resetAcpStartupProfilerForStandbyClaim;

  const cleanExitOnSignal = () => {
    exit(0);
  };
  const detachTerm = onSignal('SIGTERM', cleanExitOnSignal);
  const detachInt = onSignal('SIGINT', cleanExitOnSignal);
  const detachSignals = () => {
    detachTerm();
    detachInt();
  };

  try {
    await preloadModules();
  } catch (error) {
    // The daemon forwards this child's stderr; without a line here the parent
    // can only report "exited before control line" and retries the same
    // doomed preload on backoff with the real cause discarded.
    (deps.stderr ?? process.stderr).write(
      `qwen acp standby: module preload failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    detachSignals();
    return exit(1);
  }

  writeLine(stdout, { [ACP_STANDBY_READY_MARKER]: 1, pid });

  let inFlightPreconnectKey: string | undefined;
  let lastPreconnectAt: number | undefined;
  let lastPreconnectKey: string | undefined;
  const parkPreconnectTarget = resolveStandbyPreconnectTarget(env, argv);
  if (parkPreconnectTarget) {
    const parkPreconnectKey = getPreconnectKey(parkPreconnectTarget, env);
    inFlightPreconnectKey = parkPreconnectKey;
    void preconnectOrigin(
      parkPreconnectTarget.baseUrl,
      parkPreconnectTarget.proxyUrl,
    ).then(
      (ok) => {
        if (inFlightPreconnectKey === parkPreconnectKey) {
          inFlightPreconnectKey = undefined;
        }
        if (ok === true) {
          lastPreconnectAt = now();
          lastPreconnectKey = parkPreconnectKey;
        }
      },
      () => {
        if (inFlightPreconnectKey === parkPreconnectKey) {
          inFlightPreconnectKey = undefined;
        }
      },
    );
  }

  const frame = await readStandbyBindLine(
    stdin,
    ACP_STANDBY_MAX_CONTROL_LINE_BYTES,
  );
  if (frame.kind === 'eof') {
    detachSignals();
    return exit(0);
  }
  if (frame.kind === 'oversized') {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'oversized_bind',
    });
    detachSignals();
    return exit(1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.line);
  } catch {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'malformed_bind',
    });
    detachSignals();
    return exit(1);
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'malformed_bind',
    });
    detachSignals();
    return exit(1);
  }

  const record = parsed as Record<string, unknown>;
  const token = record['token'];
  const cwd = record['cwd'];
  if (
    record[ACP_STANDBY_BIND_MARKER] !== 1 ||
    typeof token !== 'string' ||
    !tokensMatchConstantTime(rawToken, token) ||
    typeof cwd !== 'string' ||
    cwd.length === 0
  ) {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'unauthorized_bind',
    });
    detachSignals();
    return exit(1);
  }

  try {
    chdir(cwd);
  } catch {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'chdir_failed',
    });
    detachSignals();
    return exit(1);
  }

  applyStandbyEnvOverrides(env, record['envOverrides']);
  try {
    applyInheritedEnvProvenanceFromEnv(env);
  } catch {
    writeLine(stdout, {
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'invalid_env_provenance',
    });
    detachSignals();
    return exit(1);
  }
  const modelSpec = parseStandbyModelSpec(record['modelSpec']);
  const bindPreconnectTarget = resolveStandbyPreconnectTarget(env, argv, {
    modelSpec,
  });
  if (bindPreconnectTarget) {
    const bindPreconnectKey = getPreconnectKey(bindPreconnectTarget, env);
    const freshSuccess =
      lastPreconnectAt !== undefined &&
      now() - lastPreconnectAt <= STANDBY_PRECONNECT_STALE_MS &&
      bindPreconnectKey === lastPreconnectKey;
    if (inFlightPreconnectKey !== bindPreconnectKey && !freshSuccess) {
      void preconnectOrigin(
        bindPreconnectTarget.baseUrl,
        bindPreconnectTarget.proxyUrl,
      ).catch(() => false);
    }
  }

  detachSignals();
  resetProfiler();
  writeLine(stdout, { [ACP_STANDBY_BOUND_MARKER]: 1 });

  const privateParentCapability =
    typeof record['privateParentCapability'] === 'string' &&
    record['privateParentCapability'].length > 0
      ? record['privateParentCapability']
      : undefined;
  const conversationsRuntime = record['conversationsRuntime'] === true;
  const externalToolGuard =
    record['externalToolGuard'] === EXTERNAL_TOOL_GUARD_REQUIRED_VALUE
      ? EXTERNAL_TOOL_GUARD_REQUIRED_VALUE
      : undefined;
  const externalToolGuardProvider =
    record['externalToolGuardProvider'] ===
    EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      ? EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      : undefined;
  const standbyOnlyLightweightBootstrap =
    record['standbyOnlyLightweightBootstrap'] === true;
  const compiledIndexPath = parseStandbyCompiledIndexPath(
    record['compiledIndexPath'],
  );
  const extensionPins = parseStandbyExtensionPins(record['extensionPins']);

  return {
    ...(standbyOnlyLightweightBootstrap
      ? { standbyOnlyLightweightBootstrap: true as const }
      : {}),
    ...(privateParentCapability !== undefined
      ? { privateParentCapability }
      : {}),
    conversationsRuntime,
    ...(externalToolGuard ? { externalToolGuard } : {}),
    ...(externalToolGuardProvider ? { externalToolGuardProvider } : {}),
    ...(compiledIndexPath !== undefined ? { compiledIndexPath } : {}),
    ...(extensionPins !== undefined ? { extensionPins } : {}),
  };
}
