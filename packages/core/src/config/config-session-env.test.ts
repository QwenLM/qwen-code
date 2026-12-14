/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';

// Tests for Config's module-level `sessionEnvClaimed` / `modelEnvClaimed`
// guards: only the first Config in a process sets QWEN_CODE_SESSION_ID /
// QWEN_CODE_MODEL, so throwaway instances (e.g. telemetry-only) cannot
// overwrite the real session's values. Each test gets a fresh module scope,
// resetting the module-level flags.

// Shared mocks needed by Config constructor
vi.mock('node:fs');
vi.mock('node:fs/promises');
vi.mock('../telemetry/index.js', () => ({
  QwenLogger: vi.fn().mockImplementation(() => ({
    logStartSessionEvent: vi.fn().mockResolvedValue(undefined),
    logEndSessionEvent: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
  })),
  DEFAULT_TELEMETRY_TARGET: 'none',
  DEFAULT_OTLP_ENDPOINT: '',
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH: 1024 * 1024,
  SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT: 100 * 1024 * 1024,
  isTelemetrySdkInitialized: vi.fn().mockReturnValue(false),
  shutdownTelemetry: vi.fn().mockResolvedValue(undefined),
  refreshSessionContext: vi.fn(),
  logSessionEnd: vi.fn(),
}));
vi.mock('../core/contentGenerator.js', () => ({
  resolveContentGeneratorConfigWithSources: vi.fn().mockReturnValue({
    config: { model: 'test-model', apiKey: 'test-key' },
    sources: {},
  }),
  createContentGeneratorConfig: vi.fn().mockReturnValue({}),
  createContentGenerator: vi.fn().mockReturnValue({}),
  AuthType: { USE_GEMINI: 'gemini', QWEN_OAUTH: 'qwen-oauth' },
}));
vi.mock('../core/baseLlmClient.js');
vi.mock('../core/toolHookTriggers.js', () => ({
  fireNotificationHook: vi.fn().mockResolvedValue({}),
}));
vi.mock('../services/skillManager.js', () => {
  const SkillManagerMock = vi.fn();
  SkillManagerMock.prototype.startWatching = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.refreshCache = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.stopWatching = vi.fn();
  SkillManagerMock.prototype.listSkills = vi.fn().mockResolvedValue([]);
  SkillManagerMock.prototype.addChangeListener = vi.fn();
  SkillManagerMock.prototype.removeChangeListener = vi.fn();
  SkillManagerMock.prototype.matchAndActivateByPath = vi
    .fn()
    .mockResolvedValue([]);
  SkillManagerMock.prototype.matchAndActivateByPaths = vi
    .fn()
    .mockResolvedValue([]);
  return { SkillManager: SkillManagerMock };
});
vi.mock('../subagents/subagent-manager.js', () => {
  const SubagentManagerMock = vi.fn();
  SubagentManagerMock.prototype.loadSessionSubagents = vi.fn();
  SubagentManagerMock.prototype.addChangeListener = vi
    .fn()
    .mockReturnValue(() => {});
  SubagentManagerMock.prototype.listSubagents = vi.fn().mockResolvedValue([]);
  return { SubagentManager: SubagentManagerMock };
});
vi.mock('../ide/ide-client.js', () => ({
  IdeClient: {
    getInstance: vi.fn().mockResolvedValue({
      getConnectionStatus: vi.fn(),
      initialize: vi.fn(),
      shutdown: vi.fn(),
    }),
  },
}));
vi.mock('../utils/memory-constants.js', () => ({
  setMemoryFilename: vi.fn(),
}));

import * as fs from 'node:fs';
import type { Mock } from 'vitest';
import type { ConfigParameters } from './config.js';
import type { ContentGeneratorConfig } from '../core/contentGenerator.js';

const baseParams: ConfigParameters = {
  cwd: '/tmp',
  targetDir: '/tmp',
  debugMode: false,
  model: 'test-model',
  telemetry: { enabled: false },
  usageStatisticsEnabled: false,
  overrideExtensions: [],
};

// Each test re-imports config.js's full transitive module graph cold
// (afterEach calls vi.resetModules() so the module-level sessionEnvClaimed
// flag resets). That cold transform+evaluate runs several seconds and, under
// a contended CI runner, crosses the 5s default — a flaky timeout, not a hang.
// The reset is load-bearing for what these tests check, so give them headroom.
const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

