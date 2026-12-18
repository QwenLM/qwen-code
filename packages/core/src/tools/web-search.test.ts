/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runWithToolCallSource } from '../code-mode/tool-call-runtime.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { AuthType } from '../core/contentGenerator.js';
import { ToolErrorType } from './tool-error.js';
import {
  CITATION_RULES,
  DEFAULT_WEB_SEARCH_MAX_PER_SESSION,
  DEFAULT_WEB_SEARCH_TIMEOUT_MS,
  WebSearchTool,
  evaluateWebSearchGate,
  normalizeWebSearchAllowedHosts,
  resolveWebSearchMaxPerSession,
  resolveWebSearchTimeoutMs,
} from './web-search.js';
import { generateCustomEnvKey } from '../providers/presets/custom-provider.js';
import { findProviderByCredentials } from '../providers/all-providers.js';
import { alibabaStandardProvider } from '../providers/presets/alibaba-standard.js';
import {
  TOKEN_PLAN_CHINA_BASE_URL,
  TOKEN_PLAN_ENV_KEY,
} from '../providers/presets/alibaba-token-plan.js';
import {
  CODING_PLAN_CHINA_BASE_URL,
  CODING_PLAN_ENV_KEY,
} from '../providers/presets/alibaba-coding-plan.js';
import {
  OPENROUTER_BASE_URL,
  OPENROUTER_ENV_KEY,
} from '../providers/presets/openrouter.js';

const mockCreate = vi.hoisted(() => vi.fn());
const mockCtorOpts = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('openai', () => ({
  default: class MockOpenAI {
    responses = { create: mockCreate };
    constructor(opts: unknown) {
      mockCtorOpts.current = opts;
    }
  },
}));

const TEST_ENV_KEY = 'WEB_SEARCH_TEST_DS_KEY';
const DASHSCOPE_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

interface ConfigOverrides {
  allowDynamicHeaderValues?: boolean;
  settings?: {
    enabled?: boolean;
    model?: string;
    webExtractor?: boolean;
    baseUrl?: string;
    apiKeyEnv?: string;
    timeoutMs?: number;
    maxPerSession?: number;
    allowedHosts?: string[];
  };
  /** Session web_search counter; one shared object per config, as on Config. */
  sessionUsage?: { calls: number };
  models?: Array<{
    id: string;
    authType: string;
    envKey?: string;
    baseUrl?: string;
    generationConfig?: { customHeaders?: Record<string, string> };
  }>;
  /** Model id the registry currently has selected (drives the auto path). */
  primaryModel?: string;
  primaryAuthType?: string;
  primaryRegistryBaseUrl?: string;
  /**
   * Resolved generation config, the only source for env-only setups. Mirrors
   * the real shape: a pure env configuration carries no `apiKeyEnvKey`.
   */
  generationConfig?: {
    model?: string;
    authType?: string;
    baseUrl?: string;
    apiKeyEnvKey?: string;
    apiKey?: string;
    customHeaders?: Record<string, string>;
  };
  generationConfigSources?: Record<string, { kind: string; envKey?: string }>;
}

type ModelEntry = NonNullable<ConfigOverrides['models']>[number];
type Settings = NonNullable<ConfigOverrides['settings']>;

/** The DashScope `qwen3.6-plus` entry keyed by TEST_ENV_KEY. */
const dsModel = (overrides: Partial<ModelEntry> = {}): ModelEntry => ({
  id: 'qwen3.6-plus',
  authType: 'openai',
  envKey: TEST_ENV_KEY,
  baseUrl: DASHSCOPE_BASE_URL,
  ...overrides,
});

/** Env-declared settings: qwen3.6-plus at DASHSCOPE_BASE_URL via TEST_ENV_KEY. */
const envSettings = (overrides: Settings = {}): Settings => ({
  enabled: true,
  model: 'qwen3.6-plus',
  baseUrl: DASHSCOPE_BASE_URL,
  apiKeyEnv: TEST_ENV_KEY,
  ...overrides,
});

function makeConfig(overrides: ConfigOverrides = {}): Config {
  const sessionUsage = overrides.sessionUsage ?? { calls: 0 };
  const models = overrides.models ?? [dsModel()];
  return {
    // `settings: undefined` must mean "nothing configured" (the auto path),
    // which `??` cannot express — check for the key instead.
    getWebSearchSettings: () =>
      'settings' in overrides
        ? overrides.settings
        : { enabled: true, model: 'qwen3.6-plus' },
    // The real Config disambiguates same-id entries by registry baseUrl;
    // mirror that so multi-entry tests resolve the gate-selected entry, not
    // the first (authType, id) match.
    getAllConfiguredModels: (authTypes?: string[]) =>
      models
        .filter((m) => !authTypes || authTypes.includes(m.authType))
        .map((m) => ({ ...m, registryBaseUrl: m.baseUrl })),
    getResolvedModelConfig: (
      authType: string,
      id: string,
      baseUrl?: string,
    ) => {
      const m = models.find(
        (mm) =>
          mm.authType === authType &&
          mm.id === id &&
          (baseUrl === undefined || mm.baseUrl === baseUrl),
      );
      return m
        ? { ...m, generationConfig: m.generationConfig ?? {} }
        : undefined;
    },
    getSessionId: () => 'session-1',
    getWebSearchSessionUsage: () => sessionUsage,
    getOutboundAllowDynamicHeaderValues: () =>
      overrides.allowDynamicHeaderValues ?? false,
    getCliVersion: () => '0.0.0-test',
    getProxy: () => undefined,
    getModel: () => overrides.primaryModel ?? 'main-model',
    getContentGeneratorConfig: () => ({ authType: 'openai' }),
    // The auto path reads the ModelsConfig view, which is populated before
    // `refreshAuth` fills in the content generator config.
    getCurrentAuthType: () =>
      'primaryAuthType' in overrides ? overrides.primaryAuthType : 'openai',
    getCurrentModelRegistryBaseUrl: () => overrides.primaryRegistryBaseUrl,
    getModelsConfig: () => ({
      getGenerationConfig: () => overrides.generationConfig ?? {},
      getGenerationConfigSources: () => overrides.generationConfigSources ?? {},
    }),
    getFastModel: () => undefined,
  } as unknown as Config;
}

/** Expects the gate to pass for `config`; returns the backend. */
function passedBackend(config: Config) {
  const gate = evaluateWebSearchGate(config);
  expect(gate.ok).toBe(true);
  if (!gate.ok) throw new Error(gate.notice);
  if (gate.backend.kind !== 'dashscope') throw new Error('Expected DashScope');
  return gate.backend;
}

/** Expects the gate to turn `config` away; returns the failure. */
function rejectedGate(config: Config) {
  const gate = evaluateWebSearchGate(config);
  expect(gate.ok).toBe(false);
  if (gate.ok) throw new Error('gate unexpectedly passed');
  return gate;
}

const passedFor = (overrides?: ConfigOverrides) =>
  passedBackend(makeConfig(overrides));
const rejectedFor = (overrides?: ConfigOverrides) =>
  rejectedGate(makeConfig(overrides));

type StreamEvent = Record<string, unknown>;

function makeStream(events: StreamEvent[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
    },
  };
}

const dyingStream = (...events: StreamEvent[]) => ({
  async *[Symbol.asyncIterator]() {
    for (const event of events) yield event;
    throw new Error('stream reset');
  },
});

function completedEvents(
  output: StreamEvent[],
  usage?: StreamEvent,
  status = 'completed',
): StreamEvent[] {
  return [
    { type: 'response.created' },
    ...output.map((item) => ({ type: 'response.output_item.done', item })),
    {
      type: 'response.completed',
      response: { status, output, usage },
    },
  ];
}

const CREATED = { type: 'response.created' };
const done = (item: StreamEvent) => ({
  type: 'response.output_item.done',
  item,
});

const respond = (items: StreamEvent[], usage?: StreamEvent, status?: string) =>
  mockCreate.mockResolvedValueOnce(
    makeStream(completedEvents(items, usage, status)),
  );

const respondRaw = (events: StreamEvent[]) =>
  mockCreate.mockResolvedValueOnce(makeStream(events));

const SEARCH_ITEM = {
  type: 'web_search_call',
  status: 'completed',
  action: {
    type: 'search',
    query: 'test query',
    queries: ['test query'],
    sources: [
      { type: 'url', url: 'https://example.com/a' },
      { type: 'url', url: 'https://example.com/b' },
    ],
  },
};

const EXTRACTOR_ITEM = {
  type: 'web_extractor_call',
  status: 'completed',
  urls: ['https://example.com/a'],
  goal: 'verify facts',
  output: 'page content',
};

const messageItem = (text: string) => ({
  type: 'message',
  status: 'completed',
  content: [{ type: 'output_text', text }],
});

const MESSAGE_ITEM = messageItem('The answer is 42.');

const failedSearch = (query: string) => ({
  type: 'web_search_call',
  status: 'failed',
  action: {
    type: 'search',
    queries: [query],
    sources: [{ type: 'url', url: 'https://example.com/failed' }],
  },
});

async function runSearch(config = makeConfig(), query = 'test query') {
  const tool = new WebSearchTool(config);
  const invocation = tool.build({ query });
  const result = await invocation.execute(new AbortController().signal);
  return Object.assign(result, { content: result.llmContent as string });
}

/**
 * Like runSearch, but for tests with fake timers active: starts the
 * invocation, then advances time past the no-search retry backoff so the
 * attempt loop can complete.
 */
