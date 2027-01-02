import { describe, it, expect, vi } from 'vitest';
import {
  normalize,
  tokenLimit,
  knownTokenLimit,
  hasExplicitOutputLimit,
  clampOutputTokensToWindow,
  outputClampMargin,
  defaultOutputCeiling,
  reconcileMaxTokens,
  DEFAULT_TOKEN_LIMIT,
  DEFAULT_OUTPUT_TOKEN_LIMIT,
  ESCALATED_MAX_TOKENS,
  MIN_CLAMPED_OUTPUT_TOKENS,
  OUTPUT_TOKEN_CEILING,
} from './tokenLimits.js';

vi.mock('../models/model-catalog.js', async (importOriginal) => {
  const entries: Record<string, { context?: number; output?: number }> = {
    'catalog-model': { context: 123_456, output: 7_890 },
    'qwen-catalog-context-only': { context: 50_000 },
    'qwen-catalog-tiny': { context: 5 },
    'qwen4-catalog-override': { context: 400_000 },
    // Commercial Qwen catalog entries must still obey endpoint gating on
    // custom/local baseUrls instead of short-circuiting to 1M.
    'qwen3-coder-plus': { context: 1_000_000 },
    'qwen3.7-plus': { context: 1_000_000 },
    // Live models.dev values for commercial-only ids whose real window sits
    // either side of the 256K family fallback.
    'qwen3.5-omni-flash': { context: 196_608 },
    'qwen3.7-flash': { context: 991_808 },
    // Spelling twins: `findTokenLimit` consults OUTPUT_PATTERNS against the
    // other spelling only when this one matched no row.
    'glm-4-7': { context: 200_000, output: 131_072 },
    'qwen3-8-max': { context: 262_144, output: 131_072 },
  };
  // Only the catalog read is stubbed; versionSpellingAlias is a pure string
  // rewrite, so the twin fallback sees the real rule.
  const { versionSpellingAlias } =
    await importOriginal<typeof import('../models/model-catalog.js')>();
  return {
    lookupModelCatalog: (model: string) => entries[model],
    versionSpellingAlias,
  };
});

describe('normalize', () => {
  it('keeps unrecognized batch routing tags out of token lookup', () => {
    expect(normalize('google/gemini-2.5-flash:batch')).toBe('batch');
    expect(
      knownTokenLimit('google/gemini-2.5-flash:batch', 'output'),
    ).toBeUndefined();
  });

  it('should lowercase and trim the model string', () => {
    expect(normalize('  GEMINI-1.5-PRO  ')).toBe('gemini-1.5-pro');
  });

  it('should strip provider prefixes', () => {
    expect(normalize('google/gemini-1.5-pro')).toBe('gemini-1.5-pro');
    expect(normalize('anthropic/claude-3.5-sonnet')).toBe('claude-3.5-sonnet');
  });

  it('should handle pipe and colon separators', () => {
    expect(normalize('qwen|qwen2.5:qwen2.5-1m')).toBe('qwen2.5-1m');
  });

  it('should keep the model name when the colon carries a variant tag', () => {
    // OpenRouter variants and Ollama / LM Studio tags put the colon on the
    // right of the model name — the opposite side from the `family:model`
    // form above — so the half worth keeping is the left one.
    expect(normalize('qwen/qwen3-coder:free')).toBe('qwen3-coder');
    expect(normalize('google/gemini-2.5-pro:online')).toBe('gemini-2.5-pro');
    expect(normalize('qwen/qwen3-coder:exacto')).toBe('qwen3-coder');
    expect(normalize('qwen2.5-coder:32b')).toBe('qwen2.5-coder');
    expect(normalize('llama3.1:8b-instruct-q4_k_m')).toBe('llama3.1');
    expect(normalize('qwen2.5-coder:latest')).toBe('qwen2.5-coder');
  });

  it('should collapse whitespace to a single hyphen', () => {
    expect(normalize('claude 3.5 sonnet')).toBe('claude-3.5-sonnet');
  });

  it('rewrites dotted-minor Claude aliases to the canonical hyphenated form', () => {
    expect(normalize('claude-opus-4.8')).toBe('claude-opus-4-8');
    // Multi-component and already-hyphenated-minor shapes fold too, so the
    // version parser and the limit tables agree on every alias shape.
    expect(normalize('claude-opus-4.8.0')).toBe('claude-opus-4-8');
    expect(normalize('claude-opus-4-8.0')).toBe('claude-opus-4-8-0');
    // Space-separated display names reach the rewrite (ws collapse runs first).
    expect(normalize('Claude Opus 4.8')).toBe('claude-opus-4-8');
    // Family-agnostic: a not-yet-enumerated family still folds instead of
    // collapsing to the bare family name.
    expect(normalize('claude-newfam-5.1')).toBe('claude-newfam-5-1');
  });

  it('should remove date and version suffixes', () => {
    expect(normalize('gemini-1.5-pro-20250219')).toBe('gemini-1.5-pro');
    expect(normalize('gpt-4o-mini-v1')).toBe('gpt-4o-mini');
    expect(normalize('claude-3.7-sonnet-20240715')).toBe('claude-3.7-sonnet');
    expect(normalize('gpt-4.1-latest')).toBe('gpt-4.1');
    expect(normalize('gemini-2.0-flash-preview-20250520')).toBe(
      'gemini-2.0-flash',
    );
  });

  it('should remove quantization and numeric suffixes', () => {
    expect(normalize('qwen3-coder-7b-4bit')).toBe('qwen3-coder-7b');
    expect(normalize('llama-4-scout-int8')).toBe('llama-4-scout');
    expect(normalize('mistral-large-2-bf16')).toBe('mistral-large-2');
    expect(normalize('deepseek-v3.1-q4')).toBe('deepseek-v3.1');
    expect(normalize('qwen2.5-quantized')).toBe('qwen2.5');
  });

  it('should handle a combination of normalization rules', () => {
    expect(normalize('  Google/GEMINI-2.5-PRO:gemini-2.5-pro-20250605  ')).toBe(
      'gemini-2.5-pro',
    );
  });

  it('should handle empty or null input', () => {
    expect(normalize('')).toBe('');
    expect(normalize(undefined as unknown as string)).toBe('');
    expect(normalize(null as unknown as string)).toBe('');
  });

  it('should remove preview suffixes', () => {
    expect(normalize('gemini-2.0-flash-preview')).toBe('gemini-2.0-flash');
  });

  it('should not remove "-latest" from specific Qwen model names', () => {
    expect(normalize('qwen-plus-latest')).toBe('qwen-plus-latest');
    expect(normalize('qwen-flash-latest')).toBe('qwen-flash-latest');
    expect(normalize('qwen-vl-max-latest')).toBe('qwen-vl-max-latest');
  });

  it('should not remove "-latest" from gemini-pro-latest', () => {
    expect(normalize('gemini-pro-latest')).toBe('gemini-pro-latest');
    expect(normalize('models/gemini-pro-latest')).toBe('gemini-pro-latest');
    expect(normalize('gemini-flash-latest')).toBe('gemini-flash');
  });

  it('should preserve date suffixes for Kimi K2 models', () => {
    expect(normalize('kimi-k2-0905-preview')).toBe('kimi-k2-0905');
    expect(normalize('kimi-k2-0711-preview')).toBe('kimi-k2-0711');
    expect(normalize('kimi-k2-turbo-preview')).toBe('kimi-k2-turbo');
  });

  it('should remove date like suffixes', () => {
    expect(normalize('deepseek-r1-0528')).toBe('deepseek-r1');
  });

  it('should remove literal "-latest" "-exp" suffixes', () => {
    expect(normalize('gpt-4.1-latest')).toBe('gpt-4.1');
    expect(normalize('deepseek-v3.2-exp')).toBe('deepseek-v3.2');
  });

  it('should remove suffix version numbers with "v" prefix', () => {
    expect(normalize('model-test-v1.1')).toBe('model-test');
    expect(normalize('model-v1.1')).toBe('model');
  });

  it('should keep the DeepSeek V4 generation suffix the limit table keys on', () => {
    expect(normalize('deepseek-v4')).toBe('deepseek-v4');
    expect(normalize('deepseek-v4.1')).toBe('deepseek-v4.1');
  });

  it('should remove suffix version numbers w/o "v" prefix only if they are preceded by another dash', () => {
    expect(normalize('model-test-1.1')).toBe('model-test');
    expect(normalize('gpt-4.1')).toBe('gpt-4.1');
  });
});