const ENV_KEYS = [
  'QWEN_CODE_SESSION_ID',
  'QWEN_CODE_MODEL',
  'QWEN_CODE_MODEL_IDENTITY',
] as const;
const originalEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }

  (fs.existsSync as Mock).mockReturnValue(true);
  (fs.readdirSync as Mock).mockReturnValue([]);
  (fs.statSync as Mock).mockReturnValue({
    isDirectory: vi.fn().mockReturnValue(true),
  });
  vi.mocked(fs.realpathSync).mockImplementation((p) => String(p));
  (fs.mkdirSync as Mock).mockImplementation(() => undefined);
  (fs.writeFileSync as Mock).mockImplementation(() => undefined);
  (fs.renameSync as Mock).mockImplementation(() => undefined);
  (fs.copyFileSync as Mock).mockImplementation(() => undefined);
  (fs.unlinkSync as Mock).mockImplementation(() => undefined);
  (fs.readFileSync as Mock).mockImplementation(() => undefined);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] !== undefined) {
      process.env[key] = originalEnv[key];
    } else {
      delete process.env[key];
    }
  }
  vi.resetModules();
});

const PROVIDER_A = 'https://provider-a.example/v1';

/**
 * Loads Config and the mocked contentGenerator from the same cold module
 * graph, so the re-mocks below are what refreshAuth actually calls.
 */
async function loadWithAuth() {
  const { Config } = await import('./config.js');
  const { resolveContentGeneratorConfigWithSources, AuthType } = await import(
    '../core/contentGenerator.js'
  );
  /** The next refreshAuth resolves `model`, at `baseUrl` when given. */
  const resolveAuthTo = (model: string, baseUrl?: string) =>
    vi.mocked(resolveContentGeneratorConfigWithSources).mockReturnValue({
      config: (baseUrl === undefined
        ? { model, apiKey: 'k' }
        : { model, apiKey: 'k', baseUrl }) as ContentGeneratorConfig,
      sources: {},
    });
  const refreshAuth = (config: InstanceType<typeof Config>) =>
    config.refreshAuth(AuthType.USE_GEMINI);
  /** resolveAuthTo, then a new Config whose auth is refreshed once. */
  async function authedConfig(model: string, baseUrl?: string) {
    resolveAuthTo(model, baseUrl);
    const config = new Config({ ...baseParams });
    await refreshAuth(config);
    return config;
  }
  return { Config, resolveAuthTo, refreshAuth, authedConfig };
}