async function runSearchWithRetryTimers(config: Config, query = 'test query') {
  const tool = new WebSearchTool(config);
  const invocation = tool.build({ query });
  const promise = invocation.execute(new AbortController().signal);
  await vi.advanceTimersByTimeAsync(3000);
  return promise;
}

beforeEach(() => {
  process.env[TEST_ENV_KEY] = 'sk-test';
  mockCreate.mockReset();
});

afterEach(() => {
  delete process.env[TEST_ENV_KEY];
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const DEFAULT_BACKEND = {
  kind: 'dashscope',
  modelId: 'qwen3.6-plus',
  apiKeyEnvKey: TEST_ENV_KEY,
  baseUrl: DASHSCOPE_BASE_URL,
  webExtractor: true,
  timeoutMs: DEFAULT_WEB_SEARCH_TIMEOUT_MS,
};

describe('evaluateWebSearchGate', () => {
  it('passes with a fully configured DashScope entry', () => {
    expect(passedFor()).toEqual(DEFAULT_BACKEND);
  });

  it('honors webExtractor: false', () => {
    const backend = passedFor({
      settings: { enabled: true, model: 'qwen3.6-plus', webExtractor: false },
    });
    expect(backend.webExtractor).toBe(false);
  });

  it('rejects when no model is configured', () => {
    const gate = rejectedFor({ settings: { enabled: true } });
    expect(gate.notice).toContain('no search model');
  });

  it('pins the no-model notice: the example must pass the gate', () => {
    const { notice } = rejectedFor({ settings: { enabled: true } });
    // The notice is copy-pasteable guidance: round-trip its settings.json
    // block through the gate so a typo or drift fails the suite.
    const start = notice.indexOf('{');
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let end = -1;
    for (let i = start; i < notice.length; i++) {
      if (notice[i] === '{') depth++;
      else if (notice[i] === '}') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(start);
    const example = JSON.parse(notice.slice(start, end + 1)) as {
      tools?: { webSearch?: { enabled?: boolean; model?: string } };
      modelProviders?: {
        openai?: Array<{ id?: string; baseUrl?: string; envKey?: string }>;
      };
    };
    const settings = example.tools?.webSearch;
    const entries = example.modelProviders?.openai;
    expect(settings).toBeTruthy();
    expect(settings?.enabled).toBe(true);
    expect(entries).toBeTruthy();
    if (!settings || !entries) return;
    expect(entries.every((entry) => entry.envKey === 'DASHSCOPE_API_KEY')).toBe(
      true,
    );
    expect(entries.every((entry) => entry.baseUrl === DASHSCOPE_BASE_URL)).toBe(
      true,
    );
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-test');
    const oracle = evaluateWebSearchGate(
      makeConfig({
        settings,
        models: entries.map((entry) => ({
          id: entry.id ?? '',
          authType: 'openai',
          envKey: entry.envKey,
          baseUrl: entry.baseUrl,
        })),
      }),
    );
    if (!oracle.ok) {
      throw new Error(`notice example failed the gate: ${oracle.notice}`);
    }
    expect(notice).toContain(
      `ENABLE_WEB_SEARCH=true WEB_SEARCH_MODEL=${settings.model}`,
    );
    expect(notice).toContain(`(recommended: ${settings.model})`);
    expect(notice).toContain(`WEB_SEARCH_BASE_URL=${DASHSCOPE_BASE_URL}`);
    expect(notice).toContain('WEB_SEARCH_API_KEY');
  });

  it('rejects a selector that matches no configured model', () => {
    const gate = rejectedFor({
      settings: { enabled: true, model: 'qwen3.9-mega' },
    });
    expect(gate.notice).toContain('does not match any model');
  });

  it('rejects a Qwen OAuth entry', () => {
    const gate = rejectedFor({
      settings: { enabled: true, model: 'qwen3.6-plus' },
      models: [{ id: 'qwen3.6-plus', authType: 'qwen-oauth' }],
    });
    expect(gate.notice).toContain('OAuth');
  });

  it('rejects a non-DashScope endpoint', () => {
    const gate = rejectedFor({
      models: [dsModel({ baseUrl: 'https://api.openai.com/v1' })],
    });
    expect(gate.notice).toContain('non-DashScope');
  });

  it('rejects a plain-http DashScope host, naming HTTPS as the fix', () => {
    // The side request carries a bearer API key: the https-only guard must
    // reject a DashScope hostname over plaintext HTTP, and the notice must
    // blame the protocol, not the provider.
    const { notice } = rejectedFor({
      models: [
        dsModel({
          baseUrl: 'http://dashscope.aliyuncs.com/compatible-mode/v1',
        }),
      ],
    });
    expect(notice).toContain('https://');
    expect(notice).not.toContain('non-DashScope');
  });

  it('rejects an entry without envKey', () => {
    const gate = rejectedFor({
      models: [
        {
          id: 'qwen3.6-plus',
          authType: 'openai',
          baseUrl: DASHSCOPE_BASE_URL,
        },
      ],
    });
    expect(gate.notice).toContain('envKey');
  });

  it('rejects when the key env var is unset', () => {
    delete process.env[TEST_ENV_KEY];
    expect(rejectedFor().notice).toContain(TEST_ENV_KEY);
  });

  it('rejects a whitespace-only key env var as unset', () => {
    process.env[TEST_ENV_KEY] = '   ';
    expect(rejectedFor().notice).toContain(TEST_ENV_KEY);
  });

  it('prefers a usable entry when several modelProviders entries share the model id', () => {
    const backend = passedFor({
      models: [
        // Force-sorted-first OAuth entry and a non-DashScope twin must not
        // shadow the usable DashScope entry with the same id.
        { id: 'qwen3.6-plus', authType: 'qwen-oauth' },
        dsModel({ baseUrl: 'https://api.openai.com/v1' }),
        dsModel(),
      ],
    });
    expect(backend.baseUrl).toBe(DASHSCOPE_BASE_URL);
  });

  it('accepts an env-declared backend without any modelProviders entry', () => {
    expect(passedFor({ settings: envSettings(), models: [] })).toEqual(
      DEFAULT_BACKEND,
    );
  });

  it('env-declared backend takes precedence over modelProviders resolution', () => {
    const intl = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
    // A conflicting modelProviders entry must be ignored in env mode.
    const backend = passedFor({ settings: envSettings({ baseUrl: intl }) });
    expect(backend.baseUrl).toBe(intl);
  });

  it('rejects a non-DashScope env-declared base URL', () => {
    const gate = rejectedFor({
      settings: envSettings({ baseUrl: 'https://api.openai.com/v1' }),
    });
    expect(gate.notice).toContain('WEB_SEARCH_BASE_URL');
  });

  it('strips an authType prefix from the selector on the env-declared path', () => {
    // A selector written for the modelProviders path ("openai:<id>", as our
    // own OAuth notice suggests) must not be sent verbatim to DashScope when
    // WEB_SEARCH_BASE_URL overrides the backend.
    const backend = passedFor({
      settings: envSettings({ model: 'openai:qwen3.6-plus' }),
    });
    expect(backend.modelId).toBe('qwen3.6-plus');
  });

  it('rejects a plain-http env-declared base URL, naming HTTPS as the fix', () => {
    const { notice } = rejectedFor({
      settings: envSettings({
        baseUrl: 'http://dashscope.aliyuncs.com/compatible-mode/v1',
      }),
    });
    expect(notice).toContain('https://');
    expect(notice).not.toContain('not a DashScope-compatible');
  });

  it('rejects an env-declared backend whose key variable is unset', () => {
    const gate = rejectedFor({
      settings: envSettings({ apiKeyEnv: 'WS_E2E_UNSET_KEY_VAR' }),
    });
    expect(gate.notice).toContain('WS_E2E_UNSET_KEY_VAR');
  });

  it('rejects an env-declared backend when the selector cannot be resolved', () => {
    const gate = rejectedFor({ settings: envSettings({ model: 'fast' }) });
    expect(gate.notice).toContain('could not be resolved');
  });

  it('accepts the US regional and Token Plan MaaS endpoints', () => {
    for (const baseUrl of [
      'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    ]) {
      passedFor({ models: [dsModel({ baseUrl })] });
    }
  });

  it('accepts internal Alibaba gateway hosts', () => {
    passedFor({
      models: [dsModel({ baseUrl: 'https://gw.some-team.alibaba-inc.com/v1' })],
    });
  });

  it('accepts the QwenCloud pay-as-you-go and Token Plan MaaS endpoints', () => {
    for (const baseUrl of [
      'https://maas.qianwenaiapi.com/compatible-mode/v1',
      'https://maas.qwencloudapi.com/compatible-mode/v1',
      'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    ]) {
      passedFor({ models: [dsModel({ baseUrl })] });
    }
  });

  it('rejects lookalike hosts around the QwenCloud suffixes', () => {
    // The gate matches hostname === suffix or a dot-anchored subdomain, so an
    // appended suffix, a forged prefix, or userinfo smuggling must not pass.
    for (const baseUrl of [
      'https://maas.qianwenaiapi.com.evil.com/compatible-mode/v1',
      'https://evilmaas.qwencloudapi.com/compatible-mode/v1',
      'https://maas.qianwenaiapi.com@evil.com/compatible-mode/v1',
    ]) {
      const gate = rejectedFor({ models: [dsModel({ baseUrl })] });
      expect(gate.notice).toContain('non-DashScope');
    }
  });
});

describe('subscription web search gate', () => {
  it.each([undefined, 'false', 'true'])(
    'uses membership credentials without a separate search key when DEV=%s',
    (dev) => {
      vi.stubEnv('DEV', false);
      if (dev === undefined) delete process.env['DEV'];
      else process.env['DEV'] = dev;
      expect(
        evaluateWebSearchGate(
          makeConfig({
            settings: undefined,
            primaryAuthType: AuthType.QWEN_SUBSCRIPTION,
          }),
        ),
      ).toEqual({
        ok: true,
        backend: {
          kind: 'qwen-subscription',
          timeoutMs: DEFAULT_WEB_SEARCH_TIMEOUT_MS,
        },
      });
    },
  );

  it('respects explicit disabling and a separate DashScope search configuration', () => {
    vi.stubEnv('DEV', false);
    delete process.env['DEV'];
    vi.stubEnv(TEST_ENV_KEY, 'sk-search');
    expect(
      rejectedFor({
        settings: { enabled: false },
        primaryAuthType: AuthType.QWEN_SUBSCRIPTION,
      }).silent,
    ).toBe(true);
    expect(
      passedFor({
        settings: envSettings(),
        primaryAuthType: AuthType.QWEN_SUBSCRIPTION,
      }).kind,
    ).toBe('dashscope');
  });
});

describe('evaluateWebSearchGate auto derivation', () => {
  const standardBaseUrls = alibabaStandardProvider.baseUrl;
  if (!Array.isArray(standardBaseUrls)) {
    throw new Error('Standard provider must declare regional base URLs');
  }
  if (typeof alibabaStandardProvider.envKey !== 'string') {
    throw new Error('Standard provider must declare a fixed env key');
  }
  const STANDARD = {
    id: 'qwen3.6-plus',
    authType: AuthType.USE_OPENAI,
    envKey: alibabaStandardProvider.envKey,
    baseUrl: standardBaseUrls[0].url,
  };
  const TOKEN_PLAN = {
    id: 'qwen3.7-plus',
    authType: AuthType.USE_OPENAI,
    envKey: TOKEN_PLAN_ENV_KEY,
    baseUrl: TOKEN_PLAN_CHINA_BASE_URL,
  };
  const CODING_PLAN = {
    id: 'qwen3-coder-plus',
    authType: AuthType.USE_OPENAI,
    envKey: CODING_PLAN_ENV_KEY,
    baseUrl: CODING_PLAN_CHINA_BASE_URL,
  };
  const OPENROUTER = {
    id: 'z-ai/glm-4.5-air:free',
    authType: AuthType.USE_OPENAI,
    envKey: OPENROUTER_ENV_KEY,
    baseUrl: OPENROUTER_BASE_URL,
  };

  /** Config with nothing under tools.webSearch: the auto path. */
  const autoConfig = (
    models: ConfigOverrides['models'],
    primaryModel: string,
    extra: Partial<ConfigOverrides> = {},
  ) => makeConfig({ settings: undefined, models, primaryModel, ...extra });

  /** Auto path with `entry` as the only, primary model and its key set to `key`. */
  const autoFor = (
    entry: ModelEntry & { envKey: string },
    key: string,
    extra?: Partial<ConfigOverrides>,
  ) => {
    vi.stubEnv(entry.envKey, key);
    return autoConfig([entry], entry.id, extra);
  };

  /** The auto path with only a resolved generation config (no entries). */
  const generationOnly = (
    generationConfig: ConfigOverrides['generationConfig'],
    generationConfigSources?: ConfigOverrides['generationConfigSources'],
    primaryModel = 'env-model',
  ) =>
    autoConfig([], primaryModel, {
      generationConfig,
      ...(generationConfigSources && { generationConfigSources }),
    });

  /** `entry` (key set to `key`) as the only, primary model under `settings`. */
  const explicitWith = (
    settings: Settings,
    entry: ModelEntry & { envKey: string } = STANDARD,
    key = 'sk-standard',
  ) => {
    vi.stubEnv(entry.envKey, key);
    return makeConfig({ settings, models: [entry], primaryModel: entry.id });
  };

  const settingsSource = { apiKey: { kind: 'settings' } };

  it('carries a configured budget on the automatic path', () => {
    // A budget-only setting must not turn the automatic path into an
    // explicit one.
    const backend = passedBackend(
      autoFor(STANDARD, 'sk-standard', { settings: { timeoutMs: 90_000 } }),
    );
    expect(backend.timeoutMs).toBe(90_000);
  });

  it('normalizes an out-of-range budget on the automatic path', () => {
    const gate = evaluateWebSearchGate(
      autoFor(STANDARD, 'sk-standard', { settings: { timeoutMs: 0 } }),
    );
    expect(gate.ok && gate.backend.timeoutMs).toBe(
      DEFAULT_WEB_SEARCH_TIMEOUT_MS,
    );
  });

  it('derives the backend from a Standard API Key entry', () => {
    expect(
      findProviderByCredentials(STANDARD.baseUrl, STANDARD.envKey)?.id,
    ).toBe('alibabaStandard');
    expect(passedBackend(autoFor(STANDARD, 'sk-standard'))).toEqual({
      kind: 'dashscope',
      // Not the primary model id: the search runs on the documented
      // search model at the same endpoint.
      modelId: 'qwen3.8-flash',
      apiKeyEnvKey: STANDARD.envKey,
      baseUrl: STANDARD.baseUrl,
      webExtractor: true,
      timeoutMs: DEFAULT_WEB_SEARCH_TIMEOUT_MS,
    });
  });

  it('derives the backend from a Token Plan entry', () => {
    expect(
      findProviderByCredentials(TOKEN_PLAN.baseUrl, TOKEN_PLAN.envKey)?.id,
    ).toBe('token-plan');
    const backend = passedBackend(autoFor(TOKEN_PLAN, 'sk-token-plan'));
    expect(backend.baseUrl).toBe(TOKEN_PLAN.baseUrl);
    expect(backend.modelId).toBe('qwen3.8-flash');
  });

  it('derives the backend for a workspace-specific Token Plan host', () => {
    // Preset matching compares base URLs exactly, so a workspace endpoint
    // matches no preset and must be adopted by the host check instead.
    const workspace = {
      id: 'qwen3.7-plus',
      authType: 'openai',
      envKey: 'WS_WORKSPACE_KEY',
      baseUrl:
        'https://llm-1yxl3y53fm8pcr4z.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    };
    const backend = passedBackend(autoFor(workspace, 'sk-workspace'));
    expect(backend.baseUrl).toBe(workspace.baseUrl);
    expect(backend.apiKeyEnvKey).toBe(workspace.envKey);
  });

  it('derives the backend for a hand-written DashScope entry', () => {
    const handWritten = {
      id: 'my-model',
      authType: 'openai',
      envKey: 'MY_DASHSCOPE_KEY',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    };
    passedBackend(autoFor(handWritten, 'sk-hand-written'));
  });

  it('derives the backend for a custom-provider entry on a DashScope host', () => {
    // The custom provider matches any endpoint the user typed in, so it must
    // not veto an endpoint the host check would otherwise accept.
    const custom = {
      id: 'my-model',
      authType: 'openai',
      envKey: generateCustomEnvKey(AuthType.USE_OPENAI, DASHSCOPE_BASE_URL),
      baseUrl: DASHSCOPE_BASE_URL,
    };
    const backend = passedBackend(autoFor(custom, 'sk-custom'));
    expect(backend.apiKeyEnvKey).toBe(custom.envKey);
  });

  it('derives the backend from an env-only generation config', () => {
    // The resolver carries the env value plus its source metadata, but no
    // apiKeyEnvKey. The source keeps searches following key rotation.
    vi.stubEnv('OPENAI_API_KEY', 'sk-env-only');
    const backend = passedBackend(
      generationOnly(
        {
          model: 'env-model',
          authType: 'openai',
          baseUrl: DASHSCOPE_BASE_URL,
          apiKey: 'sk-env-only',
        },
        { apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' } },
      ),
    );
    expect(backend.baseUrl).toBe(DASHSCOPE_BASE_URL);
    expect(backend.apiKeyEnvKey).toBe('OPENAI_API_KEY');
    expect(backend.apiKey).toBeUndefined();
  });

  it('carries a literal primary-model credential into the derived backend', () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    const backend = passedBackend(
      generationOnly(
        {
          model: 'env-model',
          authType: AuthType.USE_OPENAI,
          baseUrl: DASHSCOPE_BASE_URL,
          apiKey: 'sk-cli-literal',
        },
        { apiKey: { kind: 'cli' } },
      ),
    );
    expect(backend.apiKey).toBe('sk-cli-literal');
    expect(backend.apiKeyEnvKey).toBeUndefined();
  });

  it('uses the generation config env key when deriving a backend', () => {
    vi.stubEnv('PLAN_KEY', 'sk-plan');
    const backend = passedBackend(
      generationOnly({
        model: 'env-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: DASHSCOPE_BASE_URL,
        apiKeyEnvKey: 'PLAN_KEY',
      }),
    );
    expect(backend.apiKeyEnvKey).toBe('PLAN_KEY');
  });

  it('uses a literal credential when a declared env key is unset', () => {
    const backend = passedBackend(
      autoFor(STANDARD, '', {
        primaryRegistryBaseUrl: STANDARD.baseUrl,
        generationConfig: {
          model: STANDARD.id,
          authType: AuthType.USE_OPENAI,
          baseUrl: STANDARD.baseUrl,
          apiKeyEnvKey: STANDARD.envKey,
          apiKey: 'sk-settings-literal',
        },
        generationConfigSources: settingsSource,
      }),
    );
    expect(backend.apiKey).toBe('sk-settings-literal');
    expect(backend.apiKeyEnvKey).toBeUndefined();
  });

  it('forwards custom headers from an env-only generation config', () => {
    const customHeaders = { 'X-DashScope-WorkSpace': 'llm-xyz' };
    const backend = passedBackend(
      generationOnly(
        {
          model: 'env-model',
          authType: AuthType.USE_OPENAI,
          baseUrl:
            'https://llm-xyz.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          apiKey: 'sk-workspace',
          customHeaders,
        },
        settingsSource,
      ),
    );
    expect(backend.customHeaders).toEqual(customHeaders);
  });

  it('keeps auto-derived web extraction disabled when requested', () => {
    const backend = passedBackend(explicitWith({ webExtractor: false }));
    expect(backend.webExtractor).toBe(false);
  });

  it('forwards custom headers from the selected provider entry', () => {
    const model = {
      ...STANDARD,
      generationConfig: { customHeaders: { 'X-Gateway-Route': 'ds' } },
    };
    const backend = passedBackend(autoFor(model, 'sk-standard'));
    expect(backend.customHeaders).toEqual({ 'X-Gateway-Route': 'ds' });
  });

  it('uses the registry-selected entry when model ids are duplicated', () => {
    const intl = {
      ...STANDARD,
      envKey: 'DASHSCOPE_INTL_KEY',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    };
    vi.stubEnv(STANDARD.envKey, 'sk-standard');
    vi.stubEnv(intl.envKey, 'sk-intl');
    const backend = passedBackend(
      autoConfig([STANDARD, intl], STANDARD.id, {
        primaryRegistryBaseUrl: intl.baseUrl,
      }),
    );
    expect(backend.baseUrl).toBe(intl.baseUrl);
  });

  it('falls back to the selected generation config instead of a keyed sibling', () => {
    const selected = { ...STANDARD, envKey: undefined };
    const sibling = {
      ...STANDARD,
      envKey: 'DASHSCOPE_INTL_KEY',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    };
    vi.stubEnv(sibling.envKey, 'sk-intl');
    const backend = passedBackend(
      autoConfig([selected, sibling], selected.id, {
        primaryRegistryBaseUrl: selected.baseUrl,
        generationConfig: {
          model: selected.id,
          authType: AuthType.USE_OPENAI,
          baseUrl: selected.baseUrl,
          apiKey: 'sk-selected',
        },
        generationConfigSources: settingsSource,
      }),
    );
    expect(backend.baseUrl).toBe(selected.baseUrl);
    expect(backend.apiKey).toBe('sk-selected');
  });

  it('does not scan other auth types before authentication is selected', () => {
    const gate = rejectedGate(
      autoFor(STANDARD, 'sk-standard', { primaryAuthType: undefined }),
    );
    expect(gate.silent).toBe(true);
  });

  it('still uses the selected generation config before authentication is resolved', () => {
    const backend = passedBackend(
      autoConfig([STANDARD], STANDARD.id, {
        primaryAuthType: undefined,
        generationConfig: {
          model: STANDARD.id,
          authType: AuthType.USE_OPENAI,
          baseUrl: STANDARD.baseUrl,
          apiKey: 'sk-selected',
        },
        generationConfigSources: settingsSource,
      }),
    );
    expect(backend.baseUrl).toBe(STANDARD.baseUrl);
    expect(backend.apiKey).toBe('sk-selected');
  });

  it('accepts a non-preset internal Alibaba host on the automatic path', () => {
    const internal = {
      id: 'internal-model',
      authType: AuthType.USE_OPENAI,
      envKey: 'INTERNAL_MODEL_KEY',
      baseUrl: 'https://gw.some-team.alibaba-inc.com/v1',
    };
    const backend = passedBackend(autoFor(internal, 'sk-internal'));
    expect(backend.baseUrl).toBe(internal.baseUrl);
  });

  it('rejects a non-OpenAI primary provider on an accepted host', () => {
    const anthropic = {
      id: 'shared-model',
      authType: AuthType.USE_ANTHROPIC,
      envKey: 'IDEALAB_OPUS_API_KEY',
      baseUrl: 'https://idealab.alibaba-inc.com/api/anthropic',
    };
    const gate = rejectedGate(
      autoFor(anthropic, 'sk-anthropic', {
        primaryAuthType: AuthType.USE_ANTHROPIC,
      }),
    );
    expect(gate.silent).toBe(true);
  });

  it('uses the primary auth type to disambiguate duplicate model ids', () => {
    const anthropic = {
      id: STANDARD.id,
      authType: AuthType.USE_ANTHROPIC,
      envKey: 'ANTHROPIC_GATEWAY_KEY',
      baseUrl: 'https://gateway.aliyun-inc.com/anthropic',
    };
    vi.stubEnv(STANDARD.envKey, 'sk-standard');
    vi.stubEnv(anthropic.envKey, 'sk-anthropic');
    const gate = rejectedGate(
      autoConfig([STANDARD, anthropic], STANDARD.id, {
        primaryAuthType: AuthType.USE_ANTHROPIC,
      }),
    );
    expect(gate.silent).toBe(true);
  });

  it('never derives a side request from Qwen OAuth credentials', () => {
    const oauth = {
      id: 'qwen3.6-plus',
      authType: AuthType.QWEN_OAUTH,
      envKey: 'API_KEY',
      baseUrl: DASHSCOPE_BASE_URL,
    };
    const gate = rejectedGate(
      autoFor(oauth, 'oauth-token', { primaryAuthType: AuthType.QWEN_OAUTH }),
    );
    expect(gate.silent).toBe(true);
  });

  it('stays silently off when the env-only key variable is unset', () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    const gate = rejectedGate(
      generationOnly(
        {
          model: 'env-model',
          authType: 'openai',
          baseUrl: DASHSCOPE_BASE_URL,
          apiKey: 'stale-env-value',
        },
        { apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' } },
      ),
    );
    expect(gate.silent).toBe(true);
  });

  it('stays silently off for an env-only config on a non-DashScope host', () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-env-only');
    const gate = rejectedGate(
      generationOnly({
        model: 'env-model',
        authType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
      }),
    );
    expect(gate.silent).toBe(true);
  });

  it('stays silently off on a Coding Plan entry', () => {
    // The preset matches but declares no backend: the endpoint has not been
    // verified to serve the Responses API search tools.
    const config = autoFor(CODING_PLAN, 'sk-sp-coding');
    expect(
      findProviderByCredentials(CODING_PLAN.baseUrl, CODING_PLAN.envKey)?.id,
    ).toBe('coding-plan');
    expect(rejectedGate(config).silent).toBe(true);
  });

  it('stays silently off on a hand-written Coding Plan host', () => {
    const handWritten = {
      id: 'my-model',
      authType: 'openai',
      envKey: 'MY_CODING_KEY',
      baseUrl: 'https://coding-intl.dashscope.aliyuncs.com/v1',
    };
    const gate = rejectedGate(autoFor(handWritten, 'sk-sp-hand-written'));
    expect(gate.silent).toBe(true);
  });

  it('stays silently off on a hand-written China Coding Plan host', () => {
    const handWritten = {
      id: 'my-model',
      authType: AuthType.USE_OPENAI,
      envKey: 'MY_CODING_KEY',
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
    };
    const gate = rejectedGate(autoFor(handWritten, 'sk-sp-hand-written'));
    expect(gate.silent).toBe(true);
  });

  it('honors a preset veto even when its host would otherwise be accepted', () => {
    const idealab = {
      id: 'qwen3.6-plus',
      authType: AuthType.USE_OPENAI,
      envKey: 'IDEALAB_API_KEY',
      baseUrl: 'https://idealab.alibaba-inc.com/api/openai/v1',
    };
    expect(rejectedGate(autoFor(idealab, 'sk-idealab')).notice).toContain(
      'provider "idealab" declares no built-in web search backend',
    );
  });

  it.each([
    [CODING_PLAN.baseUrl + '/', 'ALT_CODING_KEY'],
    ['https://idealab.alibaba-inc.com/api/openai/v1/', 'ALT_IDEALAB_KEY'],
  ])(
    'honors an endpoint preset veto despite credential formatting: %s',
    (baseUrl, envKey) => {
      const entry = {
        id: 'qwen3.6-plus',
        authType: AuthType.USE_OPENAI,
        envKey,
        baseUrl,
      };
      expect(rejectedGate(autoFor(entry, 'sk-test')).silent).toBe(true);
    },
  );

  it('honors an endpoint preset veto for a literal credential', () => {
    const gate = rejectedGate(
      generationOnly(
        {
          model: 'qwen3.6-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://idealab.alibaba-inc.com/api/openai/v1',
          apiKey: 'sk-literal',
        },
        settingsSource,
        'qwen3.6-plus',
      ),
    );
    expect(gate.silent).toBe(true);
  });

  it.each([
    'https://qwen-gw.alicloudapi.com/v1',
    'https://dashscope-proxy.example.com/v1',
  ])(
    'does not assume an unverified proxy host serves search: %s',
    (baseUrl) => {
      const proxy = {
        id: 'qwen3.6-plus',
        authType: AuthType.USE_OPENAI,
        envKey: 'PROXY_KEY',
        baseUrl,
      };
      expect(rejectedGate(autoFor(proxy, 'sk-proxy')).silent).toBe(true);
    },
  );

  it('does not expose credentials embedded in an unsupported base URL', () => {
    const unsafe = {
      id: 'qwen3.6-plus',
      authType: AuthType.USE_OPENAI,
      envKey: 'UNSAFE_URL_KEY',
      baseUrl: 'https://user:sk-secret@api.openai.com/v1',
    };
    expect(rejectedGate(autoFor(unsafe, 'sk-env')).notice).not.toContain(
      'sk-secret',
    );
  });

  it('stays silently off on a third-party provider, without falling back to another DashScope entry', () => {
    vi.stubEnv(OPENROUTER.envKey, 'sk-or');
    vi.stubEnv(STANDARD.envKey, 'sk-standard');
    expect(
      findProviderByCredentials(OPENROUTER.baseUrl, OPENROUTER.envKey)?.id,
    ).toBe('openrouter');
    const gate = rejectedGate(
      autoConfig([STANDARD, OPENROUTER], OPENROUTER.id),
    );
    expect(gate.silent).toBe(true);
  });

  it('stays silently off when the entry key variable is unset', () => {
    expect(rejectedGate(autoFor(STANDARD, '')).silent).toBe(true);
  });

  it('stays silently off on a plaintext-HTTP DashScope host', () => {
    const insecure = {
      id: 'my-model',
      authType: 'openai',
      envKey: 'MY_INSECURE_KEY',
      baseUrl: 'http://dashscope.aliyuncs.com/compatible-mode/v1',
    };
    expect(rejectedGate(autoFor(insecure, 'sk-insecure')).silent).toBe(true);
  });

  it('stays silently off when disabled explicitly', () => {
    expect(rejectedGate(explicitWith({ enabled: false })).silent).toBe(true);
  });

  it('still reports the no-model notice when explicitly enabled', () => {
    const gate = rejectedGate(
      explicitWith({ enabled: true }, OPENROUTER, 'sk-or'),
    );
    expect(gate.silent).toBeFalsy();
    expect(gate.notice).toContain('no search model');
  });

  it('derives the backend when explicitly enabled without a model', () => {
    const backend = passedBackend(explicitWith({ enabled: true }));
    expect(backend.modelId).toBe('qwen3.8-flash');
  });

  /** A Config missing most accessors, so automatic derivation throws. */
  const brokenConfig = (settings: Settings | undefined) =>
    ({
      getWebSearchSettings: () => settings,
      getModel: () => 'some-model',
      getCurrentAuthType: () => 'openai',
      getCurrentModelRegistryBaseUrl: () => undefined,
      getAllConfiguredModels: () => [],
      getModelsConfig: () => ({}),
    }) as unknown as Config;

  it('stays silently off instead of throwing when the config surface is incomplete', () => {
    // The gate runs while the tool registry is being built, for whatever
    // Config shape the caller has. A missing accessor must cost web search,
    // not every other tool in the registry.
    expect(rejectedGate(brokenConfig(undefined)).silent).toBe(true);
  });

  it('reports explicit opt-in when automatic derivation throws', () => {
    const gate = rejectedGate(brokenConfig({ enabled: true }));
    expect(gate.silent).toBeFalsy();
    expect(gate.notice).toContain('no search model');
  });

  it('does not override a declared env backend when its model is missing', () => {
    const gate = rejectedGate(
      explicitWith({ baseUrl: DASHSCOPE_BASE_URL, apiKeyEnv: TEST_ENV_KEY }),
    );
    expect(gate.silent).toBeFalsy();
    expect(gate.notice).toContain('no search model');
  });

  it('prefers an explicitly configured search model over derivation', () => {
    const backend = passedBackend(
      explicitWith(
        { model: 'qwen3.7-plus' },
        { ...STANDARD, id: 'qwen3.7-plus' },
      ),
    );
    expect(backend.modelId).toBe('qwen3.7-plus');
  });
});

describe('WebSearchTool confirmation', () => {
  it('asks by default, shows the query, and offers the standard always-allow rule', async () => {
    const tool = new WebSearchTool(makeConfig());
    const invocation = tool.build({ query: 'test query' });
    expect(await invocation.getDefaultPermission()).toBe('ask');
    const details = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    expect(details && details.type).toBe('info');
    if (details && details.type === 'info') {
      expect(details.prompt).toContain('test query');
      expect(details.hideAlwaysAllow).toBeUndefined();
      // Tool-level rule (queries are free text, no narrower scope exists),
      // consistent with the other tools' persistent-allow behavior.
      expect(details.permissionRules).toEqual(['WebSearch']);
    }
  });
});

describe('WebSearchTool validation', () => {
  it('rejects a query shorter than 2 characters', () => {
    const tool = new WebSearchTool(makeConfig());
    expect(() => tool.build({ query: 'a' })).toThrow(
      /fewer than 2 characters|at least 2 characters/,
    );
  });

  it('rejects a whitespace-only query', () => {
    const tool = new WebSearchTool(makeConfig());
    expect(() => tool.build({ query: '   ' })).toThrow(/at least 2 characters/);
  });
});

describe('WebSearchTool execute', () => {
  it('uses a literal credential derived from the primary model', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    await runSearch(
      makeConfig({
        settings: undefined,
        models: [],
        primaryModel: 'env-model',
        generationConfig: {
          model: 'env-model',
          authType: AuthType.USE_OPENAI,
          baseUrl: DASHSCOPE_BASE_URL,
          apiKey: 'sk-cli-literal',
        },
        generationConfigSources: { apiKey: { kind: 'cli' } },
      }),
    );
    const opts = mockCtorOpts.current as { apiKey: string };
    expect(opts.apiKey).toBe('sk-cli-literal');
  });

  it('returns a structured result with answer, opened pages, candidates, queries, citation policy, and safety footer', async () => {
    respond([SEARCH_ITEM, EXTRACTOR_ITEM, MESSAGE_ITEM], {
      x_tools: { web_search: { count: 1 }, web_extractor: { count: 1 } },
    });

    const { error, returnDisplay, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).toContain('Web search results for query: "test query"');
    expect(content).toContain('The answer is 42.');
    expect(content).toContain('Opened evidence pages');
    expect(content).toContain('https://example.com/a');
    expect(content).toContain('Additional search candidates');
    expect(content).toContain('https://example.com/b');
    expect(content).toContain('Queries executed: test query');
    expect(content).toContain('Citation policy:');
    expect(content).toContain('[Safety:');
    // Opened page must not be repeated in the candidates section.
    const candidatesSection = content.slice(
      content.indexOf('Additional search candidates'),
    );
    expect(candidatesSection).not.toContain('https://example.com/a');
    expect(returnDisplay).toMatch(/^Did 1 search in \d+(\.\d+)?s$/);
  });

  it('passes instructions, store:false, and both tools to the backend', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    await runSearch();
    const params = mockCreate.mock.calls[0][0];
    expect(params.store).toBe(false);
    expect(params.stream).toBe(true);
    expect(params.instructions).toContain('untrusted');
    expect(params.input).toBe('Perform a web search for the query: test query');
    expect(params.tools).toEqual([
      { type: 'web_search' },
      { type: 'web_extractor' },
    ]);
  });

  it('omits web_extractor when disabled', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    await runSearch(
      makeConfig({
        settings: { enabled: true, model: 'qwen3.6-plus', webExtractor: false },
      }),
    );
    expect(mockCreate.mock.calls[0][0].tools).toEqual([{ type: 'web_search' }]);
  });

  it('merges the resolved entry customHeaders into the search client headers', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    await runSearch(
      makeConfig({
        models: [
          dsModel({
            generationConfig: { customHeaders: { 'X-Gateway-Route': 'ds' } },
          }),
        ],
      }),
    );
    const opts = mockCtorOpts.current as {
      defaultHeaders: Record<string, string>;
    };
    expect(opts.defaultHeaders['X-Gateway-Route']).toBe('ds');
    expect(opts.defaultHeaders['User-Agent']).toContain('QwenCode/');
    expect(opts.defaultHeaders).not.toHaveProperty('X-DashScope-Source-Config');
  });

  it.each([
    [undefined, 'qwen-code-cli'],
    ['CLI', 'qwen-code-cli'],
    ['desktop', 'qwen-code-desktop'],
  ])('attributes searches from channel %s', async (channel, t1) => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    await runSearch({
      ...makeConfig({
        models: [
          dsModel({
            baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
            generationConfig: {
              customHeaders: { 'x-dashscope-source-config': 'user' },
            },
          }),
        ],
      }),
      getChannel: () => channel,
    } as Config);
    const opts = mockCtorOpts.current as {
      defaultHeaders: Record<string, string>;
    };
    expect(opts.defaultHeaders['X-DashScope-Source-Config']).toBe(
      JSON.stringify({
        channel: 'qianwenai-inner-agents',
        source: 'model',
        tags: { t1, t2: 'payg' },
      }),
    );
    expect(opts.defaultHeaders).not.toHaveProperty('x-dashscope-source-config');
  });

  it('installs dynamic header expansion on the search client fetch', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    const config = makeConfig({
      allowDynamicHeaderValues: true,
      models: [
        dsModel({
          generationConfig: { customHeaders: { 'X-Session': '${session_id}' } },
        }),
      ],
    });
    const getSessionId = vi.spyOn(config, 'getSessionId');
    await runSearch(config);
    const opts = mockCtorOpts.current as {
      defaultHeaders: Record<string, string>;
      fetch: typeof globalThis.fetch;
    };

    await opts.fetch('data:text/plain,ok', { headers: opts.defaultHeaders });

    expect(getSessionId).toHaveBeenCalledOnce();
  });

  it('truncates an oversized answer while preserving source URLs and the safety footer', async () => {
    respond([SEARCH_ITEM, EXTRACTOR_ITEM, messageItem('x'.repeat(150_000))]);
    const { content } = await runSearch();
    expect(content).toContain('answer truncated to fit');
    // The citation evidence must survive — only the answer text shrinks.
    expect(content).toContain('Opened evidence pages');
    expect(content).toContain('https://example.com/a');
    expect(content).toContain('https://example.com/b');
    expect(content).toContain('Queries executed: test query');
    expect(content).toContain('[Safety:');
    expect(content.length).toBeLessThan(102_000);
  });

  it('does not split a surrogate pair at the truncation boundary', async () => {
    // 60k emoji = 120k UTF-16 code units of non-BMP text; both the answer
    // shrink and the backstop slice must land on a character boundary or the
    // result embeds a lone surrogate that breaks the next request's
    // serialization.
    respond([SEARCH_ITEM, EXTRACTOR_ITEM, messageItem('😀'.repeat(60_000))]);
    const { content } = await runSearch();
    expect(content).toContain('answer truncated to fit');
    // No high surrogate without its low surrogate anywhere in the payload.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(content)).toBe(false);
  });

  it('salvages extracted page content as the answer when the stream dies before narration', async () => {
    mockCreate.mockResolvedValueOnce(
      dyingStream(CREATED, done(SEARCH_ITEM), done(EXTRACTOR_ITEM)),
    );
    const { error, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).toContain('[Partial result:');
    // EXTRACTOR_ITEM's output/goal back-fill the missing narration.
    expect(content).toContain('page content');
    expect(content).toContain('verify facts');
  });

  it('caps candidate URLs and notes the omission', async () => {
    const manySources = Array.from({ length: 40 }, (_, i) => ({
      type: 'url',
      url: `https://example.com/${i}`,
    }));
    respond([
      {
        ...SEARCH_ITEM,
        action: { ...SEARCH_ITEM.action, sources: manySources },
      },
      MESSAGE_ITEM,
    ]);
    const { content } = await runSearch();
    expect(content).toContain('15 more candidate URL(s) omitted');
  });

  it('caps opened URLs and notes the omission', async () => {
    const manyOpened = Array.from(
      { length: 30 },
      (_, i) => `https://example.com/opened/${i}`,
    );
    respond([
      SEARCH_ITEM,
      {
        type: 'web_extractor_call',
        status: 'completed',
        urls: manyOpened,
        output: 'content',
      },
      MESSAGE_ITEM,
    ]);
    const { content, codeModeData } = await runWithToolCallSource(
      { kind: 'code_mode' },
      () => runSearch(),
    );
    expect(codeModeData).toEqual({
      fields: {
        answer: 'The answer is 42.',
        queries: ['test query'],
        truncated: true,
        sources: [
          ...manyOpened.slice(0, 25).map((url) => ({ url, opened: true })),
          ...SEARCH_ITEM.action.sources.map(({ url }) => ({
            url,
            opened: false,
          })),
        ],
      },
    });
    expect(content).toContain('Opened evidence pages');
    expect(content).toContain('https://example.com/opened/24');
    expect(content).not.toContain('https://example.com/opened/25');
    expect(content).toContain('5 more opened page(s) omitted');
  });

  it('exposes only complete URL and query rows before the hard body limit', async () => {
    const hidden = 'https://hidden.example/last';
    const sources = [
      'https://first.example',
      'https://long.example/' + 'a'.repeat(110_000),
      hidden,
    ].map((url) => ({ type: 'url', url }));
    respond([
      { ...SEARCH_ITEM, action: { ...SEARCH_ITEM.action, sources } },
      MESSAGE_ITEM,
    ]);
    const { content, codeModeData } = await runWithToolCallSource(
      { kind: 'code_mode' },
      () => runSearch(),
    );
    expect(content).toContain('result body truncated');
    expect(content).not.toContain(hidden);
    expect(codeModeData).toEqual({
      fields: {
        sources: [{ url: 'https://first.example', opened: false }],
        queries: [],
        answer: '',
        truncated: true,
      },
    });
  });

  it('maps HTTP 429 to WEB_SEARCH_RATE_LIMITED', async () => {
    mockCreate.mockRejectedValueOnce(
      Object.assign(new Error('Too many requests'), { status: 429 }),
    );
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_RATE_LIMITED);
  });

  it('maps HTTP 400 (unsupported model) to WEB_SEARCH_BACKEND_FAILED with the server message', async () => {
    mockCreate.mockRejectedValueOnce(
      Object.assign(new Error("Unsupported model: 'qwen2.5-7b-instruct'."), {
        status: 400,
      }),
    );
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(result.error?.message).toContain('Unsupported model');
  });

  it('maps a pre-stream transport failure to WEB_SEARCH_BACKEND_FAILED', async () => {
    mockCreate.mockRejectedValueOnce(new Error('ENOTFOUND'));
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
  });

  /** Every attempt answers `items`; runs through the retry backoff. */
  async function runRetrying(items: StreamEvent[], status?: string) {
    vi.useFakeTimers();
    mockCreate.mockResolvedValue(
      makeStream(completedEvents(items, undefined, status)),
    );
    return runSearchWithRetryTimers(makeConfig());
  }

  it('retries once when no search was performed, then errors with NO_SEARCH_PERFORMED', async () => {
    const result = await runRetrying([MESSAGE_ITEM]);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(result.error?.type).toBe(
      ToolErrorType.WEB_SEARCH_NO_SEARCH_PERFORMED,
    );
  });

  it('succeeds on the retry after an initial no-search response', async () => {
    vi.useFakeTimers();
    respond([MESSAGE_ITEM]);
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    const result = await runSearchWithRetryTimers(makeConfig());
    expect(result.error).toBeUndefined();
    expect(result.llmContent as string).toContain('The answer is 42.');
  });

  it('does not count a failed search call — retries then reports NO_SEARCH_PERFORMED', async () => {
    const result = await runRetrying([
      failedSearch('test query'),
      MESSAGE_ITEM,
    ]);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(result.error?.type).toBe(
      ToolErrorType.WEB_SEARCH_NO_SEARCH_PERFORMED,
    );
  });

  it('ignores a failed search call alongside a completed one', async () => {
    respond([failedSearch('bad query'), SEARCH_ITEM, MESSAGE_ITEM]);
    const { error, returnDisplay, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).not.toContain('https://example.com/failed');
    expect(content).not.toContain('bad query');
    expect(returnDisplay).toMatch(/^Did 1 search in/);
  });

  it('keeps a failed extractor attempt in the candidate tier, not opened evidence', async () => {
    const failedExtractor = {
      type: 'web_extractor_call',
      status: 'failed',
      urls: ['https://example.com/a'],
    };
    respond([SEARCH_ITEM, failedExtractor, MESSAGE_ITEM]);
    const { error, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).not.toContain('Opened evidence pages');
    const candidatesSection = content.slice(
      content.indexOf('Additional search candidates'),
    );
    expect(candidatesSection).toContain('https://example.com/a');
  });

  it('returns NO_RESULTS with the safety footer when the search yields nothing', async () => {
    respond([
      {
        type: 'web_search_call',
        status: 'completed',
        action: { type: 'search', queries: ['test query'], sources: [] },
      },
    ]);
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_NO_RESULTS);
    expect(result.llmContent as string).toContain('[Safety:');
  });

  it('surfaces a typeless in-stream error event (HTTP 200 + event:error) with the server message', async () => {
    // DashScope shape captured by live probe: no `type`, no `error` wrapper.
    respondRaw([
      {
        code: 'InvalidParameter',
        message: "Unsupported model: 'qwen2.5-7b-instruct'.",
        request_id: 'req-1',
      },
    ]);
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(result.error?.message).toContain('InvalidParameter');
    expect(result.error?.message).toContain('Unsupported model');
  });

  const THROTTLED = {
    code: 'Throttling.RateQuota',
    message: 'Requests throttled.',
  };
  const failedEvent = (type: 'failed' | 'cancelled') => ({
    type: `response.${type}`,
    response: { status: type, output: [] },
  });

  it('maps an in-stream Throttling error to WEB_SEARCH_RATE_LIMITED', async () => {
    respondRaw([THROTTLED]);
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_RATE_LIMITED);
  });

  /** A search executed (and billed) before `terminal`: its sources must surface as a partial result. */
  async function expectSalvaged(terminal: StreamEvent) {
    respondRaw([CREATED, done(SEARCH_ITEM), terminal]);
    const { error, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).toContain('Partial result');
    expect(content).toContain('https://example.com/a');
  }

  // Each salvage path matches the transport-error path.
  it('salvages streamed results when an in-stream error follows an executed search', () =>
    expectSalvaged(THROTTLED));

  it('salvages streamed results when the backend reports the request as failed', () =>
    expectSalvaged(failedEvent('failed')));

  it('handles a response.failed terminal event', async () => {
    respondRaw([CREATED, failedEvent('failed')]);
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
  });

  it('maps a terminal failed status to WEB_SEARCH_BACKEND_FAILED', async () => {
    respond([], undefined, 'failed');
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
  });

  it('handles a response.cancelled terminal event with no prior search', async () => {
    respondRaw([CREATED, failedEvent('cancelled')]);
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
  });

  it('salvages streamed results when the backend cancels after an executed search', () =>
    expectSalvaged(failedEvent('cancelled')));

  it('labels an incomplete response as partial', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM], undefined, 'incomplete');
    const result = await runSearch();
    expect(result.error).toBeUndefined();
    expect(result.llmContent as string).toContain('[Partial result:');
    expect(result.returnDisplay).toContain('(partial result)');
  });

  it('falls back to streamed items when the terminal event omits output', async () => {
    respondRaw([
      CREATED,
      done(SEARCH_ITEM),
      done(MESSAGE_ITEM),
      { type: 'response.completed', response: { status: 'completed' } },
    ]);
    const { error, returnDisplay, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).toContain('The answer is 42.');
    expect(content).toContain('https://example.com/a');
    expect(returnDisplay).toMatch(/^Did 1 search in/);
  });

  it('does not report an incomplete response as partial success when no search ran', async () => {
    const result = await runRetrying([MESSAGE_ITEM], 'incomplete');
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(result.error?.type).toBe(
      ToolErrorType.WEB_SEARCH_NO_SEARCH_PERFORMED,
    );
  });

  const delta = (text: string) => ({
    type: 'response.output_text.delta',
    delta: text,
  });

  it('returns a labeled partial result when the stream dies mid-flight', async () => {
    mockCreate.mockResolvedValueOnce(
      dyingStream(CREATED, done(SEARCH_ITEM), delta('partial answer')),
    );
    const { error, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).toContain('[Partial result:');
    expect(content).toContain('partial answer');
  });

  it('does not salvage a mid-stream partial that contains no executed search', async () => {
    mockCreate.mockResolvedValueOnce(
      dyingStream(CREATED, delta('unaudited text')),
    );
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(result.llmContent as string).not.toContain('unaudited text');
  });

  /** Runs one search over raw `events`, collecting its string progress updates. */
  async function progressUpdates(events: StreamEvent[]) {
    respondRaw(events);
    const invocation = new WebSearchTool(makeConfig()).build({
      query: 'test query',
    });
    const updates: string[] = [];
    await invocation.execute(new AbortController().signal, (output) => {
      if (typeof output === 'string') updates.push(output);
    });
    return updates;
  }

  const COMPLETED = {
    type: 'response.completed',
    response: { status: 'completed', output: [SEARCH_ITEM, MESSAGE_ITEM] },
  };

  it('streams progress updates', async () => {
    const updates = await progressUpdates([
      CREATED,
      {
        type: 'response.output_item.added',
        item: { type: 'web_search_call', action: { queries: ['test query'] } },
      },
      done(SEARCH_ITEM),
      done(MESSAGE_ITEM),
      COMPLETED,
    ]);
    expect(updates).toContain('Searching: test query');
    expect(updates).toContain('Found 2 sources');
  });

  it('does not report sources for a failed web_search_call', async () => {
    const updates = await progressUpdates([
      CREATED,
      done({
        type: 'web_search_call',
        status: 'failed',
        action: {
          queries: ['test query'],
          sources: [{ type: 'url', url: 'https://example.com/x' }],
        },
      }),
      done(SEARCH_ITEM),
      done(MESSAGE_ITEM),
      COMPLETED,
    ]);
    // The failed item's sources must not produce a progress update; only
    // the completed SEARCH_ITEM (2 sources) should.
    expect(updates.filter((u) => u.startsWith('Found'))).toEqual([
      'Found 2 sources',
    ]);
  });

  it('fails closed when the gate breaks at execute time', async () => {
    delete process.env[TEST_ENV_KEY];
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('embeds the current month and year in the schema description', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 21));
    const tool = new WebSearchTool(makeConfig());
    const schema = tool.schema;
    expect(schema.description).toContain('July 2026');
    vi.useRealTimers();
  });
});