describe('tokenLimit', () => {
  it('uses 200K as the global default context window', () => {
    expect(DEFAULT_TOKEN_LIMIT).toBe(200_000);
  });

  describe('Google Gemini', () => {
    it('should return 1M for Gemini 4.x and its aliases', () => {
      expect(tokenLimit('gemini-4-neon')).toBe(1000000);
      expect(tokenLimit('gemini-4-pro-preview-20261121')).toBe(1000000);
      expect(tokenLimit('vertex_ai/gemini-4-flash')).toBe(1000000);
    });

    it('should return 1M for Gemini 3.x (latest)', () => {
      expect(tokenLimit('gemini-3-pro-preview')).toBe(1000000);
      expect(tokenLimit('gemini-3-flash-preview')).toBe(1000000);
      expect(tokenLimit('gemini-3.1-pro-preview')).toBe(1000000);
    });

    it('should return 1M for legacy Gemini (fallback)', () => {
      expect(tokenLimit('gemini-2.5-pro')).toBe(1000000);
      expect(tokenLimit('gemini-2.5-flash')).toBe(1000000);
      expect(tokenLimit('gemini-2.0-flash')).toBe(1000000);
      expect(tokenLimit('gemini-1.5-pro')).toBe(1000000);
      expect(tokenLimit('gemini-1.5-flash')).toBe(1000000);
    });
  });

  describe('OpenAI', () => {
    it('should return 272K for GPT-5.x (latest)', () => {
      expect(tokenLimit('gpt-5')).toBe(272000);
      expect(tokenLimit('gpt-5-mini')).toBe(272000);
      expect(tokenLimit('gpt-5.2')).toBe(272000);
      expect(tokenLimit('gpt-5.2-pro')).toBe(272000);
      expect(tokenLimit('gpt-6-sol')).toBe(272000);
      expect(tokenLimit('gpt-6.1-sol')).toBe(272000);
      expect(tokenLimit('openai/gpt-6-luna')).toBe(272000);
      expect(tokenLimit('gpt-daybreak-red')).toBe(272000);
      expect(tokenLimit('gpt-35-turbo')).toBe(131072);
    });

    it('should return 128K for legacy GPT (fallback)', () => {
      expect(tokenLimit('gpt-4o')).toBe(131072);
      expect(tokenLimit('gpt-4o-mini')).toBe(131072);
      expect(tokenLimit('gpt-4.1')).toBe(131072);
      expect(tokenLimit('gpt-4')).toBe(131072);
    });

    it('should return 200K for o-series', () => {
      expect(tokenLimit('o3')).toBe(200000);
      expect(tokenLimit('o3-mini')).toBe(200000);
      expect(tokenLimit('o4-mini')).toBe(200000);
    });
  });

  describe('Anthropic Claude', () => {
    it('should return 1M for Opus 4.6 through 4.8', () => {
      expect(tokenLimit('claude-opus-4-6')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-4-7')).toBe(1_000_000);
      expect(tokenLimit('vertex/claude-opus-4-8')).toBe(1_000_000);
    });

    it('should return 1M for dotted-minor Opus 4.6-4.8 aliases (LiteLLM/Vertex/Bedrock convention)', () => {
      // Model Group aliases exposed by LiteLLM/Vertex/Bedrock-style proxies
      // frequently use `.` between major and minor. normalize() rewrites
      // these to the canonical hyphenated form so a single downstream
      // pattern matches both conventions.
      expect(tokenLimit('claude-opus-4.6')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-4.7')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-4.8')).toBe(1_000_000);
      expect(tokenLimit('vertex/claude-opus-4.8')).toBe(1_000_000);
      expect(tokenLimit('bedrock/claude-opus-4.8')).toBe(1_000_000);
    });

    it('should return 1M for dotted-revision and space-separated Opus aliases', () => {
      // Semver-style groups and hyphenated-minor-with-dotted-revision must not
      // collapse to the generic 200K fallback while the version parser accepts
      // them (the two subsystems would otherwise disagree).
      expect(tokenLimit('claude-opus-4.8.0')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-4-8.0')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-4-8.1')).toBe(1_000_000);
      // Display-style names pasted into a model field.
      expect(tokenLimit('Claude Opus 4.8')).toBe(1_000_000);
      expect(tokenLimit('claude opus 4.8')).toBe(1_000_000);
    });

    it('should return 1M for Opus 5.x (bare major and dotted/hyphenated minors)', () => {
      expect(tokenLimit('claude-opus-5')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-5-0')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-5-1')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-5.0')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-5.1')).toBe(1_000_000);
      expect(tokenLimit('vertex/claude-opus-5')).toBe(1_000_000);
      expect(tokenLimit('bedrock/claude-opus-5-0')).toBe(1_000_000);
    });

    it('should return 200K for other Claude models', () => {
      expect(tokenLimit('claude-sonnet-4-6')).toBe(200000);
      expect(tokenLimit('claude-sonnet-4')).toBe(200000);
      expect(tokenLimit('claude-opus-4')).toBe(200000);
      expect(tokenLimit('claude-3.5-sonnet')).toBe(200000);
      expect(tokenLimit('claude-3.7-sonnet')).toBe(200000);
    });
  });

  describe('Alibaba Qwen', () => {
    it('should return 1M for commercial Qwen3 models', () => {
      expect(tokenLimit('qwen3-coder-plus')).toBe(1000000);
      expect(tokenLimit('qwen3-coder-plus-20250601')).toBe(1000000);
      expect(tokenLimit('qwen3-coder-flash')).toBe(1000000);
      expect(tokenLimit('qwen3.5-plus')).toBe(1000000);
      expect(tokenLimit('coder-model')).toBe(1000000);
    });

    it('should return 256K for Qwen3 non-commercial models', () => {
      expect(tokenLimit('qwen3-max')).toBe(262144);
      expect(tokenLimit('qwen3-max-2026-01-23')).toBe(262144);
      expect(tokenLimit('qwen3-vl-plus')).toBe(262144);
      expect(tokenLimit('qwen3-coder-7b')).toBe(262144);
      expect(tokenLimit('qwen3-coder-next')).toBe(262144);
    });

    it('should return 1M for the qwen4 generation', () => {
      expect(tokenLimit('qwen4')).toBe(1000000);
      expect(tokenLimit('qwen4-max')).toBe(1000000);
      expect(tokenLimit('qwen4-plus')).toBe(1000000);
      expect(tokenLimit('qwen4-coder-plus')).toBe(1000000);
      // A later minor must not need another code change.
      expect(tokenLimit('qwen4.5-max')).toBe(1000000);
      expect(tokenLimit('qwen4-max-2026-10-01')).toBe(1000000);
      expect(tokenLimit('openai/qwen4-max')).toBe(1000000);
    });

    it('should let a qwen4 catalog entry outrank the family row', () => {
      expect(tokenLimit('qwen4-catalog-override')).toBe(400000);
    });

    it('should return 1M for studio latest models', () => {
      expect(tokenLimit('qwen-plus-latest')).toBe(1000000);
      expect(tokenLimit('qwen-flash-latest')).toBe(1000000);
    });

    it('should return 1M for the invite-only latest series aliases', () => {
      expect(tokenLimit('qwen-latest-series-invite-202610-m4')).toBe(1000000);
      // A later invite code must not need another code change.
      expect(tokenLimit('qwen-latest-series-invite-202611-m5')).toBe(1000000);
      // The beta-series spelling, whose trailing -v28 normalize() strips as a
      // version rather than a date.
      expect(tokenLimit('qwen-latest-series-invite-beta-v28')).toBe(1000000);
      // Without the trailing code, normalize() strips the date instead.
      expect(tokenLimit('qwen-latest-series-invite-202610')).toBe(1000000);
      expect(tokenLimit('openai/qwen-latest-series-invite-202610-m4')).toBe(
        1000000,
      );
    });

    it('should not claim ids that only share the series prefix letters', () => {
      expect(tokenLimit('qwen-latest-seriesfoo')).toBe(262144);
    });

    it('should return 256K for Qwen fallback', () => {
      expect(tokenLimit('qwen-plus')).toBe(262144);
      expect(tokenLimit('qwen-turbo')).toBe(262144);
      expect(tokenLimit('qwen2.5')).toBe(262144);
      expect(tokenLimit('qwen-vl-max-latest')).toBe(262144);
    });

    it('should gate commercial 1M Qwen rules on DashScope / Qwen endpoints', () => {
      const localBaseUrl = 'http://127.0.0.1:8080/v1';
      const customBaseUrl = 'https://llm.example.com/v1';
      const dashscopeBaseUrl =
        'https://dashscope.aliyuncs.com/compatible-mode/v1';
      const subscriptionBaseUrl = 'https://api.qwen.ai/compatible-mode/v1';

      // Local / custom OpenAI-compatible endpoints must not inherit commercial
      // 1M windows for Qwen3.x/4.x ids absent from models.dev (#13415).
      expect(
        tokenLimit('Qwen/Qwen3.6-35B-A3B-Q4_K_M', 'input', {
          baseUrl: localBaseUrl,
        }),
      ).toBe(262144);
      expect(
        tokenLimit('Qwen/Qwen3.5-9B', 'input', { baseUrl: localBaseUrl }),
      ).toBe(262144);
      expect(
        tokenLimit('qwen3-coder-plus', 'input', { baseUrl: localBaseUrl }),
      ).toBe(262144);
      expect(
        tokenLimit('qwen3.7-plus', 'input', { baseUrl: customBaseUrl }),
      ).toBe(262144);
      // A catalogued window below the family fallback must survive gating;
      // only one above it is capped, so the boundary is 256K and not 1M.
      expect(
        tokenLimit('qwen3.5-omni-flash', 'input', { baseUrl: customBaseUrl }),
      ).toBe(196608);
      expect(
        tokenLimit('qwen3.7-flash', 'input', { baseUrl: customBaseUrl }),
      ).toBe(262144);
      expect(
        tokenLimit('Qwen/Qwen4-35B-A3B', 'input', { baseUrl: localBaseUrl }),
      ).toBe(262144);
      expect(
        tokenLimit('coder-model', 'input', { baseUrl: localBaseUrl }),
      ).toBe(DEFAULT_TOKEN_LIMIT);

      // DashScope / Qwen commercial endpoints and the QWEN_OAUTH sentinel keep
      // the 1M commercial rules.
      expect(
        tokenLimit('qwen3-coder-plus', 'input', { baseUrl: dashscopeBaseUrl }),
      ).toBe(1000000);
      expect(
        tokenLimit('qwen3.7-plus', 'input', { baseUrl: dashscopeBaseUrl }),
      ).toBe(1000000);
      expect(
        tokenLimit('qwen4-max', 'input', { baseUrl: subscriptionBaseUrl }),
      ).toBe(1000000);
      expect(
        tokenLimit('coder-model', 'input', { baseUrl: dashscopeBaseUrl }),
      ).toBe(1000000);
      expect(
        tokenLimit('coder-model', 'input', {
          baseUrl: 'DYNAMIC_QWEN_OAUTH_BASE_URL',
        }),
      ).toBe(1000000);
    });
  });

  describe('DeepSeek', () => {
    it('should return 1M for DeepSeek V4 models', () => {
      expect(tokenLimit('deepseek-v4')).toBe(1000000);
      expect(tokenLimit('deepseek-v4-flash')).toBe(1000000);
      expect(tokenLimit('deepseek-v4-pro')).toBe(1000000);
    });

    it('should return 1M/384K for the official API deepseek-flash name', () => {
      // api.deepseek.com serves V4 flash as `deepseek-flash`; the DashScope
      // spelling `deepseek-v4.1-flash` is rejected by the official endpoint.
      expect(tokenLimit('deepseek-flash')).toBe(1000000);
      expect(tokenLimit('deepseek-flash', 'output')).toBe(384000);
    });

    it('should return 128K for DeepSeek models', () => {
      expect(tokenLimit('deepseek-r1')).toBe(131072);
      expect(tokenLimit('deepseek-v3')).toBe(131072);
      expect(tokenLimit('deepseek-chat')).toBe(131072);
    });
  });

  describe('Zhipu GLM', () => {
    it('should default GLM-5.2+ and GLM-6.x onward to 1M (forward default)', () => {
      expect(tokenLimit('glm-5.2')).toBe(1000000);
      expect(tokenLimit('GLM-5.2')).toBe(1000000);
      expect(tokenLimit('glm-5.3')).toBe(1000000);
      expect(tokenLimit('glm-6')).toBe(1000000);
      expect(tokenLimit('glm-6.5')).toBe(1000000);
      expect(tokenLimit('glm-10')).toBe(1000000); // two-digit major
    });

    it('should strip third-party deploy prefixes before matching', () => {
      expect(tokenLimit('zai/GLM-5.2')).toBe(1000000);
      expect(tokenLimit('pai/glm-5.3')).toBe(1000000);
      expect(tokenLimit('pai/glm-5.1')).toBe(202752);
    });

    it('should pin GLM-5 / 5.1 and GLM-4.x to 200K', () => {
      expect(tokenLimit('glm-5')).toBe(202752);
      expect(tokenLimit('glm-5.0')).toBe(202752);
      expect(tokenLimit('glm-5.1')).toBe(202752);
      expect(tokenLimit('glm-4.7')).toBe(202752);
    });

    it('should keep non-numeric GLM names on the conservative fallback', () => {
      expect(tokenLimit('glm-z1')).toBe(202752);
    });

    it('should return 200K for legacy GLM (fallback)', () => {
      expect(tokenLimit('glm-4.5')).toBe(202752);
      expect(tokenLimit('glm-4.5v')).toBe(202752);
      expect(tokenLimit('glm-4.5-air')).toBe(202752);
    });
  });

  describe('MiniMax', () => {
    it('should return 1M for MiniMax-M3', () => {
      expect(tokenLimit('MiniMax-M3')).toBe(1000000);
    });

    it('should return 1M for MiniMax-M4', () => {
      expect(tokenLimit('MiniMax-M4')).toBe(1000000);
    });

    it('should return 131072 output for MiniMax-M4', () => {
      expect(tokenLimit('MiniMax-M4', 'output')).toBe(131072);
    });

    it('should return 196608 for MiniMax-M2.5 (latest)', () => {
      expect(tokenLimit('MiniMax-M2.5')).toBe(196608);
    });

    it('should return 200K for MiniMax fallback', () => {
      expect(tokenLimit('MiniMax-M2.1')).toBe(200000);
    });
  });

  describe('Moonshot Kimi', () => {
    it('should return 256K for Kimi models', () => {
      expect(tokenLimit('kimi-k2.5')).toBe(262144);
      expect(tokenLimit('kimi-k2-0905')).toBe(262144);
      expect(tokenLimit('kimi-k2-turbo')).toBe(262144);
    });

    it('should return 1M for the K3 generation, prefixed or bare', () => {
      expect(tokenLimit('kimi-k3')).toBe(1000000);
      expect(tokenLimit('kimi-k3.1-pro')).toBe(1000000);
      expect(tokenLimit('kimi-k3.1-pro-highspeed')).toBe(1000000);
      expect(tokenLimit('k3.1-pro')).toBe(1000000);
      expect(tokenLimit('k3.1-pro-highspeed')).toBe(1000000);
      expect(tokenLimit('k3.1-pro-high-speed')).toBe(1000000);
      expect(tokenLimit('moonshot/k3.1-pro')).toBe(1000000);
    });

    it('should keep the K3 256K variant out of the 1M rule', () => {
      expect(tokenLimit('k3-256k')).toBe(262144);
      expect(tokenLimit('kimi-k3-256k')).toBe(262144);
      expect(tokenLimit('moonshot/k3-256k')).toBe(262144);
    });
  });

  describe('Other models', () => {
    it('should return correct limits for other known models', () => {
      expect(tokenLimit('seed-oss')).toBe(524288);
    });

    it('should return the default token limit for unknown models', () => {
      expect(tokenLimit('llama-4-scout')).toBe(DEFAULT_TOKEN_LIMIT);
    });
  });

  it('should return the default token limit for an unknown model', () => {
    expect(tokenLimit('unknown-model-v1.0')).toBe(DEFAULT_TOKEN_LIMIT);
    expect(tokenLimit('mistral-large-2')).toBe(DEFAULT_TOKEN_LIMIT);
  });

  it('should return the correct limit for a complex model string', () => {
    expect(tokenLimit('  a/b/c|GPT-4o:gpt-4o-2024-05-13-q4  ')).toBe(131072);
  });

  it('should handle case-insensitive model names', () => {
    expect(tokenLimit('GPT-4O')).toBe(131072);
    expect(tokenLimit('CLAUDE-3.5-SONNET')).toBe(200000);
  });
});

