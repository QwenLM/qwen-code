/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import { lookup as dnsLookupCallback } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { normalizeProxyUrl } from '@qwen-code/qwen-code-core/utils/proxyUtils.js';
import { isTlsVerificationDisabled } from '@qwen-code/qwen-code-core/utils/runtimeFetchOptions.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { fetchSubscriptionInference } from '@qwen-code/qwen-code-core/qwen/subscription-request.js';
import type { AvailableModel } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { buildVoiceKeyterms } from './voice-keyterms.js';
import {
  formatUnsupportedVoiceModelMessage,
  assertVoiceModelSignedIn,
  findVoiceModels,
  isTranscribableVoiceModel,
  resolveVoiceTransport,
} from './voice-model.js';
import { readVoiceLanguage } from './voice-settings.js';
import { parseProviderUsage, type ProviderUsage } from './provider-usage.js';
import { formatAuxModelSelectorForDisplay } from '../utils/aux-model-selector.js';
import { loadUndici } from '../utils/load-undici.js';

const DEFAULT_OPENAI_API_KEY = 'OPENAI_API_KEY';
const INFERENCE_TIMEOUT_MS = 60_000;
const DNS_ALLOW_CACHE_TTL_MS = 30_000;
const DNS_ALLOW_CACHE_MAX_ENTRIES = 64;
const MIN_KEYTERM_ECHO_TOKENS = 8;
const MIN_ABSOLUTE_KEYTERM_ECHO_TOKENS = 10;
const MIN_KEYTERM_SET_ECHO_RATIO = 0.3;
const MIN_WRAPPED_ECHO_KEYSET_SIZE = 16;
const MIN_WRAPPED_ECHO_UNIQUE_TOKENS = 12;
const MIN_WRAPPED_ECHO_UNIQUE_RATIO = 0.45;
const MIN_WRAPPED_ECHO_TRANSCRIPT_RATIO = 0.55;
// Defense-in-depth bound on the text the code-shape regexes scan. The guard
// regexes are kept linear, but a wrapped keyterm echo is a short snippet, so
// capping the scanned text bounds any residual cost on attacker-sized input.
const MAX_ECHO_GUARD_CHARS = 64 * 1024;
const WAV_HEADER_MIN_BYTES = 44;
const MIN_SILENT_WAV_DATA_BYTES = 16_000;
const SILENT_WAV_MAX_PEAK = 32;
export type VoicePinnedLookup = typeof dnsLookupCallback;

interface ResolvedVoiceAddress {
  address: string;
  family: 4 | 6;
}

interface CachedVoiceDnsEntry {
  expiresAt: number;
  addresses: readonly ResolvedVoiceAddress[];
}

const debugLogger = createDebugLogger('VOICE_TRANSCRIBER');
const defaultGlobalFetch = globalThis.fetch;
const voiceDnsAllowCache = new Map<string, CachedVoiceDnsEntry>();
const BLOCKED_TRANSITION_IPV6_ADDRESSES = new BlockList();
for (const [address, prefix] of [
  ['64:ff9b:1::', 48],
  ['2001::', 23],
  ['2002::', 16],
] as const) {
  BLOCKED_TRANSITION_IPV6_ADDRESSES.addSubnet(address, prefix, 'ipv6');
}

export { resolveVoiceTransport };
export type { VoiceTransport } from './voice-model.js';

export type VoiceStreamingTransport =
  | 'qwen-asr-realtime'
  | 'dashscope-task-realtime';

export interface RecordedVoiceAudio {
  data: Uint8Array;
  mimeType: string;
}

export interface VoiceTranscriptionConfig {
  model: string;
  baseUrl: string;
  apiKey?: string;
  allowInsecureBaseUrl?: boolean;
  subscription?: boolean;
}

export interface VoiceStreamConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  language?: string;
  keytermsContext?: string;
  allowInsecureBaseUrl?: boolean;
}

export interface ResolvedVoiceStreamConfig extends VoiceStreamConfig {
  transport: VoiceStreamingTransport;
}

export interface VoiceModelSource {
  getAllConfiguredModels(): AvailableModel[];
  getProxy?(): string | undefined;
}

export type VoiceModelLookup = VoiceModelSource;

interface ResolveVoiceTranscriptionConfigArgs {
  config: VoiceModelSource;
  settings: LoadedSettings;
  voiceModel: string;
  env?: Readonly<Record<string, string | undefined>>;
}

interface TranscribeVoiceAudioArgs extends ResolveVoiceTranscriptionConfigArgs {
  fetchFn?: typeof fetch;
  lookupHost?: VoiceHostLookup;
  abortSignal?: AbortSignal;
  onEgress?: () => void;
  onUsage?: (usage: ProviderUsage, model: string) => void;
}

type VoiceHostLookup = (
  hostname: string,
) => Promise<{ address: string } | Array<{ address: string }>>;

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

function readSettingsEnv(
  settings: LoadedSettings,
  envKey: string,
): string | undefined {
  const env = settings.merged.env as Record<string, unknown> | undefined;
  const value = env?.[envKey];
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function isQwenBaseUrl(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return (
      hostname === 'dashscope.aliyuncs.com' ||
      hostname === 'dashscope-intl.aliyuncs.com' ||
      hostname === 'dashscope-us.aliyuncs.com' ||
      hostname.endsWith('.dashscope.aliyuncs.com') ||
      hostname.endsWith('.dashscope-intl.aliyuncs.com') ||
      hostname.endsWith('.dashscope-us.aliyuncs.com')
    );
  } catch {
    return false;
  }
}

function normalizeBaseUrl(baseUrl: string, modelName: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`Voice model '${modelName}' has an invalid baseUrl.`);
  }
  if (url.username || url.password) {
    throw new Error(
      `Voice model '${modelName}' baseUrl must not contain embedded credentials.`,
    );
  }
  return trimTrailingSlashes(url.toString());
}

function normalizeAllowedVoiceBaseUrl(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl.trim());
    if (url.username || url.password) {
      return undefined;
    }
    return trimTrailingSlashes(url.toString());
  } catch {
    return undefined;
  }
}