describe('Config sessionEnvClaimed guard', () => {
  it('first Config sets process.env QWEN_CODE_SESSION_ID to its sessionId', async () => {
    const { Config } = await import('./config.js');
    const config = new Config({ ...baseParams });

    expect(process.env['QWEN_CODE_SESSION_ID']).toBe(config.getSessionId());
  });

  it('subsequent Config does not overwrite the env var set by the first', async () => {
    const { Config } = await import('./config.js');
    const firstConfig = new Config({ ...baseParams });
    const firstSessionId = firstConfig.getSessionId();

    // Second Config (e.g. telemetry-only throwaway instance)
    const secondConfig = new Config({
      ...baseParams,
      sessionId: 'throwaway-session-id',
    });

    // The env var should still be the first config's session ID
    expect(process.env['QWEN_CODE_SESSION_ID']).toBe(firstSessionId);
    expect(process.env['QWEN_CODE_SESSION_ID']).not.toBe(
      secondConfig.getSessionId(),
    );
  });

  it('startNewSession updates env var to the new session ID', async () => {
    const { Config } = await import('./config.js');
    const config = new Config({ ...baseParams });
    const originalSessionId = config.getSessionId();

    expect(process.env['QWEN_CODE_SESSION_ID']).toBe(originalSessionId);

    // Simulate /clear or session switch
    config.startNewSession('new-session-uuid-123');

    expect(process.env['QWEN_CODE_SESSION_ID']).toBe('new-session-uuid-123');
    expect(process.env['QWEN_CODE_SESSION_ID']).not.toBe(originalSessionId);
  });

  it('non-owner Config startNewSession does not overwrite process.env QWEN_CODE_SESSION_ID', async () => {
    const { Config } = await import('./config.js');
    const owner = new Config({ ...baseParams, sessionId: 'owner-session-id' });
    const side = new Config({ ...baseParams, sessionId: 'side-session-id' });

    expect(process.env['QWEN_CODE_SESSION_ID']).toBe(owner.getSessionId());

    side.startNewSession('side-rotated-id');

    expect(side.getSessionId()).toBe('side-rotated-id');
    expect(process.env['QWEN_CODE_SESSION_ID']).toBe('owner-session-id');
  });

  it('owner Config startNewSession inside sessionIdContext does not overwrite process.env QWEN_CODE_SESSION_ID', async () => {
    const { Config } = await import('./config.js');
    const { sessionIdContext } = await import('../utils/sessionIdContext.js');
    const owner = new Config({ ...baseParams, sessionId: 'owner-session-id' });

    expect(process.env['QWEN_CODE_SESSION_ID']).toBe('owner-session-id');

    sessionIdContext.run('owner-session-id', () => {
      owner.startNewSession('rotated-in-daemon-context');
    });

    expect(owner.getSessionId()).toBe('rotated-in-daemon-context');
    expect(process.env['QWEN_CODE_SESSION_ID']).toBe('owner-session-id');
  });

  it('re-keys the per-session project-dir registry on startNewSession', async () => {
    const { Config } = await import('./config.js');
    const { getSessionProjectDir, registerSessionProjectDir } = await import(
      '../utils/sessionIdContext.js'
    );
    new Config({ ...baseParams, sessionId: 'owner-session-id' });
    const side = new Config({
      ...baseParams,
      sessionId: 'side-session-id',
      targetDir: '/tmp/side-worktree',
      cwd: '/tmp/side-worktree',
    });
    const expectedDir = side.storage.getProjectDir();
    registerSessionProjectDir(side.getSessionId(), expectedDir);
    (
      side as unknown as { sessionProjectDirRegistered: boolean }
    ).sessionProjectDirRegistered = true;

    const newSessionId = side.startNewSession('side-rotated-id');

    expect(newSessionId).toBe('side-rotated-id');
    expect(getSessionProjectDir('side-session-id')).toBeUndefined();
    expect(getSessionProjectDir('side-rotated-id')).toBe(expectedDir);
  });

  it('startNewSession forgets the autofix-pr watches the sessions confirmed, so a resumed one asks again', async () => {
    const { Config } = await import('./config.js');
    const grants = await import('../tools/autofix-pr-grants.js');
    const config = new Config({ ...baseParams });
    const first = config.getSessionId();
    const watch = {
      pr: 7,
      repo: 'o/r',
      host: null,
      targetDir: '/repo',
      preparedAt: null,
      worktree: '/w',
      authorCanPush: true,
    };
    grants.recordConfirmedWatch(first, watch);
    // `/resume` of a session left earlier comes back under its old id.
    grants.recordConfirmedWatch('resumed-session', watch);
    config.startNewSession('resumed-session');
    expect(grants.confirmedWatch(first, 7)).toBeUndefined();
    expect(grants.confirmedWatch('resumed-session', 7)).toBeUndefined();
  });

  it('shutdown forgets them too, so a daemon that loads the session again asks again', async () => {
    const { Config } = await import('./config.js');
    const grants = await import('../tools/autofix-pr-grants.js');
    const config = new Config({ ...baseParams, sessionId: 'daemon-session' });
    grants.recordConfirmedWatch('daemon-session', {
      pr: 7,
      repo: 'o/r',
      host: null,
      targetDir: '/repo',
      preparedAt: null,
      worktree: '/w',
      authorCanPush: true,
    });
    await config.shutdown({ shutdownTelemetry: false });
    expect(grants.confirmedWatch('daemon-session', 7)).toBeUndefined();
  });
});