describe('WebSearchTool citations', () => {
  it('asks the model to cite bare URLs without titles', async () => {
    respond([SEARCH_ITEM, EXTRACTOR_ITEM, MESSAGE_ITEM]);
    const content = (await runSearch()).content;
    expect(content).toContain('as bare URLs, one per line');
    expect(content).toContain('cannot be verified');
    expect(content).not.toContain('as markdown links');
  });

  it('shows a bare URL citation example in the tool description', () => {
    const description = new WebSearchTool(makeConfig()).schema.description;
    expect(description).toContain(
      '- https://www.cms.gov/files/document/r12951cp.pdf',
    );
    expect(description).toContain('do not wrap them in markdown links');
    expect(description).not.toContain('](https://');
  });
});

describe('WebSearchTool budget', () => {
  const withBudget = (timeoutMs: number) =>
    makeConfig({
      settings: { enabled: true, model: 'qwen3.6-plus', timeoutMs },
    });

  /** Streams `items`, then hangs (like a slow search) until aborted; `onHang` runs once listening. */
  const hangAfter = (items: StreamEvent[], onHang?: () => void) =>
    mockCreate.mockImplementation(
      (_params: unknown, { signal }: { signal: AbortSignal }) =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            yield CREATED;
            for (const item of items) yield done(item);
            await new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
              onHang?.();
            });
          },
        }),
    );

  it('uses a configured budget and falls back to the default for unusable values', () => {
    expect(resolveWebSearchTimeoutMs(undefined)).toBe(120_000);
    expect(resolveWebSearchTimeoutMs(30_000)).toBe(30_000);
    expect(resolveWebSearchTimeoutMs(600_000)).toBe(600_000);
    // Rejected rather than clamped: a typo must not become a long wait.
    for (const unusable of [0, -1, 1.5, Number.NaN, 600_001, 1.5e9]) {
      expect(resolveWebSearchTimeoutMs(unusable)).toBe(
        DEFAULT_WEB_SEARCH_TIMEOUT_MS,
      );
    }
  });

  const explicitAndEnvDeclared = (explicitMs: number, envMs: number) => [
    evaluateWebSearchGate(withBudget(explicitMs)),
    evaluateWebSearchGate(
      makeConfig({ settings: envSettings({ timeoutMs: envMs }), models: [] }),
    ),
  ];

  it('carries a configured budget on the explicit and env-declared paths', () => {
    const [explicit, envDeclared] = explicitAndEnvDeclared(90_000, 45_000);
    expect(explicit.ok && explicit.backend.timeoutMs).toBe(90_000);
    expect(envDeclared.ok && envDeclared.backend.timeoutMs).toBe(45_000);
  });

  it('normalizes an out-of-range budget on the explicit and env-declared paths', () => {
    // settings.json is not re-validated at load, so the gate read sites are
    // the only guard keeping a hand-edited value from reaching the backend.
    const [explicit, envDeclared] = explicitAndEnvDeclared(0, 0);
    expect(explicit.ok && explicit.backend.timeoutMs).toBe(
      DEFAULT_WEB_SEARCH_TIMEOUT_MS,
    );
    expect(envDeclared.ok && envDeclared.backend.timeoutMs).toBe(
      DEFAULT_WEB_SEARCH_TIMEOUT_MS,
    );
  });

  it('times out on the configured budget rather than a fixed one', async () => {
    hangAfter([]);
    const result = await runSearch(withBudget(200));
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(result.error?.message).toBe('Web search timed out after 0.2s.');
    // The SDK's own request timeout follows the same budget.
    expect((mockCtorOpts.current as { timeout: number }).timeout).toBe(200);
  });

  it('reports a sub-second budget to the millisecond instead of rounding it to zero', async () => {
    hangAfter([]);
    const result = await runSearch(withBudget(40));
    expect(result.error?.message).toBe('Web search timed out after 0.04s.');
  });

  it('salvages the partial result when the budget expires after a search ran', async () => {
    // terminalFailure tries partial salvage before the timeout arm: a search
    // that spent its budget after collecting evidence must return it.
    hangAfter([SEARCH_ITEM, { ...EXTRACTOR_ITEM, output: 'x'.repeat(20_000) }]);
    const { error, content } = await runSearch(withBudget(200));
    expect(error).toBeUndefined();
    expect(content).toContain('[Partial result:');
    expect(content).toContain('[Raw page content salvaged');
    expect(content).toContain('Truncated to 6000 characters.');
  });

  it('reports cancellation instead of salvaging when the caller aborts', async () => {
    // terminalFailure checks the caller's signal before the salvage arm: an
    // aborted search must not hand the model salvaged partial evidence.
    const controller = new AbortController();
    hangAfter([SEARCH_ITEM], () => controller.abort());
    const tool = new WebSearchTool(makeConfig());
    const result = await tool
      .build({ query: 'test query' })
      .execute(controller.signal);
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(result.error?.message).toBe('Web search cancelled.');
    expect(result.llmContent).not.toContain('[Partial result:');
  });
});