function isInsecureVoiceBaseUrlAllowed(
  settings: LoadedSettings,
  normalizedBaseUrl: string,
): boolean {
  const allowed = settings.merged.security?.allowedInsecureVoiceBaseUrls;
  return (
    Array.isArray(allowed) &&
    allowed.some(
      (candidate) =>
        typeof candidate === 'string' &&
        normalizeAllowedVoiceBaseUrl(candidate) === normalizedBaseUrl,
    )
  );
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

function normalizeIpAddress(address: string): string {
  const host = normalizeHostname(address);
  if (isIP(host) !== 6) {
    return host;
  }
  try {
    return normalizeHostname(new URL(`http://[${host}]/`).hostname);
  } catch {
    return host;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function isAwsIpv6MetadataAddress(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (isIP(host) !== 6) {
    return false;
  }
  try {
    return (
      normalizeHostname(new URL(`http://[${host}]/`).hostname) ===
      'fd00:ec2::254'
    );
  } catch {
    return false;
  }
}

function readIpv4CompatibleIpv6(host: string): string | undefined {
  if (!host.startsWith('::') || host.startsWith('::ffff:')) {
    return undefined;
  }
  const parts = host.slice(2).split(':');
  if (parts.length === 0 || parts.length > 2 || parts.some((part) => !part)) {
    return undefined;
  }
  if (parts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) {
    return undefined;
  }
  const hextets = parts.map((part) => Number.parseInt(part, 16));
  const value =
    hextets.length === 1 ? hextets[0]! : (hextets[0]! << 16) | hextets[1]!;
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join('.');
}

function readIpv4MappedIpv6(host: string): string | undefined {
  // The dotted-quad branch is unreachable once normalizeIpAddress has
  // canonicalized IPv6 literals to hex form; kept defensively.
  const dotted = host.match(/^::ffff:(\d+(?:\.\d+){3})$/i);
  if (dotted && isIP(dotted[1]!) === 4) {
    return dotted[1];
  }
  const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hex) {
    return undefined;
  }
  return readIpv4HexPair(hex[1]!, hex[2]!);
}

function readIpv4HexPair(highHex: string, lowHex: string): string {
  const high = Number.parseInt(highHex, 16);
  const low = Number.parseInt(lowHex, 16);
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join('.');
}

function readWellKnownNat64Ipv6(host: string): string | undefined {
  const prefix = '64:ff9b::';
  if (!host.startsWith(prefix)) {
    return undefined;
  }
  const suffix = host.slice(prefix.length);
  if (!suffix) {
    return '0.0.0.0';
  }
  const groups = suffix.split(':');
  if (
    groups.length > 2 ||
    groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))
  ) {
    return undefined;
  }
  return groups.length === 1
    ? readIpv4HexPair('0', groups[0]!)
    : readIpv4HexPair(groups[0]!, groups[1]!);
}

function isBlockedTransitionIpv6Address(host: string): boolean {
  return (
    isIP(host) === 6 && BLOCKED_TRANSITION_IPV6_ADDRESSES.check(host, 'ipv6')
  );
}

function unwrapIpv6TransitionStep(
  host: string,
): { address: string } | 'blocked' | undefined {
  const ipv4Mapped = readIpv4MappedIpv6(host);
  if (ipv4Mapped) {
    return { address: ipv4Mapped };
  }
  const ipv4Compatible = readIpv4CompatibleIpv6(host);
  if (ipv4Compatible) {
    return { address: ipv4Compatible };
  }
  const nat64 = readWellKnownNat64Ipv6(host);
  if (nat64) {
    return { address: nat64 };
  }
  if (host.startsWith('::ffff:')) {
    return 'blocked';
  }
  return undefined;
}

// Blocks IP-literal private networks only. Hostname DNS resolution and
// rebinding protection require an async lookup or socket-level remoteAddress check.
function isPrivateNetworkIp(hostname: string): boolean {
  const host = normalizeIpAddress(hostname);
  if (isBlockedTransitionIpv6Address(host)) {
    return true;
  }
  if (isLoopbackHost(host)) {
    return false;
  }
  const step = unwrapIpv6TransitionStep(host);
  if (step === 'blocked') {
    return true;
  }
  if (step) {
    return isPrivateNetworkIp(step.address);
  }
  if (isIP(host) === 4) {
    const [first = 0, second = 0] = host.split('.').map(Number);
    return (
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 100 && second >= 64 && second <= 127)
    );
  }
  if (isIP(host) === 6) {
    const firstHextet = Number.parseInt(host.split(':', 1)[0] || '0', 16);
    return (
      host === '::' ||
      (firstHextet & 0xffc0) === 0xfe80 ||
      (firstHextet & 0xfe00) === 0xfc00
    );
  }
  return false;
}

function isAlwaysBlockedVoiceAddress(address: string): boolean {
  const host = normalizeIpAddress(address);
  if (isBlockedTransitionIpv6Address(host)) {
    return true;
  }
  if (isLoopbackHost(host)) {
    return true;
  }
  const step = unwrapIpv6TransitionStep(host);
  if (step === 'blocked') {
    return true;
  }
  if (step) {
    return isAlwaysBlockedVoiceAddress(step.address);
  }
  if (isIP(host) === 4) {
    const [first = 0, second = 0] = host.split('.').map(Number);
    return (
      first === 0 ||
      first === 127 ||
      (first === 169 && second === 254) ||
      host === '100.100.100.200'
    );
  }
  if (isIP(host) === 6) {
    const firstHextet = Number.parseInt(host.split(':', 1)[0] || '0', 16);
    return (
      host === '::' ||
      isAwsIpv6MetadataAddress(host) ||
      (firstHextet & 0xffc0) === 0xfe80
    );
  }
  return false;
}

function isLoopbackVoiceAddress(address: string): boolean {
  const host = normalizeIpAddress(address);
  if (isLoopbackHost(host)) {
    return true;
  }
  const step = unwrapIpv6TransitionStep(host);
  if (step && step !== 'blocked') {
    return isLoopbackVoiceAddress(step.address);
  }
  if (isIP(host) === 4) {
    return host.startsWith('127.');
  }
  return false;
}

async function defaultLookupHost(
  hostname: string,
): Promise<Array<{ address: string }>> {
  return dnsLookup(hostname, { all: true });
}

export function clearVoiceDnsCacheForTesting(): void {
  voiceDnsAllowCache.clear();
}

function getCachedAllowedVoiceDns(
  cacheKey: string,
  now: number,
): readonly ResolvedVoiceAddress[] | undefined {
  const entry = voiceDnsAllowCache.get(cacheKey);
  if (entry === undefined) {
    return undefined;
  }
  if (entry.expiresAt <= now) {
    voiceDnsAllowCache.delete(cacheKey);
    return undefined;
  }
  return entry.addresses;
}

function recordAllowedVoiceDns(
  cacheKey: string,
  addresses: readonly ResolvedVoiceAddress[],
  now: number,
): void {
  if (voiceDnsAllowCache.has(cacheKey)) {
    voiceDnsAllowCache.delete(cacheKey);
  } else if (voiceDnsAllowCache.size >= DNS_ALLOW_CACHE_MAX_ENTRIES) {
    for (const [key, entry] of voiceDnsAllowCache) {
      if (entry.expiresAt <= now) {
        voiceDnsAllowCache.delete(key);
      }
    }
    if (voiceDnsAllowCache.size >= DNS_ALLOW_CACHE_MAX_ENTRIES) {
      const oldestKey = voiceDnsAllowCache.keys().next().value;
      if (oldestKey !== undefined) {
        voiceDnsAllowCache.delete(oldestKey);
      }
    }
  }
  voiceDnsAllowCache.set(cacheKey, {
    expiresAt: now + DNS_ALLOW_CACHE_TTL_MS,
    addresses,
  });
}

function parseResolvedVoiceAddresses(
  records: ReadonlyArray<{ address: string }>,
): ResolvedVoiceAddress[] | undefined {
  const addresses: ResolvedVoiceAddress[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    const normalized = normalizeIpAddress(record.address);
    const family = isIP(normalized);
    if (family !== 4 && family !== 6) {
      return undefined;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      addresses.push({ address: normalized, family });
    }
  }
  return addresses.length > 0 ? addresses : undefined;
}

