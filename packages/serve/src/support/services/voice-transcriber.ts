/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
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
const debugLogger = createDebugLogger('VOICE_TRANSCRIBER');
const voiceDnsAllowCache = new Map<string, number>();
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

function isCachedAllowedVoiceDns(cacheKey: string, now: number): boolean {
  const expiresAt = voiceDnsAllowCache.get(cacheKey);
  if (expiresAt === undefined) {
    return false;
  }
  if (expiresAt <= now) {
    voiceDnsAllowCache.delete(cacheKey);
    return false;
  }
  return true;
}

function recordAllowedVoiceDns(cacheKey: string, now: number): void {
  if (voiceDnsAllowCache.has(cacheKey)) {
    voiceDnsAllowCache.delete(cacheKey);
  } else if (voiceDnsAllowCache.size >= DNS_ALLOW_CACHE_MAX_ENTRIES) {
    for (const [key, expiresAt] of voiceDnsAllowCache) {
      if (expiresAt <= now) {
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
  voiceDnsAllowCache.set(cacheKey, now + DNS_ALLOW_CACHE_TTL_MS);
}

export async function assertVoiceBaseUrlNetworkAllowed(
  voiceConfig: VoiceTranscriptionConfig,
  lookupHost?: VoiceHostLookup,
  abortSignal?: AbortSignal,
): Promise<void> {
  const hostname = normalizeHostname(new URL(voiceConfig.baseUrl).hostname);
  const dnsFailureMessage = `Voice model '${voiceConfig.model}': DNS lookup failed for ${hostname}. Cannot verify network safety.`;
  if (isLoopbackHost(hostname)) {
    return;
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
    return;
  }
  if (abortSignal?.aborted) {
    throw abortSignal.reason instanceof Error
      ? abortSignal.reason
      : new Error('Voice request was aborted.');
  }
  const useCache = lookupHost === undefined;
  const cacheKey = `${hostname}|${voiceConfig.allowInsecureBaseUrl ? '1' : '0'}`;
  if (useCache && isCachedAllowedVoiceDns(cacheKey, Date.now())) {
    return;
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
  if (
    records.some(
      (record) =>
        isAlwaysBlockedVoiceAddress(record.address) ||
        (!voiceConfig.allowInsecureBaseUrl &&
          isPrivateNetworkIp(record.address)),
    )
  ) {
    throw new Error(
      records.some((record) => isLoopbackVoiceAddress(record.address))
        ? `Voice model '${voiceConfig.model}' resolved to a loopback address. Loopback DNS results are always blocked; to use a local ASR endpoint, configure an explicit loopback baseUrl: http://localhost, http://127.0.0.1, or http://[::1].`
        : voiceConfig.allowInsecureBaseUrl &&
            records.some((record) =>
              isAlwaysBlockedVoiceAddress(record.address),
            )
          ? `Voice model '${voiceConfig.model}' resolved to an address that is always blocked (metadata, link-local, or transition range), even when the baseUrl is listed in security.allowedInsecureVoiceBaseUrls.`
          : `Voice model '${voiceConfig.model}' resolved to a private-network address.`,
    );
  }
  if (useCache) {
    recordAllowedVoiceDns(cacheKey, Date.now());
  }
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
  const knownTypeAtom =
    '(?:readonly[ \\t]+)?(?:string|number|boolean|unknown|any|object|never|void|bigint|symbol|null|undefined)(?:\\[\\])?';
  // The generic body excludes | and & so a pipe chain cannot be partitioned
  // ambiguously by the union star below (exponential backtracking). Keeping
  // <> allowed preserves nested generics (Foo<Bar<Baz>>); the deliberate
  // trade-off is that a union *inside* the brackets (Map<string|number, Cfg>)
  // no longer matches — pinned as explicit negatives in the echo corpus.
  const customTypeAtom =
    '(?:readonly[ \\t]+)?[A-Z][A-Za-z0-9_$]*(?:<[^;{}\\n|&]*>)?(?:\\[\\])?';
  const anyTypeAtom = `(?:${knownTypeAtom}|${customTypeAtom})`;
  const fieldRe = (firstType: string) =>
    new RegExp(
      `(?:^|[\\s;,{])(?:['"\`]([^'"\`\\n]+)['"\`]|([A-Za-z_$][\\w$]*))[ \\t]*(?:\\?[ \\t]*)?:[ \\t]*${firstType}(?:[ \\t]*[|&][ \\t]*${anyTypeAtom})*(?=\\s*(?:[;},]|$))`,
      'gm',
    );
  const knownFieldRe = fieldRe(knownTypeAtom);
  const customFieldRe = fieldRe(customTypeAtom);
  // The code-shape guard only needs a bounded prefix; the ratio checks above
  // already use the full transcript. See MAX_ECHO_GUARD_CHARS.
  const guardText =
    transcript.length > MAX_ECHO_GUARD_CHARS
      ? transcript.slice(0, MAX_ECHO_GUARD_CHARS)
      : transcript;
  const braceDepth: number[] = [];
  const enclosingBrace: number[] = [];
  const openBraces: number[] = [];
  let depth = 0;
  for (let i = 0; i < guardText.length; i++) {
    braceDepth.push(depth);
    enclosingBrace.push(
      openBraces.length ? openBraces[openBraces.length - 1]! : -1,
    );
    if (guardText[i] === '{') {
      openBraces.push(i);
      depth++;
    } else if (guardText[i] === '}') {
      openBraces.pop();
      depth = Math.max(0, depth - 1);
    }
  }
  const inBraces = (match: RegExpExecArray) =>
    (braceDepth[(match.index ?? 0) + 1] ?? 0) > 0;
  const knownFields = Array.from(guardText.matchAll(knownFieldRe)).filter(
    inBraces,
  ).length;
  const bareSingleHump = /:[ \t]*(?:readonly[ \t]+)?[A-Z][a-z0-9_$]*\s*$/;
  const customFields = Array.from(guardText.matchAll(customFieldRe)).filter(
    (match) => {
      if (!inBraces(match)) return false;
      const key = (match[1] ?? match[2] ?? '').toLowerCase();
      const end = (match.index ?? 0) + match[0].length;
      return !(
        bareSingleHump.test(match[0]) &&
        !keyset.has(key) &&
        /^\s*,/.test(guardText.slice(end))
      );
    },
  ).length;
  const hasFieldDeclarations = knownFields + customFields >= 2;
  // Two quoted-value assignments inside one brace block read as an object
  // literal. Count boundary-anchored pairs (linear) grouped by their enclosing
  // '{' rather than a filler+key regex: the old `[^{}]*` filler could end at
  // any of N positions and the key then re-scanned the remainder at each split,
  // which is quadratic on a long identifier run.
  const objectPairRe =
    /(?:^|[\s;{,])(?:['"`][^'"`\n]+['"`]|[A-Za-z_$][\w$-]*)\s*:\s*['"`][^'"`\n]+['"`]\s*[,;}]/g;
  const pairsPerBrace = new Map<number, number>();
  let objectLiteralPairs = false;
  for (const match of guardText.matchAll(objectPairRe)) {
    const start = match.index ?? 0;
    const keyPos = /[\s;{,]/.test(match[0][0] ?? '') ? start + 1 : start;
    const enc = enclosingBrace[keyPos] ?? -1;
    if (enc < 0) continue;
    const count = (pairsPerBrace.get(enc) ?? 0) + 1;
    if (count >= 2) {
      objectLiteralPairs = true;
      break;
    }
    pairsPerBrace.set(enc, count);
  }
  // Counts `key: 'value'` / `key = "value"` assignments: an unquoted key with a
  // quoted value, terminated by ; } or ]. Two or more read as a code manifest.
  const quotedValueAssignments =
    guardText.match(
      /(?:^|[\s;{,])[A-Za-z_$][\w$]*\s*[:=]\s*['"`][^'"`\n]+['"`]\s*[;}\]]/g,
    )?.length ?? 0;
  const hasCodeSyntax =
    /[{}[\]]/.test(guardText) &&
    (/(?:[:=]\s*[[{]\s*['"`]|\b(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*:\s*[^=\n\s](?:[^=\n]*[^=\n\s])?)?\s*=\s*(?:async\s+)?(?:<[^>\n]*>\s*)?(?:\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*=>|\bexport\s+default\s+(?:async\s+)?(?:\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*=>|\breturn\s+(?:async\s+)?(?:\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*=>|[=:(,]\s*\([^()\n]*\)\s*=>[^\n;]*;|=>\s*[{[])/.test(
      guardText,
    ) ||
      hasFieldDeclarations ||
      objectLiteralPairs ||
      quotedValueAssignments >= 2 ||
      /(?:^|[^:\w/])\/[/*][^\n]*;/.test(guardText));
  const isWrappedEcho =
    keyset.size >= MIN_WRAPPED_ECHO_KEYSET_SIZE &&
    uniqueMatched >= MIN_WRAPPED_ECHO_UNIQUE_TOKENS &&
    uniqueKeytermRatio >= MIN_WRAPPED_ECHO_UNIQUE_RATIO &&
    (transcriptRatio >= MIN_WRAPPED_ECHO_TRANSCRIPT_RATIO || hasCodeSyntax);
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

  let response: Response;
  try {
    options.onEgress?.();
    response = voiceConfig.subscription
      ? await fetchSubscriptionInference('voice', request, fetchFn)
      : await fetchFn(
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
    throw new Error('Voice transcription request redirected.');
  }

  if (!response.ok) {
    let details = '';
    try {
      details = sanitizeVoiceErrorMessage(
        await response.text(),
        voiceConfig.apiKey,
      );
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

  const json = (await response.json()) as ChatCompletionResponse;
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
  await assertVoiceBaseUrlNetworkAllowed(
    voiceConfig,
    args.lookupHost,
    args.abortSignal,
  );
  const fetchFn = args.fetchFn ?? fetch;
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