describe('variant-tagged model ids', () => {
  it('resolves the same limit with and without the tag', () => {
    for (const [tagged, bare] of [
      ['qwen/qwen3-coder:free', 'qwen/qwen3-coder'],
      ['google/gemini-2.5-pro:online', 'google/gemini-2.5-pro'],
      ['openai/gpt-5:free', 'openai/gpt-5'],
      ['qwen2.5-coder:32b', 'qwen2.5-coder'],
      ['qwen3-coder-plus:nitro', 'qwen3-coder-plus'],
      ['qwen/qwen3-coder:exacto', 'qwen/qwen3-coder'],
      ['moonshotai/kimi-k2-0905:exacto', 'moonshotai/kimi-k2-0905'],
    ] as Array<[string, string]>) {
      expect(tokenLimit(tagged)).toBe(tokenLimit(bare));
      expect(tokenLimit(tagged, 'output')).toBe(tokenLimit(bare, 'output'));
    }
  });

  it('reports the real window rather than the default fallback', () => {
    // Pinned absolutely as well as relatively: if both sides of the
    // comparison above regressed to the default the pairs would still match.
    expect(tokenLimit('qwen/qwen3-coder:free')).toBe(262_144);
    expect(tokenLimit('google/gemini-2.5-pro:online')).toBe(1_000_000);
    expect(tokenLimit('openai/gpt-5:free')).toBe(272_000);
    expect(tokenLimit('qwen2.5-coder:32b')).toBe(262_144);
    expect(tokenLimit('qwen/qwen3-coder:exacto')).toBe(262_144);
  });

  it('still keeps the right half of a prefixed id', () => {
    // The guard against over-correcting: a colon suffix is dropped only when
    // it looks like a tag, so the `family:model` forms stay as they were.
    expect(tokenLimit('qwen|qwen2.5:qwen2.5-1m')).toBe(262_144);
    expect(tokenLimit('  a/b/c|GPT-4o:gpt-4o-2024-05-13-q4  ')).toBe(131_072);
  });
});