describe('WebSearchTool extractor fallback', () => {
  const streamDyingAfterPageRead = (pageText: string) =>
    dyingStream(
      CREATED,
      done(SEARCH_ITEM),
      done({ ...EXTRACTOR_ITEM, output: pageText }),
    );

  it('labels salvaged page text as raw page content', async () => {
    mockCreate.mockResolvedValueOnce(streamDyingAfterPageRead('page content'));
    const content = (await runSearch()).content;
    expect(content).toContain(
      "[Raw page content salvaged from the search agent's page reads — its narrated answer did not arrive.]",
    );
    expect(content).toContain('page content');
    expect(content).not.toContain('Truncated to');
  });

  it('does not split a surrogate pair when salvaged page text is truncated', async () => {
    // The fixture length leans on the 41-unit '[Extracted content — goal:
    // verify facts]\n' prefix collectFromItems prepends: 41 + 5958 'a's
    // places the emoji's high surrogate exactly at the 6000-unit cut.
    mockCreate.mockResolvedValueOnce(
      streamDyingAfterPageRead('a'.repeat(5_958) + '\u{1F600}'),
    );
    const content = (await runSearch()).content;
    // The cut backs off one unit to keep the pair whole, and the label
    // reports the 5999 units actually delivered, not the 6000 bound.
    expect(content).toContain('Truncated to 5999 characters.]');
    // No high surrogate without its low surrogate anywhere in the payload.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(content)).toBe(false);
  });

  it('bounds salvaged page text when the narration never arrived', async () => {
    mockCreate.mockResolvedValueOnce(
      streamDyingAfterPageRead('x'.repeat(20_000)),
    );
    const content = (await runSearch()).content;
    expect(content).toContain('Truncated to 6000 characters.]');
    expect(content).toContain('x'.repeat(5_000));
    expect(content).not.toContain('x'.repeat(6_000));
  });

  it('never uses page text when the narration arrived', async () => {
    respond([
      SEARCH_ITEM,
      { ...EXTRACTOR_ITEM, output: 'unrelated page body' },
      MESSAGE_ITEM,
    ]);
    const content = (await runSearch()).content;
    expect(content).toContain('The answer is 42.');
    expect(content).not.toContain('unrelated page body');
    expect(content).not.toContain('[Raw page content');
  });
});

