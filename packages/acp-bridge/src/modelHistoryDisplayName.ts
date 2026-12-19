/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const BLOCKED_SCHEMES = new Set([
  'data',
  'file',
  'ftp',
  'ftps',
  'git',
  'gopher',
  'http',
  'https',
  'ldap',
  'mailto',
  'nfs',
  's3',
  'smb',
  'ssh',
  'tel',
  'urn',
  'webdav',
  'ws',
  'wss',
]);
const KNOWN_TAGS = new Set([
  'alpha',
  'base',
  'beta',
  'chat',
  'default',
  'dev',
  'fast',
  'flash',
  'free',
  'instruct',
  'large',
  'latest',
  'max',
  'medium',
  'mini',
  'online',
  'open',
  'preview',
  'pro',
  'public',
  'rc',
  'reasoning',
  'small',
  'stable',
  'thinking',
  'turbo',
]);
const NUMERIC_TAG = /^(?:v?\d+(?:\.\d+)+(?:-[a-z0-9]+)*|\d+[a-z][a-z0-9-]*)$/i;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){1,3}(?:[/:]|$)/;
const EMBEDDED_IPV4 = /(?:^|[^\d])\d{1,3}(?:\.\d{1,3}){3}(?:[^\d]|$)/;
const LOCALHOST = /(?:^|[^a-z0-9-])localhost(?:$|[^a-z0-9-])/i;

function isSafeTagSuffix(suffix: string): boolean {
  return NUMERIC_TAG.test(suffix) || KNOWN_TAGS.has(suffix.toLowerCase());
}

function isBlockedSchemePrefix(prefix: string): boolean {
  const lower = prefix.toLowerCase();
  if (lower.includes('+') || BLOCKED_SCHEMES.has(lower)) return true;
  const head = lower.split('-')[0] ?? '';
  return BLOCKED_SCHEMES.has(head);
}

export function isSafeModelHistoryName(name: string): boolean {
  if (name.length === 0 || name.length > 128) return false;
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
    if ('<>@%\\'.includes(ch)) return false;
  }
  if (name.includes('//') || name.startsWith('/') || name.endsWith('/'))
    return false;
  if (IPV4.test(name) || EMBEDDED_IPV4.test(name)) return false;
  if (/\.[a-z]/i.test(name) || LOCALHOST.test(name)) return false;
  const colon = name.indexOf(':');
  if (colon !== -1) {
    if (
      isBlockedSchemePrefix(name.slice(0, colon)) ||
      !isSafeTagSuffix(name.slice(colon + 1))
    ) {
      return false;
    }
  }
  return true;
}