// Binds the validated IP address(es) directly to the TCP/TLS dial so a DNS
// flip between check and connect (or during the 30s cache TTL) cannot redirect
// the connection. Non-target hostnames (e.g. an HTTP_PROXY host) fall through
// to the system resolver.
function createPinnedVoiceLookup(
  expectedHostname: string,
  addresses: readonly ResolvedVoiceAddress[],
): VoicePinnedLookup {
  const expected = normalizeHostname(expectedHostname);
  return ((
    hostname: string,
    optionsOrCallback: unknown,
    maybeCallback?: unknown,
  ) => {
    const callback = (
      typeof optionsOrCallback === 'function'
        ? optionsOrCallback
        : maybeCallback
    ) as (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    const options =
      typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback;
    if (normalizeHostname(hostname) !== expected) {
      if (typeof optionsOrCallback === 'function') {
        dnsLookupCallback(hostname, callback as never);
      } else {
        dnsLookupCallback(hostname, options as never, callback as never);
      }
      return;
    }
    const requestedFamily =
      typeof options === 'number'
        ? options
        : typeof options === 'object' && options !== null
          ? (options as { family?: number | string }).family
          : undefined;
    const wantFamily =
      requestedFamily === 4 || requestedFamily === 'IPv4'
        ? 4
        : requestedFamily === 6 || requestedFamily === 'IPv6'
          ? 6
          : 0;
    const filtered =
      wantFamily === 0
        ? addresses
        : addresses.filter((entry) => entry.family === wantFamily);
    if (filtered.length === 0) {
      const err = Object.assign(
        new Error(`getaddrinfo ENOTFOUND ${hostname}`),
        { code: 'ENOTFOUND', hostname },
      );
      queueMicrotask(() => callback(err, ''));
      return;
    }
    const wantAll =
      typeof options === 'object' &&
      options !== null &&
      Boolean((options as { all?: boolean }).all);
    queueMicrotask(() => {
      if (wantAll) {
        callback(
          null,
          filtered.map((entry) => ({
            address: entry.address,
            family: entry.family,
          })),
        );
      } else {
        callback(null, filtered[0]!.address, filtered[0]!.family);
      }
    });
  }) as VoicePinnedLookup;
}

export async function resolveVoiceBaseUrlNetworkAllowed(
  voiceConfig: VoiceTranscriptionConfig,
  lookupHost?: VoiceHostLookup,
  abortSignal?: AbortSignal,
): Promise<VoicePinnedLookup | undefined> {
  const hostname = normalizeHostname(new URL(voiceConfig.baseUrl).hostname);
  const dnsFailureMessage = `Voice model '${voiceConfig.model}': DNS lookup failed for ${hostname}. Cannot verify network safety.`;
  if (isLoopbackHost(hostname)) {
    return undefined;
  }
  if (isIP(hostname) !== 0) {
    if (
      isAlwaysBlockedVoiceAddress(hostname) ||
      (!voiceConfig.allowInsecureBaseUrl && isPrivateNetworkIp(hostname))
    ) {
      throw new Error(
        isLoopbackVoiceAddress(hostname)
          ? `Voice model '${voiceConfig.model}' uses a loopback address outside the accepted spellings. To use a local ASR endpoint, set the baseUrl to http://localhost, http://127.0.0.1, or http://[::1].`
          : `Voice model '${voiceConfig.model}' resolved to a private-network address.`,
      );
    }
    return undefined;
  }
  if (abortSignal?.aborted) {
    throw abortSignal.reason instanceof Error
      ? abortSignal.reason
      : new Error('Voice request was aborted.');
  }
  const useCache = lookupHost === undefined;
  const cacheKey = `${hostname}|${voiceConfig.allowInsecureBaseUrl ? '1' : '0'}`;
  if (useCache) {
    const cachedAddresses = getCachedAllowedVoiceDns(cacheKey, Date.now());
    if (cachedAddresses) {
      return createPinnedVoiceLookup(hostname, cachedAddresses);
    }
  }
  let result: { address: string } | Array<{ address: string }>;
  let onAbort: (() => void) | undefined;
  try {
    const lookup = (lookupHost ?? defaultLookupHost)(hostname);
    result = abortSignal
      ? await Promise.race([
          lookup,
          new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(abortSignal.reason);
            if (abortSignal.aborted) onAbort();
            else abortSignal.addEventListener('abort', onAbort, { once: true });
          }),
        ])
      : await lookup;
  } catch {
    if (abortSignal?.aborted) {
      throw abortSignal.reason instanceof Error
        ? abortSignal.reason
        : new Error('Voice request was aborted.');
    }
    throw new Error(dnsFailureMessage);
  } finally {
    if (onAbort) abortSignal?.removeEventListener('abort', onAbort);
  }
  const records = Array.isArray(result) ? result : [result];
  if (records.length === 0) {
    throw new Error(dnsFailureMessage);
  }
  const addresses = parseResolvedVoiceAddresses(records);
  if (!addresses) {
    throw new Error(dnsFailureMessage);
  }
  if (
    addresses.some(
      (record) =>
        isAlwaysBlockedVoiceAddress(record.address) ||
        (!voiceConfig.allowInsecureBaseUrl &&
          isPrivateNetworkIp(record.address)),
    )
  ) {
    throw new Error(
      addresses.some((record) => isLoopbackVoiceAddress(record.address))
        ? `Voice model '${voiceConfig.model}' resolved to a loopback address. Loopback DNS results are always blocked; to use a local ASR endpoint, configure an explicit loopback baseUrl: http://localhost, http://127.0.0.1, or http://[::1].`
        : voiceConfig.allowInsecureBaseUrl &&
            addresses.some((record) =>
              isAlwaysBlockedVoiceAddress(record.address),
            )
          ? `Voice model '${voiceConfig.model}' resolved to an address that is always blocked (metadata, link-local, or transition range), even when the baseUrl is listed in security.allowedInsecureVoiceBaseUrls.`
          : `Voice model '${voiceConfig.model}' resolved to a private-network address.`,
    );
  }
  if (useCache) {
    recordAllowedVoiceDns(cacheKey, addresses, Date.now());
  }
  return createPinnedVoiceLookup(hostname, addresses);
}

export async function assertVoiceBaseUrlNetworkAllowed(
  voiceConfig: VoiceTranscriptionConfig,
  lookupHost?: VoiceHostLookup,
  abortSignal?: AbortSignal,
): Promise<void> {
  await resolveVoiceBaseUrlNetworkAllowed(voiceConfig, lookupHost, abortSignal);
}

function readApiKey(
  settings: LoadedSettings,
  model: AvailableModel,
  baseUrl: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  if (!model.envKey && !isQwenBaseUrl(baseUrl)) {
    return undefined;
  }
  const envKey = model.envKey ?? DEFAULT_OPENAI_API_KEY;
  const envSource = env ?? process.env;
  // Object.hasOwn keeps an envKey naming an inherited Object.prototype member
  // (e.g. "constructor") from reaching .trim() as a function.
  const envValue = Object.hasOwn(envSource, envKey)
    ? envSource[envKey]
    : undefined;
  if (envValue && envValue.trim().length > 0) {
    return envValue.trim();
  }
  const settingsEnvValue = readSettingsEnv(settings, envKey);
  if (settingsEnvValue) {
    return settingsEnvValue;
  }
  if (!model.envKey && isQwenBaseUrl(baseUrl)) {
    const authApiKey = settings.merged.security?.auth?.apiKey;
    return typeof authApiKey === 'string' && authApiKey.trim().length > 0
      ? authApiKey.trim()
      : undefined;
  }
  return undefined;
}