describe('Config modelEnvClaimed guard', () => {
  it('a later Config does not overwrite the claimed slot', async () => {
    const { Config } = await import('./config.js');
    new Config({ ...baseParams });

    // Second Config (daemon side-session or telemetry-only throwaway)
    new Config({ ...baseParams, model: 'other-model' });

    expect(process.env['QWEN_CODE_MODEL']).toBe('test-model');
  });

  it('only the claiming Config republishes on setModel', async () => {
    const { Config } = await import('./config.js');
    const owner = new Config({ ...baseParams });
    const later = new Config({ ...baseParams, model: 'other-model' });

    // Simulate /model on the live session
    await owner.setModel('switched-model');
    expect(process.env['QWEN_CODE_MODEL']).toBe('switched-model');

    // A non-owner's switch must not touch the process-global slot
    await later.setModel('hijacked-model');
    expect(process.env['QWEN_CODE_MODEL']).toBe('switched-model');
  });

  it('republishes on refreshAuth when the resolved model changes', async () => {
    const { Config, resolveAuthTo, refreshAuth } = await loadWithAuth();
    const config = new Config({ ...baseParams });
    expect(process.env['QWEN_CODE_MODEL']).toBe('test-model');

    // Auth flows call refreshAuth directly — no model-change listener fires —
    // and the resolved model can differ from the pre-auth one; the slot must
    // follow it so subprocesses report the model that is actually active.
    resolveAuthTo('auth-resolved-model');
    await refreshAuth(config);

    expect(process.env['QWEN_CODE_MODEL']).toBe('auth-resolved-model');
  });

  it("registers each Config's model per session, so a daemon side-session reads its own", async () => {
    const { Config } = await import('./config.js');
    // Import from the same cold module graph the Config above bound to, so this
    // reads the registry the constructor actually wrote.
    const { getSessionModel } = await import('../utils/sessionIdContext.js');
    const first = new Config({ ...baseParams });
    const later = new Config({ ...baseParams, model: 'other-model' });

    // The process-global slot is first-writer-wins (covered above), but the
    // per-session registry holds EACH session's model — this is what daemon
    // mode reads at spawn time, so a later session is not stuck reporting the
    // first session's model.
    expect(getSessionModel(first.getSessionId())).toBe('test-model');
    expect(getSessionModel(later.getSessionId())).toBe('other-model');
  });

  it('re-keys the per-session model registry on startNewSession', async () => {
    const { Config } = await import('./config.js');
    const { getSessionModel } = await import('../utils/sessionIdContext.js');
    // Owner boots first and claims the process-global slot; the side-session
    // is the non-owner Config whose subprocesses read the per-session registry.
    new Config({ ...baseParams });
    const side = new Config({ ...baseParams, model: 'other-model' });
    const oldSessionId = side.getSessionId();
    expect(getSessionModel(oldSessionId)).toBe('other-model');

    // /clear (and /reset, /new, /resume) flow through startNewSession, which
    // mints a new session id. The registry entry must move with it — leaving
    // it keyed on the old id would make the side-session's subprocesses miss
    // and fall back to the owner's model.
    const newSessionId = side.startNewSession();

    expect(newSessionId).not.toBe(oldSessionId);
    expect(getSessionModel(newSessionId)).toBe('other-model');
    expect(getSessionModel(oldSessionId)).toBeUndefined();
  });
});

