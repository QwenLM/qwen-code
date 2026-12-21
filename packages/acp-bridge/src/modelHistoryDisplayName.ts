/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const ALLOWED_CHARS = new Set(
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .,:/_()-[]',
);
const MODEL_FAMILIES = new Set([
  'all',
  'anthropic',
  'aya',
  'azure',
  'baichuan',
  'bakllava',
  'bedrock',
  'bespoke',
  'bge',
  'chatglm',
  'claude',
  'codegeex',
  'codegemma',
  'codellama',
  'codestral',
  'codeqwen',
  'command',
  'dashscope',
  'dbrx',
  'deepinfra',
  'deepseek',
  'devstral',
  'dolphin',
  'doubao',
  'duckdb',
  'ernie',
  'everything',
  'exaone',
  'falcon',
  'fireworks',
  'gemini',
  'gemma',
  'glm',
  'google',
  'gpt',
  'granite',
  'groq',
  'grok',
  'haiku',
  'hermes',
  'hf',
  'huggingface',
  'hunyuan',
  'internlm',
  'kimi',
  'llama',
  'llava',
  'lmstudio',
  'magistral',
  'marco',
  'mathstral',
  'meditron',
  'medllama',
  'megadolphin',
  'meta',
  'minicpm',
  'minimax',
  'mistral',
  'mixtral',
  'model',
  'modelscope',
  'moondream',
  'mxbai',
  'neural',
  'nomic',
  'notus',
  'olmo',
  'internvl',
  'nous',
  'nova',
  'numina',
  'o1',
  'o3',
  'o4',
  'ollama',
  'openai',
  'openchat',
  'opencoder',
  'openhermes',
  'openrouter',
  'opus',
  'orca',
  'pangu',
  'perplexity',
  'phind',
  'phi',
  'qwen',
  'qwq',
  'reflection',
  'samantha',
  'siliconflow',
  'smallthinker',
  'smollm',
  'snowflake',
  'solar',
  'sonnet',
  'spark',
  'sqlcoder',
  'stable',
  'stablelm',
  'starling',
  'starcoder',
  'thebloke',
  'tinyllama',
  'together',
  'vertex',
  'vicuna',
  'vllm',
  'wizard',
  'wizardcoder',
  'wizardlm',
  'yi',
  'zephyr',
]);
const TAG_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BRACKET_PREFIX = /^\[[A-Za-z0-9][A-Za-z0-9 ._-]*\] /;
const PAREN_SUFFIX = /^([^()]+) \(([^()]+)\)$/;
const NUMERIC_SEGMENT = '(?:0[xX][0-9a-fA-F]+|\\d+)';
const WHOLE_DOTTED = new RegExp(
  `^${NUMERIC_SEGMENT}(?:\\.${NUMERIC_SEGMENT})+\\.?$`,
);
const FOUR_DOTTED = new RegExp(
  `${NUMERIC_SEGMENT}(?:\\.${NUMERIC_SEGMENT}){3}`,
);
const LOCALHOST = /(?:^|[^a-z0-9-])localhost(?:$|[^a-z0-9-])/i;

function familyCandidates(label: string): string[] {
  const token = /^[a-z0-9]+/i.exec(label.toLowerCase())?.[0] ?? '';
  if (!token) return [];
  const letters = token.replace(/\d+$/, '');
  return letters && letters !== token ? [token, letters] : [token];
}

function hasModelFamily(label: string): boolean {
  return familyCandidates(label).some((family) => MODEL_FAMILIES.has(family));
}

function hasAddressShape(label: string): boolean {
  if (label.includes('//') || label.startsWith('/') || label.endsWith('/'))
    return true;
  if (WHOLE_DOTTED.test(label) || FOUR_DOTTED.test(label)) return true;
  if (/\.[a-z]/i.test(label) || LOCALHOST.test(label)) return true;
  return false;
}

function isSafeLabelContent(label: string): boolean {
  if (!label || label !== label.trim()) return false;
  if (label.includes('..') || label.endsWith('.')) return false;
  if (hasAddressShape(label)) return false;
  if (label.includes('(') || label.includes(')')) {
    const paren = PAREN_SUFFIX.exec(label);
    if (!paren) return false;
    return (
      isSafeLabelContent(paren[1].trim()) && isSafeLabelContent(paren[2].trim())
    );
  }
  if (label.includes('[') || label.includes(']')) return false;
  const slashParts = label.split('/');
  if (slashParts.length > 2) return false;
  if (slashParts.length === 2) {
    const [provider, model] = slashParts;
    if (
      !provider ||
      !model ||
      !hasModelFamily(provider) ||
      WHOLE_DOTTED.test(model)
    )
      return false;
  }
  const colon = label.indexOf(':');
  if (colon !== -1) {
    const prefix = label.slice(0, colon);
    const suffix = label.slice(colon + 1);
    if (
      !TAG_TOKEN.test(suffix) ||
      /^\d+$/.test(suffix) ||
      (WHOLE_DOTTED.test(suffix) && !/^\d\.\d{1,2}$/.test(suffix)) ||
      !hasModelFamily(prefix)
    ) {
      return false;
    }
  }
  return true;
}

export function isSafeModelHistoryName(name: string): boolean {
  if (name.length === 0 || name.length > 128) return false;
  for (const ch of name) {
    if (!ALLOWED_CHARS.has(ch)) return false;
  }
  if (name.includes('[') || name.includes(']')) {
    const match = BRACKET_PREFIX.exec(name);
    if (!match || hasAddressShape(name)) return false;
    const provider = name.slice(1, match[0].length - 2).trim();
    return (
      isSafeLabelContent(provider) &&
      isSafeLabelContent(name.slice(match[0].length))
    );
  }
  return isSafeLabelContent(name);
}