export function resolveVoiceTranscriptionConfig({
  config,
  settings,
  voiceModel,
  env,
}: ResolveVoiceTranscriptionConfigArgs): VoiceTranscriptionConfig {
  assertVoiceModelSignedIn(voiceModel);
  const matches = findVoiceModels(config.getAllConfiguredModels(), voiceModel);
  const displayModel = formatAuxModelSelectorForDisplay(voiceModel);

  if (matches.length === 0) {
    throw new Error(
      `Voice model '${displayModel}' is not configured. Run /model --voice to choose a configured model.`,
    );
  }

  if (matches.length > 1) {
    throw new Error(`Voice model '${displayModel}' is ambiguous.`);
  }

  const model = matches[0];
  if (!isTranscribableVoiceModel(model)) {
    throw new Error(formatUnsupportedVoiceModelMessage(voiceModel));
  }

  if (model.authType === AuthType.QWEN_SUBSCRIPTION) {
    return {
      model: model.id,
      baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
      subscription: true,
    };
  }

  const baseUrl = model.baseUrl?.trim();
  if (!baseUrl) {
    throw new Error(`Voice model '${displayModel}' does not define a baseUrl.`);
  }
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl, displayModel);
  const parsedBaseUrl = new URL(normalizedBaseUrl);
  const isLocalhost = isLoopbackHost(parsedBaseUrl.hostname);
  const allowInsecureBaseUrl = isInsecureVoiceBaseUrlAllowed(
    settings,
    normalizedBaseUrl,
  );
  if (
    parsedBaseUrl.protocol !== 'http:' &&
    parsedBaseUrl.protocol !== 'https:'
  ) {
    throw new Error(
      `Voice model '${displayModel}' must use an http or https baseUrl.`,
    );
  }
  if (!isLocalhost && isAlwaysBlockedVoiceAddress(parsedBaseUrl.hostname)) {
    throw new Error(
      isLoopbackVoiceAddress(parsedBaseUrl.hostname)
        ? `Voice model '${displayModel}' uses a loopback address outside the accepted spellings. To use a local ASR endpoint, set the baseUrl to http://localhost, http://127.0.0.1, or http://[::1].`
        : `Voice model '${displayModel}' must not use a private-network baseUrl.`,
    );
  }
  if (
    parsedBaseUrl.protocol !== 'https:' &&
    !isLocalhost &&
    !allowInsecureBaseUrl
  ) {
    throw new Error(
      `Voice model '${displayModel}' must use an https baseUrl. Voice audio must not be transmitted in cleartext. To trust this managed endpoint, add its exact complete normalized URL (${normalizedBaseUrl}) to security.allowedInsecureVoiceBaseUrls. This setting is only honored from User, System, or SystemDefaults scope settings; Workspace entries are ignored.`,
    );
  }
  if (
    !isLocalhost &&
    !allowInsecureBaseUrl &&
    isPrivateNetworkIp(parsedBaseUrl.hostname)
  ) {
    throw new Error(
      `Voice model '${displayModel}' must not use a private-network baseUrl. To trust this managed endpoint, add its exact complete normalized URL (${normalizedBaseUrl}) to security.allowedInsecureVoiceBaseUrls. This setting is only honored from User, System, or SystemDefaults scope settings; Workspace entries are ignored.`,
    );
  }

  const apiKey = readApiKey(settings, model, normalizedBaseUrl, env);
  if (model.envKey && !apiKey) {
    throw new Error(`Voice model '${displayModel}' requires ${model.envKey}.`);
  }

  return {
    model: model.id,
    baseUrl: normalizedBaseUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(allowInsecureBaseUrl ? { allowInsecureBaseUrl: true } : {}),
  };
}

export function isStreamingVoiceModel(model: string): boolean {
  const transport = resolveVoiceTransport(model);
  return (
    transport === 'qwen-asr-realtime' || transport === 'dashscope-task-realtime'
  );
}

/** Build a streaming (WebSocket) config from the configured voice provider. */
export function resolveVoiceStreamConfig(
  args: ResolveVoiceTranscriptionConfigArgs,
): ResolvedVoiceStreamConfig {
  const base = resolveVoiceTranscriptionConfig(args);
  const transport = resolveVoiceTransport(base.model);
  if (
    base.subscription ||
    (transport !== 'qwen-asr-realtime' &&
      transport !== 'dashscope-task-realtime')
  ) {
    throw new Error(
      `Voice model '${base.model}' does not support streaming transcription.`,
    );
  }
  const language = resolveLanguageCode(readVoiceLanguage(args.settings));
  const keytermsContext =
    transport === 'qwen-asr-realtime'
      ? buildKeytermsContext(args.settings)
      : undefined;
  return {
    transport,
    baseUrl: base.baseUrl,
    model: base.model,
    ...(base.apiKey ? { apiKey: base.apiKey } : {}),
    ...(base.allowInsecureBaseUrl ? { allowInsecureBaseUrl: true } : {}),
    ...(language ? { language } : {}),
    ...(keytermsContext ? { keytermsContext } : {}),
  };
}

// Common spoken-language names → the codes Qwen-ASR's asr_options.language wants.
const LANGUAGE_CODES: Record<string, string> = {
  english: 'en',
  chinese: 'zh',
  mandarin: 'zh',
  cantonese: 'yue',
  japanese: 'ja',
  korean: 'ko',
  french: 'fr',
  german: 'de',
  spanish: 'es',
  italian: 'it',
  portuguese: 'pt',
  russian: 'ru',
  arabic: 'ar',
};

function resolveLanguageCode(language: string | undefined): string | undefined {
  if (!language) {
    return undefined;
  }
  const lower = language.toLowerCase();
  if (LANGUAGE_CODES[lower]) {
    return LANGUAGE_CODES[lower];
  }
  // Already a short code (en / zh / yue). Unknown free text → let it auto-detect.
  return /^[a-z]{2,3}$/.test(lower) ? lower : undefined;
}

function buildKeytermsContext(settings: LoadedSettings): string | undefined {
  try {
    const keyterms = buildVoiceKeyterms(settings);
    return keyterms.length > 0 ? keyterms.join(' ') : undefined;
  } catch {
    return undefined;
  }
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
  usage?: unknown;
}

function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

const KNOWN_TS_TYPE_NAMES = new Set([
  'string',
  'number',
  'boolean',
  'unknown',
  'any',
  'object',
  'never',
  'void',
  'bigint',
  'symbol',
  'null',
  'undefined',
]);

