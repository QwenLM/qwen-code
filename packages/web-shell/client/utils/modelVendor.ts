/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type ModelVendor =
  | 'qwen'
  | 'deepseek'
  | 'anthropic'
  | 'openai'
  | 'gemini'
  | 'zhipu'
  | 'moonshot'
  | 'minimax'
  | 'xai'
  | 'mistral'
  | 'meta'
  | 'doubao'
  | 'hunyuan';

export interface ModelVendorHints {
  readonly id: string;
  readonly label?: string;
  readonly authType?: string;
  readonly baseUrl?: string;
  readonly envKey?: string;
}

const FAMILY_PATTERNS: ReadonlyArray<readonly [ModelVendor, RegExp]> = [
  ['qwen', /^(qwen|qwq|qvq|tongyi)/],
  ['deepseek', /^deepseek/],
  ['anthropic', /^(claude|anthropic)/],
  ['openai', /^(gpt|chatgpt|codex|openai)/],
  ['openai', /^o[134](?:$|[-._])/],
  ['gemini', /^(gemini|gemma|google)/],
  ['zhipu', /^(glm|chatglm|codegeex|zhipu|z-?ai)/],
  ['moonshot', /^(kimi|moonshot)/],
  ['minimax', /^(minimax|abab)/],
  ['xai', /^(grok|x-?ai)/],
  [
    'mistral',
    /^(mistral|mixtral|codestral|magistral|ministral|pixtral|devstral)/,
  ],
  ['meta', /^(llama|meta-llama)/],
  ['doubao', /^doubao/],
  ['hunyuan', /^(hunyuan|tencent)/],
];

const QWEN_HOSTS: readonly string[] = [
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
  'dashscope-us.aliyuncs.com',
  'maas.aliyuncs.com',
];

const HOST_VENDORS: ReadonlyArray<readonly [string, ModelVendor]> = [
  ['deepseek.com', 'deepseek'],
  ['anthropic.com', 'anthropic'],
  ['openai.com', 'openai'],
  ['googleapis.com', 'gemini'],
  ['google.com', 'gemini'],
  ['moonshot.ai', 'moonshot'],
  ['moonshot.cn', 'moonshot'],
  ['minimax.io', 'minimax'],
  ['minimaxi.com', 'minimax'],
  ['z.ai', 'zhipu'],
  ['bigmodel.cn', 'zhipu'],
  ['x.ai', 'xai'],
  ['mistral.ai', 'mistral'],
  ['volces.com', 'doubao'],
  ['tencentcloudapi.com', 'hunyuan'],
];

const ENV_VENDORS: Readonly<Record<string, ModelVendor>> = {
  DASHSCOPE_API_KEY: 'qwen',
  BAILIAN_CODING_PLAN_API_KEY: 'qwen',
  BAILIAN_TOKEN_PLAN_API_KEY: 'qwen',
  QWENCLOUD_API_KEY: 'qwen',
  QWENCLOUD_TOKEN_PLAN_API_KEY: 'qwen',
  DEEPSEEK_API_KEY: 'deepseek',
  ANTHROPIC_API_KEY: 'anthropic',
  OPENAI_API_KEY: 'openai',
  GEMINI_API_KEY: 'gemini',
  GOOGLE_API_KEY: 'gemini',
  ZAI_API_KEY: 'zhipu',
  ZHIPU_API_KEY: 'zhipu',
  MOONSHOT_API_KEY: 'moonshot',
  MINIMAX_API_KEY: 'minimax',
  XAI_API_KEY: 'xai',
  MISTRAL_API_KEY: 'mistral',
  HUNYUAN_API_KEY: 'hunyuan',
  ARK_API_KEY: 'doubao',
};

function isHostOrSubdomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function familyCandidates(value: string): string[] {
  const stripped = value
    .trim()
    .replace(/\([^()]+\)$/, '')
    .replace(/^(?:\[[^\]]*\]\s*)+/, '')
    .trim()
    .toLowerCase();
  if (!stripped) return [];
  return [stripped, ...stripped.split('/').map((part) => part.trim())].filter(
    Boolean,
  );
}

function vendorFromFamily(hints: ModelVendorHints): ModelVendor | undefined {
  for (const raw of [hints.id, hints.label]) {
    if (!raw) continue;
    for (const candidate of familyCandidates(raw)) {
      for (const [vendor, pattern] of FAMILY_PATTERNS) {
        if (pattern.test(candidate)) return vendor;
      }
    }
  }
  return undefined;
}

function vendorFromBaseUrl(baseUrl: string | undefined) {
  if (!baseUrl) return undefined;
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (QWEN_HOSTS.some((domain) => isHostOrSubdomain(hostname, domain))) {
    return 'qwen' as const;
  }
  for (const [domain, vendor] of HOST_VENDORS) {
    if (isHostOrSubdomain(hostname, domain)) return vendor;
  }
  return undefined;
}

function vendorFromAuthType(authType: string | undefined) {
  // Protocol names (`openai`, `anthropic`) are also used by third-party
  // gateways, so only vendor-exclusive auth types may attribute a model.
  switch (authType) {
    case 'qwen-oauth':
    case 'qwen-subscription':
      return 'qwen' as const;
    case 'gemini':
    case 'vertex-ai':
      return 'gemini' as const;
    default:
      return undefined;
  }
}

function vendorFromEnvKey(envKey: string | undefined) {
  return envKey ? ENV_VENDORS[envKey.trim().toUpperCase()] : undefined;
}

export function resolveModelVendor(
  hints: ModelVendorHints,
): ModelVendor | undefined {
  const baseUrl = hints.baseUrl?.trim();
  return (
    vendorFromFamily(hints) ??
    vendorFromBaseUrl(baseUrl) ??
    // An explicit endpoint override may reuse a shared env var name while
    // serving an opaque model from a proxy, so envKey only applies without one.
    (baseUrl ? undefined : vendorFromEnvKey(hints.envKey)) ??
    vendorFromAuthType(hints.authType)
  );
}