describe('Config provider-qualified model identity', () => {
  it('publishes `<model>@<digest>` beside the bare model', async () => {
    const { authedConfig } = await loadWithAuth();
    await authedConfig('qualified-model', PROVIDER_A);

    expect(process.env['QWEN_CODE_MODEL']).toBe('qualified-model');
    expect(process.env['QWEN_CODE_MODEL_IDENTITY']).toMatch(
      /^qualified-model@[0-9a-f]{8}$/,
    );
  });

  it('falls back to the bare id when there is nothing to qualify with', async () => {
    // No auth type and no base URL resolved yet — the pre-auth boot. Inventing
    // a digest over two empty strings would qualify nothing while looking like
    // it did; the bare id says exactly as much as is known.
    const { Config } = await import('./config.js');
    new Config({ ...baseParams });

    expect(process.env['QWEN_CODE_MODEL_IDENTITY']).toBe(
      process.env['QWEN_CODE_MODEL'],
    );
  });

  it('separates one model id exposed by two provider configurations', async () => {
    // The whole point: /review\u2019s same-model gate must not let a review
    // done against provider A\u2019s `qwen3-coder-plus` certify a range for
    // provider B\u2019s. Same model name, different base URL, different
    // identity.
    const { Config, resolveAuthTo, refreshAuth } = await loadWithAuth();
    const config = new Config({ ...baseParams });

    resolveAuthTo('same-model', PROVIDER_A);
    await refreshAuth(config);
    const a = process.env['QWEN_CODE_MODEL_IDENTITY'];

    resolveAuthTo('same-model', 'https://provider-b.example/v1');
    await refreshAuth(config);
    const b = process.env['QWEN_CODE_MODEL_IDENTITY'];

    expect(process.env['QWEN_CODE_MODEL']).toBe('same-model');
    expect(a).toMatch(/^same-model@[0-9a-f]{8}$/);
    expect(b).toMatch(/^same-model@[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
  });

  it('is stable for one configuration \u2014 the gate must not drift per boot', async () => {
    const { refreshAuth, authedConfig } = await loadWithAuth();
    const config = await authedConfig('steady-model', PROVIDER_A);
    const first = process.env['QWEN_CODE_MODEL_IDENTITY'];
    await refreshAuth(config);

    expect(process.env['QWEN_CODE_MODEL_IDENTITY']).toBe(first);
  });

  it('registers the identity PER SESSION, which is what daemon spawns read', async () => {
    // The process-global slot is first-writer-wins, so in daemon mode it
    // belongs to whichever session booted first. Handing that to a later
    // session's subprocess is worse than handing it nothing — a confidently
    // wrong qualification passes a gate the bare id would have failed — so
    // the registry is what `getShellContextEnvVars` resolves, and this is
    // where each session's entry is written.
    const { Config } = await import('./config.js');
    const { getSessionModelIdentity } = await import(
      '../utils/sessionIdContext.js'
    );
    const first = new Config({ ...baseParams });
    const later = new Config({ ...baseParams, model: 'other-model' });

    expect(getSessionModelIdentity(first.getSessionId())).toBe('test-model');
    expect(getSessionModelIdentity(later.getSessionId())).toBe('other-model');
    // …and it is the OWNER's that reached the global slot.
    expect(process.env['QWEN_CODE_MODEL_IDENTITY']).toBe('test-model');
  });

  it('re-keys the identity on a mid-session model switch', async () => {
    // `setModel` republishes; an identity left keyed on the previous model
    // would qualify one this session no longer runs.
    const { Config } = await import('./config.js');
    const { getSessionModelIdentity } = await import(
      '../utils/sessionIdContext.js'
    );
    const config = new Config({ ...baseParams });
    expect(getSessionModelIdentity(config.getSessionId())).toBe('test-model');

    await config.setModel('switched-model');
    expect(getSessionModelIdentity(config.getSessionId())).toBe(
      'switched-model',
    );
  });

  it('a later Config cannot overwrite the claimed identity slot', async () => {
    const { Config } = await import('./config.js');
    new Config({ ...baseParams });
    const claimed = process.env['QWEN_CODE_MODEL_IDENTITY'];

    new Config({ ...baseParams, model: 'other-model' });

    expect(process.env['QWEN_CODE_MODEL_IDENTITY']).toBe(claimed);
  });
});

describe('Config.getModelRouteIdentity (#9454 route key)', () => {
  it('returns an identical identity across repeated calls for one configuration', async () => {
    const { authedConfig } = await loadWithAuth();
    const config = await authedConfig('steady-model', PROVIDER_A);

    // Route-scoped caches (e.g. LlmChat token counts) compare these
    // strings for equality — the value must not drift between calls.
    const first = config.getModelRouteIdentity();
    expect(config.getModelRouteIdentity()).toBe(first);
    expect(config.getModelRouteIdentity()).toBe(first);
    expect(first).toMatch(/^steady-model@[0-9a-f]{8}$/);
  });

  it('keeps the `model@<sha-prefix>` digest shape for explicit route queries', async () => {
    const { authedConfig } = await loadWithAuth();
    const config = await authedConfig('active-model', PROVIDER_A);

    // The readable model id stays the prefix; the discriminator is exactly
    // eight hex characters, stable for one (auth type, endpoint) pair.
    const routeConfig = () =>
      ({
        model: 'route-model',
        authType: 'openai',
        baseUrl: 'https://route.example/v1',
      }) as ContentGeneratorConfig;
    const explicit = config.getModelRouteIdentity('route-model', routeConfig());
    expect(explicit).toMatch(/^route-model@[0-9a-f]{8}$/);
    expect(config.getModelRouteIdentity('route-model', routeConfig())).toBe(
      explicit,
    );
  });

  it('does not mix the registry base URL into a non-active model identity', async () => {
    // The registry-baseUrl fallback qualifies the ACTIVE model's route when
    // its own generator config carries no baseUrl. A foreign model queried
    // with its own configuration must not pick that fallback up — hashing
    // the registry endpoint into another model's identity would invalidate
    // its route-scoped state on unrelated registry changes.
    const { authedConfig } = await loadWithAuth();
    // No baseUrl of its own: the active model falls back to the registry
    // base URL below.
    const config = await authedConfig('active-model');
    const registrySpy = vi.spyOn(config, 'getCurrentModelRegistryBaseUrl');

    const foreignGeneratorConfig = {
      model: 'foreign-model',
      authType: 'openai',
    } as ContentGeneratorConfig;

    registrySpy.mockReturnValue('https://registry.example/v1');
    const activeWithRegistry = config.getModelRouteIdentity();
    const foreignWithRegistry = config.getModelRouteIdentity(
      'foreign-model',
      foreignGeneratorConfig,
    );

    registrySpy.mockReturnValue(null);
    const activeWithoutRegistry = config.getModelRouteIdentity();
    const foreignWithoutRegistry = config.getModelRouteIdentity(
      'foreign-model',
      foreignGeneratorConfig,
    );

    // The fallback is load-bearing for the ACTIVE model…
    expect(activeWithRegistry).toMatch(/^active-model@[0-9a-f]{8}$/);
    expect(activeWithRegistry).not.toBe(activeWithoutRegistry);
    // …but the foreign model's identity ignores the registry entirely.
    expect(foreignWithRegistry).toMatch(/^foreign-model@[0-9a-f]{8}$/);
    expect(foreignWithRegistry).toBe(foreignWithoutRegistry);
  });
});