function isHorizWs(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

function isWsChar(ch: string): boolean {
  if (ch <= ' ') {
    return (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      ch === '\f' ||
      ch === '\v'
    );
  }
  return /\s/.test(ch);
}

function isWordChar(ch: string): boolean {
  return (
    (ch >= 'A' && ch <= 'Z') ||
    (ch >= 'a' && ch <= 'z') ||
    (ch >= '0' && ch <= '9') ||
    ch === '_'
  );
}

function isIdentStart(ch: string): boolean {
  return (
    (ch >= 'A' && ch <= 'Z') ||
    (ch >= 'a' && ch <= 'z') ||
    ch === '_' ||
    ch === '$'
  );
}

function isIdentChar(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isFieldBoundary(ch: string): boolean {
  return ch === ';' || ch === ',' || ch === '{' || isWsChar(ch);
}

function isQuoteChar(ch: string): boolean {
  return ch === "'" || ch === '"' || ch === '`';
}

function readTypeAtom(
  text: string,
  pos: number,
  matchingAngleClose: ReadonlyMap<number, number>,
): { end: number; isCustom: boolean; bareSingleHump: boolean } | undefined {
  let i = pos;
  if (
    text.startsWith('readonly', i) &&
    i + 8 < text.length &&
    isHorizWs(text[i + 8]!)
  ) {
    i += 8;
    while (i < text.length && isHorizWs(text[i]!)) i++;
  }
  if (i >= text.length || !isIdentStart(text[i]!)) {
    return undefined;
  }
  const identStart = i;
  while (i < text.length && isIdentChar(text[i]!)) i++;
  const ident = text.slice(identStart, i);

  if (KNOWN_TS_TYPE_NAMES.has(ident)) {
    if (text[i] === '[' && text[i + 1] === ']') {
      i += 2;
    }
    return { end: i, isCustom: false, bareSingleHump: false };
  }

  const firstCh = ident[0]!;
  if (firstCh < 'A' || firstCh > 'Z') {
    return undefined;
  }
  let hasGeneric = false;
  if (text[i] === '<') {
    const close = matchingAngleClose.get(i);
    if (close !== undefined) {
      i = close + 1;
      hasGeneric = true;
    }
  }
  let hasArray = false;
  if (text[i] === '[' && text[i + 1] === ']') {
    i += 2;
    hasArray = true;
  }
  const bareSingleHump =
    !hasGeneric && !hasArray && /^[A-Z][a-z0-9_$]*$/.test(ident);
  return { end: i, isCustom: true, bareSingleHump };
}

// Linear O(N) field-declaration scanner anchored on `:` inside braces.
// Uses pre-matched balanced angle brackets so nested generics and unions inside
// generic arguments (e.g. `Record<string, string | null>`, `Map<A|B, C>`) both
// match without backtracking, and unclosed `<` runs resolve in O(1).
function hasTypedFieldDeclarations(
  text: string,
  braceDepth: Int32Array,
  matchingAngleClose: ReadonlyMap<number, number>,
  keyset: ReadonlySet<string>,
): boolean {
  let count = 0;
  const len = text.length;
  for (let colon = 0; colon < len; colon++) {
    if (text[colon] !== ':' || braceDepth[colon]! <= 0) {
      continue;
    }
    let left = colon - 1;
    while (left >= 0 && isHorizWs(text[left]!)) left--;
    if (left >= 0 && text[left] === '?') {
      left--;
      while (left >= 0 && isHorizWs(text[left]!)) left--;
    }
    if (left < 0) continue;

    let keyStart: number;
    let keyName: string;
    const ch = text[left]!;
    if (isQuoteChar(ch)) {
      let q = left - 1;
      while (q >= 0 && !isQuoteChar(text[q]!) && text[q] !== '\n') q--;
      if (q < 0 || !isQuoteChar(text[q]!) || q === left - 1) continue;
      keyStart = q;
      keyName = text.slice(q + 1, left);
    } else if (isIdentChar(ch)) {
      let k = left;
      while (k > 0 && isIdentChar(text[k - 1]!)) k--;
      if (!isIdentStart(text[k]!)) continue;
      keyStart = k;
      keyName = text.slice(k, left + 1);
    } else {
      continue;
    }

    if (keyStart > 0 && !isFieldBoundary(text[keyStart - 1]!)) continue;
    if (braceDepth[keyStart]! <= 0) continue;

    let right = colon + 1;
    while (right < len && isHorizWs(text[right]!)) right++;
    const first = readTypeAtom(text, right, matchingAngleClose);
    if (!first) continue;
    right = first.end;
    let atomCount = 1;

    while (right < len) {
      let next = right;
      while (next < len && isHorizWs(text[next]!)) next++;
      if (next >= len || (text[next] !== '|' && text[next] !== '&')) break;
      next++;
      while (next < len && isHorizWs(text[next]!)) next++;
      const atom = readTypeAtom(text, next, matchingAngleClose);
      if (!atom) break;
      right = atom.end;
      atomCount++;
    }

    let term = right;
    let sawNewline = false;
    while (term < len && isWsChar(text[term]!)) {
      if (text[term] === '\n') {
        sawNewline = true;
        break;
      }
      term++;
    }
    const termCh = term < len ? text[term] : '';
    const terminated =
      sawNewline ||
      term >= len ||
      termCh === ';' ||
      termCh === '}' ||
      termCh === ',';
    if (!terminated) continue;

    if (
      first.isCustom &&
      atomCount === 1 &&
      first.bareSingleHump &&
      !keyset.has(keyName.toLowerCase())
    ) {
      let commaCheck = right;
      while (commaCheck < len && isWsChar(text[commaCheck]!)) commaCheck++;
      if (commaCheck < len && text[commaCheck] === ',') {
        continue;
      }
    }

    count++;
    if (count >= 2) {
      return true;
    }
  }
  return false;
}

// Linear O(N) arrow-syntax scanner anchored on `=>` so repeated `const`,
// `return`, `export default`, or `=()=>` prefixes without terminators never
// re-scan the line quadratically.
function hasArrowSyntax(text: string): boolean {
  const len = text.length;
  let lineEnd = -1;
  let nextSemi = text.indexOf(';');

  const matchWordEndingAt = (pos: number, word: string): number => {
    const start = pos - word.length + 1;
    if (start < 0 || !text.startsWith(word, start)) return -1;
    if (start > 0 && isWordChar(text[start - 1]!)) return -1;
    if (pos + 1 < len && isWordChar(text[pos + 1]!)) return -1;
    return start;
  };

  for (
    let arrow = text.indexOf('=>');
    arrow !== -1;
    arrow = text.indexOf('=>', arrow + 2)
  ) {
    if (arrow > lineEnd) {
      const nlAfter = text.indexOf('\n', arrow + 2);
      lineEnd = nlAfter === -1 ? len : nlAfter;
    }
    if (nextSemi !== -1 && nextSemi < arrow + 2) {
      nextSemi = text.indexOf(';', arrow + 2);
    }

    // `=>\s*[{[]`
    let after = arrow + 2;
    while (after < len && isWsChar(text[after]!)) after++;
    if (after < len && (text[after] === '{' || text[after] === '[')) {
      return true;
    }

    let p = arrow - 1;
    while (p >= 0 && isWsChar(text[p]!)) p--;
    if (p < 0) continue;

    let paramStart = -1;
    if (text[p] === ')') {
      let innerLeft = -1;
      for (let k = p - 1; k >= 0 && text[k] !== '\n'; k--) {
        if (text[k] === ')') break;
        if (text[k] === '(') {
          innerLeft = k;
          break;
        }
      }
      if (innerLeft === -1) continue;

      // `[=:(,]\s*\([^()\n]*\)\s*=>[^\n;]*;`
      if (nextSemi !== -1 && nextSemi < lineEnd) {
        let beforeParen = innerLeft - 1;
        while (beforeParen >= 0 && isWsChar(text[beforeParen]!)) beforeParen--;
        if (
          beforeParen >= 0 &&
          (text[beforeParen] === '=' ||
            text[beforeParen] === ':' ||
            text[beforeParen] === '(' ||
            text[beforeParen] === ',')
        ) {
          return true;
        }
      }
      paramStart = innerLeft;
    } else if (isIdentChar(text[p]!)) {
      let k = p;
      while (k > 0 && isIdentChar(text[k - 1]!)) k--;
      if (!isIdentStart(text[k]!)) continue;
      paramStart = k;
    } else {
      continue;
    }

    let left = paramStart - 1;
    while (left >= 0 && isWsChar(text[left]!)) left--;
    if (left < 0) continue;

    let hadGeneric = false;
    let afterGenericLeft = left;
    if (text[left] === '>') {
      let lt = -1;
      for (let k = left - 1; k >= 0 && text[k] !== '\n'; k--) {
        if (text[k] === '>') break;
        if (text[k] === '<') {
          lt = k;
          break;
        }
      }
      if (lt !== -1) {
        hadGeneric = true;
        afterGenericLeft = lt - 1;
        while (afterGenericLeft >= 0 && isWsChar(text[afterGenericLeft]!)) {
          afterGenericLeft--;
        }
      }
    }

    const checkPrefix = (
      endPos: number,
      allowExportAndReturn: boolean,
    ): boolean => {
      let cur = endPos;
      if (cur < 0) return false;
      const asyncStart = matchWordEndingAt(cur, 'async');
      if (asyncStart !== -1 && cur + 1 < len && isWsChar(text[cur + 1]!)) {
        cur = asyncStart - 1;
        while (cur >= 0 && isWsChar(text[cur]!)) cur--;
        if (cur < 0) return false;
      }

      if (allowExportAndReturn) {
        const retStart = matchWordEndingAt(cur, 'return');
        if (retStart !== -1 && cur + 1 < len && isWsChar(text[cur + 1]!)) {
          return true;
        }
        const defStart = matchWordEndingAt(cur, 'default');
        if (defStart !== -1 && cur + 1 < len && isWsChar(text[cur + 1]!)) {
          let expEnd = defStart - 1;
          while (expEnd >= 0 && isWsChar(text[expEnd]!)) expEnd--;
          const expStart = matchWordEndingAt(expEnd, 'export');
          if (expStart !== -1 && expEnd + 1 < defStart) {
            return true;
          }
        }
      }

      if (text[cur] === '=') {
        let segStart = cur - 1;
        while (
          segStart >= 0 &&
          text[segStart] !== '=' &&
          text[segStart] !== '\n'
        ) {
          segStart--;
        }
        const seg = text.slice(segStart + 1, cur);
        if (
          /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*$/.test(seg) ||
          /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*:\s*\S/.test(seg)
        ) {
          return true;
        }
      }
      return false;
    };

    if (
      (hadGeneric && checkPrefix(afterGenericLeft, false)) ||
      checkPrefix(left, true)
    ) {
      return true;
    }
  }
  return false;
}

// Single-pass linear O(N) equivalent of `/(?:^|[^:\w/])\/[/*][^\n]*;/`.
function hasCommentWithSemicolon(text: string): boolean {
  let sawCommentOnLine = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\n') {
      sawCommentOnLine = false;
    } else if (sawCommentOnLine) {
      if (ch === ';') return true;
    } else if (
      ch === '/' &&
      i + 1 < text.length &&
      (text[i + 1] === '/' || text[i + 1] === '*') &&
      (i === 0 ||
        text[i - 1] === '\n' ||
        (text[i - 1] !== ':' &&
          text[i - 1] !== '/' &&
          !isWordChar(text[i - 1]!)))
    ) {
      sawCommentOnLine = true;
      i++;
    }
  }
  return false;
}

