/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const ALLOWED_CHARS = new Set(
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .,:/_()-[]',
);
const MODEL_PREFIXES = new Set([
  'anthropic',
  'azure',
  'baichuan',
  'claude',
  'deepseek',
  'doubao',
  'ernie',
  'gemini',
  'gemma',
  'glm',
  'google',
  'gpt',
  'grok',
  'haiku',
  'hunyuan',
  'internlm',
  'kimi',
  'llama',
  'meta',
  'minimax',
  'mistral',
  'mixtral',
  'model',
  'nova',
  'o1',
  'o3',
  'o4',
  'ollama',
  'openai',
  'opus',
  'phi',
  'qwen',
  'sonnet',
  'spark',
  'yi',
]);
const TAG_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BRACKET_PREFIX = /^\[[A-Za-z0-9][A-Za-z0-9 ._-]*\] /;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){1,3}(?:[/:]|$)/;
const EMBEDDED_IPV4 = /(?:^|[^\d])\d{1,3}(?:\.\d{1,3}){3}(?:[^\d]|$)/;
const LOCALHOST = /(?:^|[^a-z0-9-])localhost(?:$|[^a-z0-9-])/i;

export function isSafeModelHistoryName(name: string): boolean {
  if (name.length === 0 || name.length > 128) return false;
  for (const ch of name) {
    if (!ALLOWED_CHARS.has(ch)) return false;
  }
  if ((name.includes('[') || name.includes(']')) && !BRACKET_PREFIX.test(name))
    return false;
  if (name.includes('//') || name.startsWith('/') || name.endsWith('/'))
    return false;
  if (IPV4.test(name) || EMBEDDED_IPV4.test(name)) return false;
  if (/\.[a-z]/i.test(name) || LOCALHOST.test(name)) return false;
  const colon = name.indexOf(':');
  if (colon !== -1) {
    const prefix = name.slice(0, colon);
    if (
      !prefix.includes('/') &&
      !prefix.includes('.') &&
      !/\d/.test(prefix) &&
      !MODEL_PREFIXES.has(prefix.toLowerCase())
    ) {
      return false;
    }
    const suffix = name.slice(colon + 1);
    if (!TAG_TOKEN.test(suffix) || /^\d+$/.test(suffix)) return false;
  }
  return true;
}