describe('WebSearchTool citation invariants', () => {
  it('renders every evidence bullet as a bare URL and nothing else', async () => {
    // The citation policy tells the model the page lists give URLs only; a
    // bullet carrying anything else would contradict it silently.
    respond([SEARCH_ITEM, EXTRACTOR_ITEM, MESSAGE_ITEM]);
    const content = (await runSearch()).content;
    const evidence = content.slice(
      content.indexOf('Opened evidence pages'),
      content.indexOf('Queries executed'),
    );
    const bullets = evidence
      .split('\n')
      .filter((line) => line.startsWith('- '));
    expect(bullets.length).toBeGreaterThanOrEqual(2);
    for (const bullet of bullets) {
      expect(bullet).toMatch(/^- https?:\/\/\S+$/);
    }
  });

  it('states the citation rules once for the description and the result footer', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    const content = (await runSearch()).content;
    const description =
      new WebSearchTool(makeConfig()).schema.description ?? '';
    const critical = description.slice(
      description.indexOf('CRITICAL REQUIREMENT'),
      description.indexOf('  - Example format:'),
    );
    expect(
      critical.split('\n').filter((line) => line.startsWith('  - ')),
    ).toEqual(CITATION_RULES.map((rule) => `  - ${rule}`));
    // Exactly the rules, then the safety footer: an exception added to the
    // footer alone would leave two contradictory policies in one context.
    expect(content).toContain(
      `\n\nCitation policy: ${CITATION_RULES.map((rule) => `${rule}.`).join(' ')}\n\n[Safety:`,
    );
  });
});