function hasCodeSyntax(
  transcript: string,
  keyset: ReadonlySet<string>,
): boolean {
  // Defense-in-depth prefix cap on top of linear O(N) scanners below.
  const guardText =
    transcript.length > MAX_ECHO_GUARD_CHARS
      ? transcript.slice(0, MAX_ECHO_GUARD_CHARS)
      : transcript;
  if (!/[{}[\]]/.test(guardText)) {
    return false;
  }
  if (/[:=]\s*[[{]\s*['"`]/.test(guardText)) {
    return true;
  }
  if (hasArrowSyntax(guardText) || hasCommentWithSemicolon(guardText)) {
    return true;
  }
  // Counts `key: 'value'` / `key = "value"` assignments: an unquoted key with a
  // quoted value, terminated by ; } or ]. Two or more read as a code manifest.
  const quotedAssignRe =
    /(?:^|[\s;{,])[A-Za-z_$][\w$]*\s*[:=]\s*['"`][^'"`\n]+['"`](?=\s*[;}\]])/g;
  let quotedValueAssignments = 0;
  for (const _match of guardText.matchAll(quotedAssignRe)) {
    quotedValueAssignments++;
    if (quotedValueAssignments >= 2) {
      return true;
    }
  }

  const len = guardText.length;
  const braceDepth = new Int32Array(len);
  const enclosingBrace = new Int32Array(len);
  const openBraces: number[] = [];
  const openAngles: number[] = [];
  const matchingAngleClose = new Map<number, number>();
  let depth = 0;
  for (let i = 0; i < len; i++) {
    braceDepth[i] = depth;
    enclosingBrace[i] =
      openBraces.length > 0 ? openBraces[openBraces.length - 1]! : -1;
    const ch = guardText[i];
    if (ch === '{') {
      openBraces.push(i);
      depth++;
      openAngles.length = 0;
    } else if (ch === '}') {
      openBraces.pop();
      depth = Math.max(0, depth - 1);
      openAngles.length = 0;
    } else if (ch === ';' || ch === '\n') {
      openAngles.length = 0;
    } else if (ch === '<') {
      openAngles.push(i);
    } else if (ch === '>' && (i === 0 || guardText[i - 1] !== '=')) {
      const open = openAngles.pop();
      if (open !== undefined) {
        matchingAngleClose.set(open, i);
      }
    }
  }

  if (
    hasTypedFieldDeclarations(guardText, braceDepth, matchingAngleClose, keyset)
  ) {
    return true;
  }

  // Two quoted-value assignments inside one brace block read as an object
  // literal. Count boundary-anchored pairs (linear) grouped by their enclosing
  // '{' rather than a filler+key regex; use a lookahead for the delimiter so
  // compact pairs like `{"a":"1","b":"2"}` do not consume the next pair's `,`.
  const objectPairRe =
    /(?:^|[\s;{,])(?:['"`][^'"`\n]+['"`]|[A-Za-z_$][\w$-]*)\s*:\s*['"`][^'"`\n]+['"`](?=\s*[,;}])/g;
  const pairsPerBrace = new Map<number, number>();
  for (const match of guardText.matchAll(objectPairRe)) {
    const start = match.index ?? 0;
    const keyPos = /[\s;{,]/.test(match[0][0] ?? '') ? start + 1 : start;
    const enc = enclosingBrace[keyPos] ?? -1;
    if (enc < 0) continue;
    const count = (pairsPerBrace.get(enc) ?? 0) + 1;
    if (count >= 2) {
      return true;
    }
    pairsPerBrace.set(enc, count);
  }
  return false;
}

/**
 * On non-speech audio (silence/noise) Qwen-ASR can hallucinate the keyterm
 * context back as the transcript. Detect that — a multi-word result whose tokens
 * are almost entirely keyterms — so the bias list never lands in the prompt.
 * Short results are left alone so genuine terse utterances ("grep regex") pass.
 */
export function isKeytermEcho(
  transcript: string,
  keytermsContext?: string,
): boolean {
  if (!keytermsContext) {
    return false;
  }
  const tokens = tokenize(transcript);
  if (tokens.length < 4) {
    return false;
  }
  const keyset = new Set(tokenize(keytermsContext));
  if (keyset.size === 0) {
    return false;
  }
  let overlap = 0;
  const matchedUnique = new Set<string>();
  for (const token of tokens) {
    if (keyset.has(token)) {
      overlap++;
      matchedUnique.add(token);
    }
  }
  const transcriptRatio = overlap / tokens.length;
  const keytermRatio = overlap / keyset.size;
  const uniqueMatched = matchedUnique.size;
  const uniqueKeytermRatio = uniqueMatched / keyset.size;
  const isDirectEcho =
    overlap >= MIN_KEYTERM_ECHO_TOKENS &&
    transcriptRatio >= 0.9 &&
    (keytermRatio >= MIN_KEYTERM_SET_ECHO_RATIO ||
      overlap >= MIN_ABSOLUTE_KEYTERM_ECHO_TOKENS);
  const isWrappedEcho =
    !isDirectEcho &&
    keyset.size >= MIN_WRAPPED_ECHO_KEYSET_SIZE &&
    uniqueMatched >= MIN_WRAPPED_ECHO_UNIQUE_TOKENS &&
    uniqueKeytermRatio >= MIN_WRAPPED_ECHO_UNIQUE_RATIO &&
    (transcriptRatio >= MIN_WRAPPED_ECHO_TRANSCRIPT_RATIO ||
      hasCodeSyntax(transcript, keyset));
  const isEcho = isDirectEcho || isWrappedEcho;
  if (isEcho) {
    const branch = isDirectEcho
      ? keytermRatio >= MIN_KEYTERM_SET_ECHO_RATIO
        ? 'ratio'
        : 'absolute'
      : 'wrapped';
    debugLogger.debug(
      `[voice] dropped likely keyterm echo (${branch}): overlap=${overlap} uniqueMatched=${uniqueMatched} keysetSize=${keyset.size} transcriptRatio=${transcriptRatio.toFixed(2)} keytermRatio=${keytermRatio.toFixed(2)} uniqueKeytermRatio=${uniqueKeytermRatio.toFixed(2)} text="${transcript}"`,
    );
  }
  return isEcho;
}

function readAsciiFourCC(data: Uint8Array, offset: number): string {
  return String.fromCharCode(
    data[offset]!,
    data[offset + 1]!,
    data[offset + 2]!,
    data[offset + 3]!,
  );
}

function isSilentPcm16Wav(audio: RecordedVoiceAudio): boolean {
  const mediaType = audio.mimeType.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'audio/wav') {
    return false;
  }
  const { data } = audio;
  if (data.byteLength < WAV_HEADER_MIN_BYTES + MIN_SILENT_WAV_DATA_BYTES) {
    return false;
  }
  if (
    readAsciiFourCC(data, 0) !== 'RIFF' ||
    readAsciiFourCC(data, 8) !== 'WAVE'
  ) {
    return false;
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let hasValidPcm16Fmt = false;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= data.byteLength) {
    const chunkId = readAsciiFourCC(data, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkDataOffset = offset + 8;
    if (chunkDataOffset + chunkSize > data.byteLength) {
      return false;
    }
    if (chunkId === 'fmt ') {
      if (chunkSize < 16) {
        return false;
      }
      const audioFormat = view.getUint16(chunkDataOffset, true);
      const bitsPerSample = view.getUint16(chunkDataOffset + 14, true);
      if (audioFormat !== 1 || bitsPerSample !== 16) {
        return false;
      }
      hasValidPcm16Fmt = true;
    } else if (chunkId === 'data') {
      if (dataOffset !== -1) {
        return false;
      }
      dataOffset = chunkDataOffset;
      dataSize = chunkSize;
    }
    offset = chunkDataOffset + chunkSize + (chunkSize & 1);
  }

  if (
    !hasValidPcm16Fmt ||
    dataOffset === -1 ||
    dataSize < MIN_SILENT_WAV_DATA_BYTES ||
    dataSize % 2 !== 0
  ) {
    return false;
  }

  const dataEnd = dataOffset + dataSize;
  for (let pos = dataOffset; pos < dataEnd; pos += 2) {
    const sample = view.getInt16(pos, true);
    const abs = sample < 0 ? -sample : sample;
    if (abs > SILENT_WAV_MAX_PEAK) {
      return false;
    }
  }
  return true;
}

// Qwen-ASR caps each audio file at 10 MB / 5 minutes. Our 16 kHz mono 16-bit WAV
// is ~32 KB/s, so guard before encoding to give a clear error on overlong holds.
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_TRANSCRIPTION_ERROR_LENGTH = 200;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sanitizeVoiceErrorMessage(
  raw: string,
  apiKey?: string,
): string {
  let redacted = raw
    .replace(
      /Authorization:\s*(?:Bearer|ApiKey|Basic|Token)?\s*\S+/gi,
      'Authorization: [REDACTED]',
    )
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:api[-_ ]?key|token|secret)=\S+/gi, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._-]{4,}\b/g, '[REDACTED]');
  if (apiKey) {
    redacted = redacted.replace(
      new RegExp(escapeRegExp(apiKey), 'g'),
      '[REDACTED]',
    );
  }
  return redacted.length > MAX_TRANSCRIPTION_ERROR_LENGTH
    ? `${redacted.slice(0, MAX_TRANSCRIPTION_ERROR_LENGTH)}...`
    : redacted;
}

function inputAudioFormat(mimeType: string): string {
  const subtype = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return subtype.startsWith('audio/')
    ? subtype.slice('audio/'.length) || 'wav'
    : 'wav';
}

function transcriptionAbortSignal(abortSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(INFERENCE_TIMEOUT_MS);
  return abortSignal
    ? AbortSignal.any([abortSignal, timeoutSignal])
    : timeoutSignal;
}

/**
 * Transcribe via the DashScope/Qwen-ASR OpenAI-compatible protocol: the audio
 * is sent as an `input_audio` chat message and the transcript comes back as the
 * assistant message content. (DashScope does NOT serve the Whisper-style
 * `/audio/transcriptions` endpoint — it 404s.) Keyterm biasing goes in a leading
 * system message with structured content; language/itn go in `asr_options`.
 */
async function transcribeViaQwenAsr(
  audio: RecordedVoiceAudio,
  voiceConfig: VoiceTranscriptionConfig,
  options: {
    language?: string;
    keytermsContext?: string;
    abortSignal?: AbortSignal;
    pinnedLookup?: VoicePinnedLookup;
    proxyUrl?: string;
    onEgress?: () => void;
    onUsage?: (usage: ProviderUsage, model: string) => void;
  },
  fetchFn: typeof fetch,
): Promise<string> {
  if (audio.data.byteLength > MAX_AUDIO_BYTES) {
    throw new Error(
      'Recording is too long for transcription (max ~5 minutes / 10 MB). Try a shorter dictation.',
    );
  }
  if (isSilentPcm16Wav(audio)) {
    debugLogger.debug(
      `[voice] skipped transcription for silent PCM16 WAV (${audio.data.byteLength} bytes)`,
    );
    return '';
  }
  const dataUrl = `data:${audio.mimeType};base64,${Buffer.from(audio.data).toString('base64')}`;

  const messages: unknown[] = [];
  if (options.keytermsContext) {
    messages.push({
      role: 'system',
      content: [{ type: 'text', text: options.keytermsContext }],
    });
  }
  messages.push({
    role: 'user',
    content: [
      {
        type: 'input_audio',
        input_audio: {
          data: dataUrl,
          format: inputAudioFormat(audio.mimeType),
        },
      },
    ],
  });

  const asrOptions: Record<string, unknown> = { enable_itn: true };
  if (options.language) {
    asrOptions['language'] = options.language;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (voiceConfig.apiKey) {
    headers['Authorization'] = `Bearer ${voiceConfig.apiKey}`;
  }

  const body = JSON.stringify({
    model: voiceConfig.model,
    messages,
    asr_options: asrOptions,
    ...(voiceConfig.subscription
      ? { modalities: ['text'], stream: false }
      : {}),
  });
  if (voiceConfig.subscription && Buffer.byteLength(body) > 8 * 1024 * 1024) {
    throw new Error(
      'Recording is too large for transcription (max 8 MiB request). Try a shorter dictation.',
    );
  }
  const request: RequestInit = {
    method: 'POST',
    headers,
    redirect: 'manual',
    body,
    signal: transcriptionAbortSignal(options.abortSignal),
  };

  let pinnedDispatcher:
    | { close(): Promise<void>; destroy(): Promise<void> }
    | undefined;
  let completed = false;
  let activeFetch: typeof fetch = fetchFn;
  if (options.pinnedLookup) {
    const undici = await loadUndici();
    const proxyUrl = normalizeProxyUrl(options.proxyUrl);
    const insecureTls = isTlsVerificationDisabled();
    const dispatcher = new undici.EnvHttpProxyAgent({
      ...(proxyUrl ? { httpProxy: proxyUrl, httpsProxy: proxyUrl } : {}),
      connect: {
        lookup: options.pinnedLookup,
        ...(insecureTls ? { rejectUnauthorized: false } : {}),
      },
      ...(insecureTls
        ? {
            requestTls: { rejectUnauthorized: false },
            proxyTls: { rejectUnauthorized: false },
          }
        : {}),
    });
    pinnedDispatcher = dispatcher;
    activeFetch = ((input, init) =>
      undici.fetch(input as never, {
        ...(init as Record<string, unknown>),
        dispatcher,
      }) as unknown as Promise<Response>) as typeof fetch;
  }

  let json: ChatCompletionResponse;
  try {
    let response: Response;
    try {
      options.onEgress?.();
      response = voiceConfig.subscription
        ? await fetchSubscriptionInference('voice', request, activeFetch)
        : await activeFetch(
            `${trimTrailingSlashes(voiceConfig.baseUrl)}/chat/completions`,
            request,
          );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new Error(
          `Voice transcription timed out after ${INFERENCE_TIMEOUT_MS / 1000}s. Check ASR service health and retry.`,
        );
      }
      throw error;
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Voice transcription request redirected.');
    }

    if (!response.ok) {
      let details = '';
      try {
        details = sanitizeVoiceErrorMessage(
          await response.text(),
          voiceConfig.apiKey,
        );
        completed = true;
      } catch {
        details = '';
      }
      if (/model_not_supported|unsupported model/i.test(details)) {
        throw new Error(
          'This voice model cannot be used for batch transcription. Use qwen3-asr-flash for batch or choose a realtime voice model such as qwen3-asr-flash-realtime / fun-asr-realtime / paraformer-realtime-v2.',
        );
      }
      const suffix = details ? `: ${details}` : '';
      throw new Error(
        `Voice transcription request failed (${response.status} ${response.statusText})${suffix}`,
      );
    }

    json = (await response.json()) as ChatCompletionResponse;
    completed = true;
  } finally {
    if (pinnedDispatcher) {
      await (
        completed ? pinnedDispatcher.close() : pinnedDispatcher.destroy()
      ).catch(() => {});
    }
  }
  const usage = parseProviderUsage(json.usage);
  if (usage) options.onUsage?.(usage, voiceConfig.model);
  const content = json.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error('Voice transcription response did not include text.');
  }
  const text = content.trim();
  // Drop the result if the model just echoed our keyterm bias back (happens on
  // non-speech audio) so the term list never gets inserted into the prompt.
  if (isKeytermEcho(text, options.keytermsContext)) {
    return '';
  }
  return text;
}

export async function transcribeVoiceAudio(
  audio: RecordedVoiceAudio,
  args: TranscribeVoiceAudioArgs,
): Promise<string> {
  const voiceConfig = resolveVoiceTranscriptionConfig(args);
  const pinnedLookup = await resolveVoiceBaseUrlNetworkAllowed(
    voiceConfig,
    args.lookupHost,
    args.abortSignal,
  );
  const fetchFn = args.fetchFn ?? fetch;
  const usePinnedLookup =
    args.fetchFn === undefined &&
    globalThis.fetch === defaultGlobalFetch &&
    pinnedLookup !== undefined;
  // Honor explicit `--proxy` (via `config.getProxy()`) and `settings.proxy`
  // alongside env vars so switching off the global dispatcher never bypasses
  // a configured proxy.
  const proxyUrl = usePinnedLookup
    ? args.config.getProxy?.()?.trim() || args.settings.merged.proxy
    : undefined;
  const language = resolveLanguageCode(readVoiceLanguage(args.settings));
  const keytermsContext = buildKeytermsContext(args.settings);

  const transport = voiceConfig.subscription
    ? 'qwen-asr-chat'
    : resolveVoiceTransport(voiceConfig.model);
  switch (transport) {
    case 'qwen-asr-chat':
      return transcribeViaQwenAsr(
        audio,
        voiceConfig,
        {
          language,
          keytermsContext,
          abortSignal: args.abortSignal,
          ...(usePinnedLookup ? { pinnedLookup } : {}),
          ...(proxyUrl ? { proxyUrl } : {}),
          ...(args.onEgress ? { onEgress: args.onEgress } : {}),
          ...(args.onUsage ? { onUsage: args.onUsage } : {}),
        },
        fetchFn,
      );
    case 'qwen-asr-realtime':
    case 'dashscope-task-realtime':
      throw new Error(
        `Voice model '${voiceConfig.model}' requires streaming transcription.`,
      );
    case 'unsupported':
    default:
      throw new Error(
        `Voice model '${voiceConfig.model}' is not a supported transcription model.`,
      );
  }
}