describe('knownTokenLimit', () => {
  it('returns a limit for known input models', () => {
    expect(knownTokenLimit('qwen3-max')).toBe(262144);
    expect(knownTokenLimit('gpt-5')).toBe(272000);
  });

  it('returns a limit for known output models', () => {
    expect(knownTokenLimit('qwen3-max', 'output')).toBe(32768);
  });

  it('returns undefined for unknown models instead of the default fallback', () => {
    expect(knownTokenLimit('unknown-model-v1.0')).toBeUndefined();
  });
});

describe('tokenLimit with output type', () => {
  describe('latest models output limits', () => {
    it('should return correct output limits for GPT-5.x', () => {
      expect(tokenLimit('gpt-5.2', 'output')).toBe(131072);
      expect(tokenLimit('gpt-5-mini', 'output')).toBe(131072);
      expect(tokenLimit('gpt-6-sol', 'output')).toBe(131072);
      expect(tokenLimit('gpt-6-1-sol', 'output')).toBe(131072);
      expect(tokenLimit('gpt-6-astra', 'output')).toBe(131072);
      expect(tokenLimit('gpt-daybreak-blue', 'output')).toBe(131072);
      expect(tokenLimit('gpt-4o', 'output')).toBe(16384);
      expect(tokenLimit('gpt-35-turbo', 'output')).toBe(16384);
      expect(tokenLimit('gpt-35-turbo-16k', 'output')).toBe(16384);
    });

    it('should cap the GPT-5.x Chat and Codex-Spark variants below GPT-5', () => {
      expect(tokenLimit('gpt-5.2-chat-latest', 'output')).toBe(16384);
      expect(tokenLimit('gpt-5.3-chat-latest', 'output')).toBe(16384);
      expect(tokenLimit('gpt-5-3-chat', 'output')).toBe(16384);
      expect(tokenLimit('openai/gpt-5.2-chat-latest', 'output')).toBe(16384);
      expect(defaultOutputCeiling('gpt-5.2-chat-latest')).toBe(16384);
      expect(tokenLimit('gpt-5.3-codex-spark', 'output')).toBe(32000);
      expect(tokenLimit('gpt-5-3-codex-spark', 'output')).toBe(32000);
      expect(hasExplicitOutputLimit('gpt-5.3-codex-spark')).toBe(true);
      expect(tokenLimit('gpt-5.3-codex', 'output')).toBe(131072);
      expect(tokenLimit('gpt-5.2', 'output')).toBe(131072);
    });

    it('should return 64K output for Gemini 4.x and its aliases', () => {
      expect(tokenLimit('gemini-4-neon', 'output')).toBe(65536);
      expect(tokenLimit('gemini-4-pro-preview-20261121', 'output')).toBe(65536);
      expect(tokenLimit('vertex_ai/gemini-4-flash', 'output')).toBe(65536);
      expect(hasExplicitOutputLimit('gemini-4-neon')).toBe(true);
    });

    it('should return correct output limits for Gemini 3.x', () => {
      expect(tokenLimit('gemini-3-pro-preview', 'output')).toBe(65536);
      expect(tokenLimit('gemini-3-flash-preview', 'output')).toBe(65536);
    });

    it('should leave Gemini 3.x and 4.x image models to the catalog', () => {
      for (const id of [
        'gemini-3-pro-image-preview',
        'gemini-3.1-flash-lite-image',
        'gemini-4-flash-image',
      ]) {
        expect(hasExplicitOutputLimit(id)).toBe(false);
      }
      expect(tokenLimit('gemini-3.1-flash-live', 'output')).toBe(65536);
      expect(tokenLimit('gemini-2.5-flash-image', 'output')).toBe(8192);
    });

    it('should return 64K output for Gemini 2.5', () => {
      expect(tokenLimit('gemini-2.5-pro', 'output')).toBe(65536);
      expect(tokenLimit('gemini-2.5-flash', 'output')).toBe(65536);
      expect(tokenLimit('gemini-2.5-flash-lite', 'output')).toBe(65536);
      expect(tokenLimit('models/gemini-2.5-pro', 'output')).toBe(65536);
      expect(tokenLimit('gemini-2-5-pro', 'output')).toBe(65536);
      expect(tokenLimit('gemini-2.5-flash-lite-preview-06-17', 'output')).toBe(
        65536,
      );
      expect(tokenLimit('gemini-flash-latest', 'output')).toBe(65536);
      expect(tokenLimit('gemini-flash-lite-latest', 'output')).toBe(65536);
      expect(tokenLimit('gemini-pro-latest', 'output')).toBe(65536);
      expect(tokenLimit('models/gemini-pro-latest', 'output')).toBe(65536);
      expect(hasExplicitOutputLimit('gemini-pro-latest')).toBe(true);
      expect(tokenLimit('gemini-pro', 'output')).toBe(8192);
      expect(tokenLimit('gemini-pro-latest')).toBe(1000000);
      expect(defaultOutputCeiling('gemini-2.5-pro')).toBe(64000);
    });

    it('should keep the non-text Gemini 2.5 variants on the 8K fallback', () => {
      expect(tokenLimit('gemini-2.5-flash-image', 'output')).toBe(8192);
      expect(tokenLimit('gemini-2.5-flash-image-preview', 'output')).toBe(8192);
      expect(tokenLimit('gemini-2.5-flash-preview-tts', 'output')).toBe(8192);
      expect(tokenLimit('gemini-2.5-pro-preview-tts', 'output')).toBe(8192);
      expect(
        tokenLimit('gemini-2.5-flash-native-audio-preview-09-2025', 'output'),
      ).toBe(8192);
      expect(tokenLimit('gemini-2.5-flash-live-preview', 'output')).toBe(8192);
      expect(tokenLimit('gemini-2.5-flash-lite-tts', 'output')).toBe(8192);
      expect(
        tokenLimit(
          'gemini-2.5-flash-exp-native-audio-thinking-dialog',
          'output',
        ),
      ).toBe(8192);
    });

    it('should keep Gemini 2.5 Computer Use at its 64,000 output limit', () => {
      expect(
        tokenLimit('gemini-2.5-computer-use-preview-10-2025', 'output'),
      ).toBe(64000);
    });

    it('should return correct output limits for Claude Opus 4.6 through 4.8', () => {
      expect(tokenLimit('claude-opus-4-6', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-4-7', 'output')).toBe(128_000);
      expect(tokenLimit('vertex/claude-opus-4-8', 'output')).toBe(128_000);
      expect(tokenLimit('claude-sonnet-4-6', 'output')).toBe(65536);
    });

    it('should return 128K output for dotted-minor Opus 4.6-4.8 aliases', () => {
      expect(tokenLimit('claude-opus-4.6', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-4.7', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-4.8', 'output')).toBe(128_000);
      expect(tokenLimit('vertex/claude-opus-4.8', 'output')).toBe(128_000);
      expect(tokenLimit('bedrock/claude-opus-4.8', 'output')).toBe(128_000);
    });

    it('should return 128K output for dotted-revision and space-separated Opus aliases', () => {
      expect(tokenLimit('claude-opus-4.8.0', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-4-8.0', 'output')).toBe(128_000);
      expect(tokenLimit('Claude Opus 4.8', 'output')).toBe(128_000);
      expect(tokenLimit('claude opus 4.8', 'output')).toBe(128_000);
    });

    it('should return 128K output for Opus 5.x (bare major and dotted/hyphenated minors)', () => {
      expect(tokenLimit('claude-opus-5', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-5-0', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-5-1', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-5.0', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-5.1', 'output')).toBe(128_000);
      expect(tokenLimit('vertex/claude-opus-5', 'output')).toBe(128_000);
      expect(tokenLimit('bedrock/claude-opus-5-0', 'output')).toBe(128_000);
    });
  });

  describe('legacy model output fallbacks', () => {
    it('should return fallback output limits for legacy GPT', () => {
      expect(tokenLimit('gpt-4o', 'output')).toBe(16384);
    });

    it('should return fallback output limits for legacy Gemini', () => {
      expect(tokenLimit('gemini-2.0-flash', 'output')).toBe(8192);
      expect(tokenLimit('gemini-1.5-pro', 'output')).toBe(8192);
    });

    it('should return fallback output limits for legacy Claude', () => {
      expect(tokenLimit('claude-sonnet-4', 'output')).toBe(65536);
      expect(tokenLimit('claude-opus-4-5', 'output')).toBe(65536);
    });

    it('caps older Claude generations at their declared output limits', () => {
      expect(tokenLimit('claude-opus-4', 'output')).toBe(32_000);
      expect(tokenLimit('claude-opus-4-1', 'output')).toBe(32_000);
      expect(tokenLimit('claude-3-5-sonnet', 'output')).toBe(8_192);
      expect(tokenLimit('claude-3-5-haiku', 'output')).toBe(8_192);
      expect(tokenLimit('claude-3-haiku', 'output')).toBe(4_096);
      expect(tokenLimit('claude-3-opus', 'output')).toBe(4_096);
      expect(tokenLimit('claude-3-sonnet', 'output')).toBe(4_096);
      expect(tokenLimit('claude-3.5-sonnet', 'output')).toBe(8_192);
      expect(tokenLimit('anthropic/claude-3.5-haiku', 'output')).toBe(8_192);
      expect(tokenLimit('claude-instant', 'output')).toBe(4_096);
    });
  });

  describe('Qwen output limits', () => {
    it('should return correct output limits for Qwen models', () => {
      expect(tokenLimit('qwen3.5-plus', 'output')).toBe(65536);
      expect(tokenLimit('qwen3.6-plus', 'output')).toBe(65536);
      expect(tokenLimit('coder-model', 'output')).toBe(65536);
      // Models without specific output limits fall back to Qwen default (32K)
      expect(tokenLimit('qwen3-max', 'output')).toBe(32768);
      expect(tokenLimit('qwen3-max-2026-01-23', 'output')).toBe(32768);
    });

    it('should size qwen4-max output for thinking + answer (262,144)', () => {
      expect(tokenLimit('qwen4-max', 'output')).toBe(262144);
      expect(tokenLimit('qwen4-max-2026-10-01', 'output')).toBe(262144);
      expect(hasExplicitOutputLimit('qwen4-max')).toBe(true);
    });

    it('keeps other qwen4 routes on the shipped output fallback', () => {
      // The combined thinking+answer cap is a qwen4-max contract, not a
      // whole-generation one; other qwen4* ids keep the 32K Qwen fallback.
      expect(tokenLimit('qwen4-plus', 'output')).toBe(32768);
      expect(tokenLimit('qwen4.5-max', 'output')).toBe(32768);
    });

    it('should exempt qwen4-max from the flat auto output ceiling', () => {
      // max_tokens caps CoT + answer together, so the 64K auto ceiling would
      // be consumed by thinking alone.
      expect(defaultOutputCeiling('qwen4-max')).toBe(262144);
      // qwen3.8-max keeps the flat auto ceiling (its max_tokens excludes CoT).
      expect(defaultOutputCeiling('qwen3.8-max')).toBe(64000);
      expect(defaultOutputCeiling('qwen4-plus')).toBe(32768);
    });
  });

  describe('other output limits', () => {
    it('should return correct output limits for DeepSeek', () => {
      expect(tokenLimit('deepseek-v4', 'output')).toBe(384000);
      expect(tokenLimit('deepseek-v4-flash', 'output')).toBe(384000);
      expect(tokenLimit('deepseek-v4-pro', 'output')).toBe(384000);
      expect(tokenLimit('deepseek-reasoner', 'output')).toBe(65536);
      expect(tokenLimit('deepseek-r1', 'output')).toBe(65536);
      expect(tokenLimit('deepseek-r1-0528', 'output')).toBe(65536);
      expect(tokenLimit('deepseek-chat', 'output')).toBe(8192);
    });

    it('should return correct output limits for GLM', () => {
      expect(tokenLimit('glm-5.2', 'output')).toBe(131072);
      expect(tokenLimit('GLM-5.2', 'output')).toBe(131072);
      expect(tokenLimit('glm-5.1', 'output')).toBe(131072);
      expect(tokenLimit('glm-5', 'output')).toBe(131072);
      expect(tokenLimit('glm-5-turbo', 'output')).toBe(131072);
      expect(tokenLimit('glm-4.7', 'output')).toBe(16384);
    });

    it('should return correct output limits for MiniMax', () => {
      expect(tokenLimit('MiniMax-M2.5', 'output')).toBe(65536);
    });

    it('should return correct output limits for Kimi', () => {
      expect(tokenLimit('kimi-k2.5', 'output')).toBe(32768);
    });
  });

  describe('default output limits', () => {
    it('should return the default output limit for unknown models', () => {
      expect(tokenLimit('unknown-model', 'output')).toBe(
        DEFAULT_OUTPUT_TOKEN_LIMIT,
      );
    });
  });

  describe('input vs output comparison', () => {
    it('should return different limits for input vs output', () => {
      expect(tokenLimit('qwen3-max', 'input')).toBe(262144);
      expect(tokenLimit('qwen3-max', 'output')).toBe(32768);
    });

    it('should default to input type when no type is specified', () => {
      expect(tokenLimit('qwen3-coder-plus')).toBe(1000000);
      expect(tokenLimit('unknown-model')).toBe(DEFAULT_TOKEN_LIMIT);
    });
  });

  describe('normalization with output limits', () => {
    it('should handle normalized model names for output limits', () => {
      expect(tokenLimit('QWEN3-MAX', 'output')).toBe(32768);
      expect(tokenLimit('qwen3-max-20250601', 'output')).toBe(32768);
    });
  });
});

describe('clampOutputTokensToWindow', () => {
  it('returns the ceiling when the window has plenty of room', () => {
    // 200K window, 50K prompt, margin = max(10K, 5%×200K) = 10K:
    // room = 140K, ceiling 32K binds.
    expect(clampOutputTokensToWindow(32_000, 200_000, 50_000)).toBe(32_000);
  });

  it('tapers to the room left as the prompt approaches the window', () => {
    // 200K window, 170K prompt: room = 200K − 170K − 10K = 20K < 32K ceiling.
    expect(clampOutputTokensToWindow(32_000, 200_000, 170_000)).toBe(20_000);
  });

  it('keeps prompt + max_tokens under the window (issue #5950 invariant)', () => {
    // The #5950 shape: 131K window, ~71K prompt, 64K ceiling. The clamp must
    // never let prompt + output exceed the window.
    const window = 131_072;
    const prompt = 71_349;
    const clamped = clampOutputTokensToWindow(64_000, window, prompt);
    expect(prompt + clamped).toBeLessThanOrEqual(window);
    expect(clamped).toBe(window - prompt - outputClampMargin(window));
  });

  it('floors at MIN_CLAMPED_OUTPUT_TOKENS when the window can hold it', () => {
    // 40K window, 30K prompt: room = 40K − 30K − 10K = 0, so the floor binds —
    // and 30K + 4K still fits, which is the only case where it may.
    expect(clampOutputTokensToWindow(32_000, 40_000, 30_000)).toBe(
      MIN_CLAMPED_OUTPUT_TOKENS,
    );
  });

  it('caps the floor by the room the window has left (issue #13252)', () => {
    // 8192 window, 5000 prompt: the 10K margin floor pushes room to −6808, so
    // an uncapped 4K floor returned 4000 and 5000 + 4000 = 9000 > 8192 — the
    // exact invariant this function promises. Capping the floor by
    // `window − prompt` keeps the request inside the window. 3192 is also what
    // the side-query path already asserts for this same input (#13244, 'keeps
    // prompt + max_tokens inside a window smaller than the output floor').
    expect(clampOutputTokensToWindow(32_000, 8_192, 5_000)).toBe(3_192);
    expect(
      5_000 + clampOutputTokensToWindow(32_000, 8_192, 5_000),
    ).toBeLessThanOrEqual(8_192);
  });

  it('keeps prompt + max_tokens within the window across small windows', () => {
    // Below ≈26.7K the 10K margin floor plus the 4K output floor exceed the
    // window, so this is the whole reachable region — including the un-gated
    // (4192, 6963] band on an 8192 window that #13252 reports.
    for (const window of [8_192, 16_384, 26_000, 32_768]) {
      for (let prompt = 1; prompt < window; prompt += 997) {
        const maxTokens = clampOutputTokensToWindow(64_000, window, prompt);
        expect(prompt + maxTokens).toBeLessThanOrEqual(window);
        expect(maxTokens).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('is unchanged wherever room already reaches the floor', () => {
    // Regression guard: capping the floor must not move a single window that
    // had room for it. Each expectation is the pre-cap formula.
    const cases: Array<[ceiling: number, window: number, prompt: number]> = [
      [32_000, 200_000, 50_000],
      [32_000, 200_000, 170_000],
      [64_000, 131_072, 71_349],
      [64_000, 1_000_000, 500_000],
      [8_000, 40_000, 10_000],
    ];
    for (const [ceiling, window, prompt] of cases) {
      const room = window - prompt - outputClampMargin(window);
      expect(room).toBeGreaterThanOrEqual(MIN_CLAMPED_OUTPUT_TOKENS);
      expect(clampOutputTokensToWindow(ceiling, window, prompt)).toBe(
        Math.min(ceiling, room),
      );
    }
  });

  it('never sends max_tokens below 1 when the prompt fills the window', () => {
    // Prompt at/above the window: no valid max_tokens exists, so return the
    // smallest provider-valid value instead of ≤ 0 — compaction / hard-rescue
    // owns this regime. Same shape as computeCompactionOutputBudget.
    expect(clampOutputTokensToWindow(32_000, 40_000, 39_000)).toBe(1_000);
    expect(clampOutputTokensToWindow(32_000, 40_000, 60_000)).toBe(1);
  });

  it('scales the margin at 5% for huge windows', () => {
    expect(outputClampMargin(200_000)).toBe(10_000);
    expect(outputClampMargin(1_000_000)).toBe(50_000);
    // Small windows keep the 10K floor.
    expect(outputClampMargin(40_000)).toBe(10_000);
    // 1M window, 500K prompt: room = 1M − 500K − 50K = 450K, ceiling binds.
    expect(clampOutputTokensToWindow(64_000, 1_000_000, 500_000)).toBe(64_000);
  });

  it('respects an explicit ceiling below the room', () => {
    expect(clampOutputTokensToWindow(8_000, 40_000, 10_000)).toBe(8_000);
  });

  it('never inflates an explicit ceiling below the floor (review finding)', () => {
    // QWEN_CODE_MAX_OUTPUT_TOKENS=2000 on a capacity-constrained backend:
    // the floor applies to the ROOM, not to the user's explicit ceiling.
    expect(clampOutputTokensToWindow(2_000, 200_000, 50_000)).toBe(2_000);
    // Even with no room left, a ceiling below the (capped) floor is preserved:
    // 40_000 − 39_000 leaves 1_000, and 500 < 1_000 still wins.
    expect(clampOutputTokensToWindow(500, 40_000, 39_000)).toBe(500);
    // The ceiling remains an upper bound on a tight window, and a larger one
    // does not lift the result past the capped floor.
    expect(clampOutputTokensToWindow(32_000, 40_000, 39_000)).toBe(1_000);
  });

  it('keeps OUTPUT_TOKEN_CEILING aligned with the escalation target', () => {
    expect(OUTPUT_TOKEN_CEILING).toBe(ESCALATED_MAX_TOKENS);
  });
});

describe('defaultOutputCeiling', () => {
  it('clips a model advertising more than the ceiling down to it', () => {
    // deepseek-v4 advertises 384K output → clipped to OUTPUT_TOKEN_CEILING.
    expect(defaultOutputCeiling('deepseek-v4-pro')).toBe(OUTPUT_TOKEN_CEILING);
  });

  it('leaves a model below the ceiling untouched', () => {
    // kimi-k2.5 advertises 32,768 output, below the 64K ceiling.
    expect(defaultOutputCeiling('kimi-k2.5')).toBe(32_768);
  });

  it('allows Claude Opus 4.6 through 4.8 to use the full 128K default', () => {
    expect(defaultOutputCeiling('claude-opus-4-6')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-4-7')).toBe(128_000);
    expect(defaultOutputCeiling('vertex/claude-opus-4-8')).toBe(128_000);
  });

  it('extends the 128K ceiling exemption to dotted-minor Opus 4.6-4.8 aliases', () => {
    expect(defaultOutputCeiling('claude-opus-4.6')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-4.7')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-4.8')).toBe(128_000);
    expect(defaultOutputCeiling('vertex/claude-opus-4.8')).toBe(128_000);
  });

  it('extends the 128K ceiling exemption to dotted-revision and space-separated Opus aliases', () => {
    expect(defaultOutputCeiling('claude-opus-4.8.0')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-4-8.0')).toBe(128_000);
    expect(defaultOutputCeiling('Claude Opus 4.8')).toBe(128_000);
  });

  it('extends the 128K ceiling exemption to Opus 5.x', () => {
    expect(defaultOutputCeiling('claude-opus-5')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-5-0')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-5-1')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-5.0')).toBe(128_000);
    expect(defaultOutputCeiling('vertex/claude-opus-5')).toBe(128_000);
  });

  it('uses the default output limit for an unknown model', () => {
    expect(defaultOutputCeiling('some-unknown-model')).toBe(
      Math.min(DEFAULT_OUTPUT_TOKEN_LIMIT, OUTPUT_TOKEN_CEILING),
    );
  });
});

describe('reconcileMaxTokens', () => {
  it('takes the smaller when both are numbers (user ceiling never overrides clamp upward)', () => {
    expect(reconcileMaxTokens(8_000, 5_000)).toBe(5_000);
    expect(reconcileMaxTokens(5_000, 8_000)).toBe(5_000);
  });

  it('returns undefined when either side is absent (caller applies its own fallback)', () => {
    expect(reconcileMaxTokens(8_000, undefined)).toBeUndefined();
    expect(reconcileMaxTokens(undefined, 8_000)).toBeUndefined();
    expect(reconcileMaxTokens(null, null)).toBeUndefined();
  });
});

describe('quantized builds', () => {
  it('resolve to the same limits as their base model', () => {
    for (const [quantized, base] of [
      ['Qwen/Qwen2.5-72B-Instruct-AWQ', 'Qwen/Qwen2.5-72B-Instruct'],
      ['Qwen/Qwen2.5-72B-Instruct-GPTQ-Int4', 'Qwen/Qwen2.5-72B-Instruct'],
      [
        'Qwen/Qwen2.5-Coder-32B-Instruct-AWQ',
        'Qwen/Qwen2.5-Coder-32B-Instruct',
      ],
      ['zai-org/GLM-4.5-Air-FP8', 'zai-org/GLM-4.5-Air'],
    ] as Array<[string, string]>) {
      expect(normalize(quantized)).toBe(normalize(base));
      expect(tokenLimit(quantized)).toBe(tokenLimit(base));
      expect(tokenLimit(quantized, 'output')).toBe(tokenLimit(base, 'output'));
    }
  });

  it('strips every GPTQ spelling but only at the end of the id', () => {
    expect(normalize('Qwen/Qwen2.5-72B-Instruct-GPTQ-Int8')).toBe(
      'qwen2.5-72b-instruct',
    );
    expect(normalize('Qwen/Qwen2.5-72B-Instruct-GPTQ')).toBe(
      'qwen2.5-72b-instruct',
    );
    expect(normalize('my-awq-model')).toBe('my-awq-model');
  });
});

describe('models.dev catalog', () => {
  it('takes limits from the catalog before the regex tables', () => {
    expect(tokenLimit('catalog-model', 'input')).toBe(123_456);
    expect(tokenLimit('catalog-model', 'output')).toBe(7_890);
    expect(knownTokenLimit('catalog-model', 'output')).toBe(7_890);
    expect(hasExplicitOutputLimit('catalog-model')).toBe(false);
  });

  it('falls back per field when the catalog entry is partial', () => {
    expect(tokenLimit('qwen-catalog-context-only', 'input')).toBe(50_000);
    expect(tokenLimit('qwen-catalog-context-only', 'output')).toBe(32_768);
    expect(hasExplicitOutputLimit('qwen-catalog-context-only')).toBe(true);
  });

  it('lets a curated row on the other spelling outrank the catalog output', () => {
    // OUTPUT_PATTERNS is written against one spelling of a version while the
    // catalog commits both, so the spelling no row names fell through to
    // models.dev's unadjusted `output` (131,072) and outranked the 16,384
    // `/^glm-4\.7/` pins its twin to. `hasExplicitOutputLimit` reads the same
    // rule, or a limit this curated would not clamp an explicit max_tokens.
    expect(tokenLimit('glm-4-7', 'output')).toBe(16_384);
    expect(defaultOutputCeiling('glm-4-7')).toBe(16_384);
    expect(hasExplicitOutputLimit('glm-4-7')).toBe(true);
    // The twin is a fallback, not an override: `qwen3-8-max` keeps the 32,768
    // `/^qwen/` family row even though `qwen3.8-max` matches the more specific
    // `/^qwen3\.\d/` row at 65,536. That two-spelling gap predates the alias
    // pass (`/^qwen3\.\d/` has always been written dot-only) and closing it is
    // a curated-row decision, not something the fallback should settle.
    expect(tokenLimit('qwen3-8-max', 'output')).toBe(32_768);
  });

  it('ignores catalog windows too small for the agent loop', () => {
    expect(tokenLimit('qwen-catalog-tiny', 'input')).toBe(262_144);
  });

  it('looks the catalog up by normalized id', () => {
    expect(tokenLimit('provider/Catalog-Model:free', 'input')).toBe(123_456);
  });

  it('keeps the regex tables and defaults for models the catalog lacks', () => {
    expect(tokenLimit('gpt-5', 'input')).toBe(272_000);
    expect(tokenLimit('unknown-model', 'input')).toBe(DEFAULT_TOKEN_LIMIT);
    expect(hasExplicitOutputLimit('unknown-model')).toBe(false);
  });
});

describe('Bedrock model ids', () => {
  it('keeps the model name of a Bedrock id', () => {
    expect(normalize('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe(
      'claude-sonnet-4-5',
    );
    expect(normalize('anthropic.claude-3-5-sonnet-20240620-v1:0')).toBe(
      'claude-3-5-sonnet',
    );
    expect(normalize('global.anthropic.claude-opus-4-6-v1')).toBe(
      'claude-opus-4-6',
    );
    expect(
      normalize('bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0'),
    ).toBe('claude-sonnet-4-5');
    expect(normalize('qwen.qwen3-coder-480b-a35b-v1:0')).toBe(
      'qwen3-coder-480b-a35b',
    );

    for (const [bedrockId, bare] of [
      ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5'],
      ['global.anthropic.claude-opus-4-6-v1', 'claude-opus-4-6'],
      ['qwen.qwen3-coder-480b-a35b-v1:0', 'qwen3-coder-480b-a35b'],
    ] as Array<[string, string]>) {
      expect(tokenLimit(bedrockId)).toBe(tokenLimit(bare));
      expect(tokenLimit(bedrockId, 'output')).toBe(tokenLimit(bare, 'output'));
    }
    // Pinned absolutely too, so both sides falling back to the default
    // would not pass.
    expect(tokenLimit('global.anthropic.claude-opus-4-6-v1')).toBe(1_000_000);
  });

  it('handles every region, revision and provider shape', () => {
    // A hyphenated region and a revision without the `v`.
    expect(normalize('us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe(
      'claude-sonnet-4-5',
    );
    expect(normalize('openai.gpt-oss-120b-1:0')).toBe('gpt-oss-120b');
    expect(normalize('moonshotai.kimi-k2-thinking')).toBe('kimi-k2-thinking');
    // A provider missing from the list keeps its prefix, but drops the
    // revision instead of collapsing to `0`.
    expect(normalize('twelvelabs.pegasus-1-2-v1:0')).toBe(
      'twelvelabs.pegasus-1-2',
    );
    // OCI Generative AI serves Grok under the same `<publisher>.<model>`
    // shape.
    expect(normalize('xai.grok-4.3')).toBe('grok-4.3');
  });

  it("keeps the DeepSeek family name, which DeepSeek's Bedrock ids drop", () => {
    expect(normalize('deepseek.r1-v1:0')).toBe('deepseek-r1');
    expect(tokenLimit('deepseek.r1-v1:0')).toBe(tokenLimit('deepseek-r1'));
    expect(tokenLimit('deepseek.v3.2')).toBe(131_072);
    // The family is only re-attached when the model segment drops it.
    expect(normalize('deepseek.deepseek-r1-v1:0')).toBe('deepseek-r1');
    expect(tokenLimit('deepseek.deepseek-r1-v1:0', 'output')).toBe(65_536);
  });

  it.each([
    ['meta.llama3-3-70b-instruct-v1:0', 'llama3-3-70b-instruct'],
    ['amazon.nova-pro-v1:0', 'nova-pro'],
    ['mistral.mistral-large-2407-v1:0', 'mistral-large'],
    ['cohere.command-r-plus-v1:0', 'command-r-plus'],
    ['ai21.jamba-1-5-large-v1:0', 'jamba-1-5-large'],
    ['google.gemma-3-27b-it', 'gemma-3-27b-it'],
    ['minimax.minimax-m2-v1:0', 'minimax-m2'],
    ['nvidia.nemotron-nano-12b-v2-v1:0', 'nemotron-nano-12b'],
    ['writer.palmyra-x5-v1:0', 'palmyra-x5'],
  ])('drops the %s publisher prefix', (id, bare) => {
    expect(normalize(id)).toBe(bare);
    expect(normalize(id)).toBe(normalize(bare));
  });

  it('gives Bedrock gpt-oss the gpt-oss output limit, not the GPT fallback', () => {
    expect(tokenLimit('openai.gpt-oss-120b-1:0', 'output')).toBe(32_768);
    expect(tokenLimit('gpt-oss-120b', 'output')).toBe(32_768);
    expect(tokenLimit('gpt-4', 'output')).toBe(16_384);
  });

  it('caps older Bedrock Claude generations like their plain names', () => {
    expect(
      tokenLimit('us.anthropic.claude-opus-4-1-20250805-v1:0', 'output'),
    ).toBe(32_000);
    expect(
      defaultOutputCeiling('anthropic.claude-3-5-sonnet-20241022-v2:0'),
    ).toBe(8_192);
    expect(tokenLimit('anthropic.claude-instant-v1', 'output')).toBe(4_096);
  });

  it('gives Bedrock Claude the output ceiling of the plain name', () => {
    expect(defaultOutputCeiling('global.anthropic.claude-opus-4-6-v1')).toBe(
      defaultOutputCeiling('claude-opus-4-6'),
    );
    expect(defaultOutputCeiling('global.anthropic.claude-opus-4-6-v1')).toBe(
      128_000,
    );
  });
});