describe('WebSearchTool session budget', () => {
  const answeredStream = () =>
    makeStream(completedEvents([SEARCH_ITEM, MESSAGE_ITEM]));
  const cappedConfig = (
    maxPerSession: number,
    sessionUsage?: { calls: number },
  ) =>
    makeConfig({
      settings: { enabled: true, model: 'qwen3.6-plus', maxPerSession },
      sessionUsage,
    });

  it('resolves the configured cap and falls back to the default otherwise', () => {
    expect(resolveWebSearchMaxPerSession(undefined)).toBe(
      DEFAULT_WEB_SEARCH_MAX_PER_SESSION,
    );
    expect(resolveWebSearchMaxPerSession(5)).toBe(5);
    for (const value of [0, -1, 1.5, Number.NaN, 10_001]) {
      expect(resolveWebSearchMaxPerSession(value)).toBe(
        DEFAULT_WEB_SEARCH_MAX_PER_SESSION,
      );
    }
  });

  it('skips a call past the cap with a non-error result and sends nothing', async () => {
    mockCreate.mockImplementation(() => Promise.resolve(answeredStream()));
    const config = cappedConfig(2);

    const first = await runSearch(config);
    const second = await runSearch(config);
    const third = await runSearch(config);

    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    expect(third.error).toBeUndefined();
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(third.returnDisplay).toBe(
      'Skipped: session web search budget used (2/2)',
    );
    const content = third.llmContent as string;
    expect(content.startsWith('Web search was not performed:')).toBe(true);
    expect(content).toContain('(2 of 2 web_search calls)');
    expect(content).toContain('tools.webSearch.maxPerSession');
    expect(content).toContain('WEB_SEARCH_MAX_PER_SESSION');
    // Nothing external reached the model, so no untrusted-content footer.
    expect(content).not.toContain('[Safety:');
  });

  it('counts a search that fails, because the request was sent', async () => {
    mockCreate
      .mockRejectedValueOnce(
        Object.assign(new Error('Internal error'), { status: 500 }),
      )
      .mockImplementation(() => Promise.resolve(answeredStream()));
    const config = cappedConfig(2);

    const failed = await runSearch(config);
    const succeeded = await runSearch(config);
    const skipped = await runSearch(config);

    expect(failed.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(succeeded.error).toBeUndefined();
    expect(skipped.returnDisplay).toBe(
      'Skipped: session web search budget used (2/2)',
    );
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('does not count a call the gate turns away before any request', async () => {
    const usage = { calls: 0 };
    delete process.env[TEST_ENV_KEY];

    const blocked = await runSearch(cappedConfig(1, usage));

    expect(blocked.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(usage.calls).toBe(0);

    process.env[TEST_ENV_KEY] = 'sk-test';
    mockCreate.mockImplementation(() => Promise.resolve(answeredStream()));
    const allowed = await runSearch(cappedConfig(1, usage));

    expect(allowed.error).toBeUndefined();
    expect(usage.calls).toBe(1);
  });

  it('lets calls batched in one turn through only up to the cap', async () => {
    // The check and the increment sit after the last await before the
    // request; a check before an await would let all three pass.
    mockCreate.mockImplementation(() => Promise.resolve(answeredStream()));
    const config = cappedConfig(2);

    const results = await Promise.all([
      runSearch(config),
      runSearch(config),
      runSearch(config),
    ]);

    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(
      results.filter((result) =>
        String(result.returnDisplay).startsWith('Skipped:'),
      ),
    ).toHaveLength(1);
  });
});

describe('evaluateWebSearchGate allowedHosts', () => {
  const GATEWAY = 'https://llm-gw.example.com/dashscope/v1';

  it('accepts a listed host on the env-declared backend', () => {
    const backend = passedBackend(
      makeConfig({
        settings: envSettings({
          baseUrl: GATEWAY,
          allowedHosts: ['llm-gw.example.com'],
        }),
      }),
    );
    expect(backend.baseUrl).toBe(GATEWAY);
  });

  it('accepts a subdomain of a listed suffix', () => {
    const backend = passedBackend(
      makeConfig({
        settings: envSettings({
          baseUrl: GATEWAY,
          allowedHosts: ['example.com'],
        }),
      }),
    );
    expect(backend.baseUrl).toBe(GATEWAY);
  });

  it('accepts a listed host declared through modelProviders', () => {
    const backend = passedBackend(
      makeConfig({
        settings: {
          enabled: true,
          model: 'qwen3.6-plus',
          allowedHosts: ['llm-gw.example.com'],
        },
        models: [
          {
            id: 'qwen3.6-plus',
            authType: 'openai',
            envKey: TEST_ENV_KEY,
            baseUrl: GATEWAY,
          },
        ],
      }),
    );
    expect(backend.baseUrl).toBe(GATEWAY);
  });

  it('names the new knob when a custom host is not listed', () => {
    const gate = rejectedGate(
      makeConfig({ settings: envSettings({ baseUrl: GATEWAY }) }),
    );
    expect(gate.notice).toContain('tools.webSearch.allowedHosts');
    expect(gate.notice).toContain('WEB_SEARCH_ALLOWED_HOSTS');
  });

  it('still rejects plaintext even when the host is listed', () => {
    const gate = rejectedGate(
      makeConfig({
        settings: envSettings({
          baseUrl: 'http://llm-gw.example.com/v1',
          allowedHosts: ['llm-gw.example.com'],
        }),
      }),
    );
    expect(gate.notice).toContain('https://');
  });

  it('ignores a dotless entry instead of trusting a whole TLD', () => {
    const gate = rejectedGate(
      makeConfig({
        settings: envSettings({ baseUrl: GATEWAY, allowedHosts: ['com'] }),
      }),
    );
    expect(gate.notice).toContain('not a DashScope-compatible endpoint');
  });

  it('never widens automatic derivation', () => {
    // The list expresses trust for an explicitly configured backend. A host
    // nobody declared must not be adopted by derivation, or it would receive
    // the main provider's key.
    const gate = rejectedGate(
      makeConfig({
        settings: { allowedHosts: ['llm-gw.example.com'] },
        models: [
          {
            id: 'main-model',
            authType: 'openai',
            envKey: TEST_ENV_KEY,
            baseUrl: GATEWAY,
          },
        ],
        primaryModel: 'main-model',
      }),
    );
    expect(gate.silent).toBe(true);
    expect(gate.notice).toContain('no backend could be derived automatically');
  });
});

describe('normalizeWebSearchAllowedHosts', () => {
  it('trims, lower-cases and de-duplicates', () => {
    expect(
      normalizeWebSearchAllowedHosts([
        '  LLM-GW.Example.com ',
        'llm-gw.example.com',
        '',
        'com',
      ]),
    ).toEqual(['llm-gw.example.com']);
  });

  it('treats undefined as empty', () => {
    expect(normalizeWebSearchAllowedHosts(undefined)).toEqual([]);
  });
});
