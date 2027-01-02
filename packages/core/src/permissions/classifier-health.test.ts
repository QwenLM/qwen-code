/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ApprovalMode,
  Config,
  deriveApprovalModeConfig,
} from '../config/config.js';
import { CoreToolScheduler } from '../core/coreToolScheduler.js';
import { AuthType } from '../core/contentGenerator.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { Kind } from '../tools/tools.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { ToolErrorType } from '../utils/tool-error-type.js';
import {
  applyAutoModeDecision,
  evaluateAutoMode,
  prepareAutoModeFallback,
  type EvaluateAutoModeInput,
} from './autoMode.js';
import { sessionAutoDiagnostics } from './classifier-diagnostics.js';
import { recordFallbackApprove } from './denialTracking.js';

const query = vi.hoisted(() => vi.fn());
vi.mock('../utils/sideQuery.js', () => ({ runSideQuery: query }));
vi.mock('../core/contentGenerator.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../core/contentGenerator.js')>();
  return {
    ...actual,
    createContentGenerator: vi.fn().mockResolvedValue({
      generateContent: vi.fn(),
      generateContentStream: vi.fn(),
      countTokens: vi.fn(),
      embedContent: vi.fn(),
    }),
  };
});

function session() {
  const config = new Config({
    cwd: process.cwd(),
    targetDir: process.cwd(),
    model: 'main',
    debugMode: false,
    approvalMode: ApprovalMode.AUTO,
    trustedFolder: true,
    interactive: false,
  });
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(new ToolRegistry(config));
  return config;
}

let config: Config;
const allow = { shouldBlock: false };
const outage = new Error('API 503');
const paused = {
  via: 'fallback',
  reason: 'classifier_unavailable',
};

beforeEach(() => {
  config = session();
  vi.useFakeTimers({ toFake: ['Date'] });
  query.mockReset().mockRejectedValue(outage);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function review(overrides: Partial<EvaluateAutoModeInput> = {}) {
  return evaluateAutoMode({
    ctx: { toolName: 'mcp__test__action' },
    pmForcedAsk: false,
    toolParams: {},
    messages: [],
    signal: new AbortController().signal,
    config,
    ...overrides,
  });
}

async function open() {
  for (const key of ['one', 'two']) {
    const { denialState, fallback } = prepareAutoModeFallback(config, key);
    expect(fallback.fallback).toBe(false);
    const decision = await review();
    expect(decision).toMatchObject({ via: 'classifier', unavailable: true });
    expect(
      applyAutoModeDecision(decision, config, denialState, key),
    ).toMatchObject({ kind: 'fallback', reason: 'classifier_unavailable' });
    config.setAutoModeDenialState(
      recordFallbackApprove(config.getAutoModeDenialState()),
    );
  }
}

it('reports one failure only for the original session and route', async () => {
  await review();
  const read = () => config.peekClassifierHealth()?.state;
  expect(read()).toBe('failure');
  for (const getter of ['getSessionId', 'getModel', 'getFastModel'] as const) {
    const changed = vi.spyOn(config, getter).mockReturnValue('changed');
    expect(read()).toBeUndefined();
    changed.mockRestore();
    expect(read()).toBe('failure');
  }
  for (const change of [
    { authType: AuthType.USE_OPENAI },
    { baseUrl: 'https://other.invalid' },
  ]) {
    const changed = vi
      .spyOn(config, 'getContentGeneratorConfig')
      .mockReturnValue({ ...config.getContentGeneratorConfig(), ...change });
    expect(read()).toBeUndefined();
    changed.mockRestore();
    expect(read()).toBe('failure');
  }
});

it('projects stage-specific warnings without exposing the configured key', () => {
  vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
    ...config.getContentGeneratorConfig(),
    apiKey: 'main',
  });
  vi.spyOn(config, 'getAutoModeSettings').mockReturnValue({
    classifier: {
      thinking: { stage2Enabled: true },
      timeouts: { stage2Ms: 5000 },
    },
  });
  const result = sessionAutoDiagnostics(config);
  expect(result.stage1.model).toBeNull();
  expect(result.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'stage1_same_as_main_no_fallback',
        stage: 'stage1',
      }),
      expect.objectContaining({
        code: 'stage2_thinking_enabled_tight_timeout',
        stage: 'stage2',
      }),
    ]),
  );
});

it('observes cooldown and a single real probe without changing scope or counters', async () => {
  const read = () => sessionAutoDiagnostics(config);
  expect(read().health.state).toBe('unavailable');
  expect(config.peekClassifierHealth()).toBeUndefined();
  await open();
  const state = config.getAutoModeDenialState();
  const retryAt = Date.now() + 30_000;
  const settings = vi.spyOn(config, 'getAutoModeSettings').mockReturnValue({
    classifier: {
      stage1Model: 'different\0https://private.example/path?key=private',
      stage2Model: 'sk-private',
    },
    hints: { deny: ['private-hint'] },
  });
  const changed = read();
  expect(changed.stage1).toEqual({ source: 'stage1Model', model: 'different' });
  expect(changed.health.state).toBe('unavailable');
  expect(JSON.stringify(changed)).not.toContain('private');
  settings.mockRestore();
  expect(read().health).toEqual({ state: 'cooldown', retryAt });
  expect(sessionAutoDiagnostics(session()).health.state).toBe('unavailable');
  vi.setSystemTime(retryAt);
  expect(read().health).toEqual({ state: 'eligible', retryAt });
  expect(config.getAutoModeDenialState()).toEqual(state);
  expect(query).toHaveBeenCalledTimes(2);
  let finish!: (value: typeof allow) => void;
  query.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const probe = review();
  expect(read().health.state).toBe('probing');
  expect(await review()).toMatchObject(paused);
  expect(query).toHaveBeenCalledTimes(3);
  finish(allow);
  await probe;
  expect(read().health.state).toBe('closed');
});

it('does not mistake Allow once for recovery or authorize unattended execution', async () => {
  await open();
  expect(config.isInteractive()).toBe(false);
  const state = config.getAutoModeDenialState();
  const decision = await review();
  expect(decision).toMatchObject(paused);
  expect(applyAutoModeDecision(decision, config, state)).toMatchObject({
    kind: 'fallback',
    reason: 'classifier_unavailable',
    message: expect.stringContaining('Review it manually'),
  });
  expect(config.getAutoModeDenialState()).toEqual({
    ...state,
    totalUnavailable: 2,
  });
  expect(await review({ pmForcedAsk: true })).toEqual({
    via: 'fallback',
    reason: 'ask_rule',
  });
  expect(await review({ ctx: { toolName: 'read_file' } })).toEqual({
    via: 'fast-path:non-shell',
  });
  expect(await review({ skipClassifierReason: 'total_denial' })).toEqual({
    via: 'fallback',
    reason: 'total_denial',
  });
  expect(
    await review({
      ctx: { toolName: 'run_shell_command', command: 'git commit --amend' },
    }),
  ).toMatchObject({
    via: 'fallback',
    reason: 'safety_check',
    requiresHumanDecision: true,
  });
  expect(query).toHaveBeenCalledTimes(2);
});

it('refuses a paused review in the non-interactive scheduler', async () => {
  await open();
  const execute = vi.fn();
  const tool = new MockTool({
    name: 'mcp__test__action',
    kind: Kind.Edit,
    getDefaultPermission: async () => 'ask',
    getConfirmationDetails: async () => ({
      type: 'info',
      title: 'Confirm',
      prompt: 'Review',
      onConfirm: vi.fn(),
    }),
    execute,
  });
  config.getToolRegistry().registerTool(tool);
  vi.spyOn(config, 'getLlmClient').mockReturnValue({
    getHistoryTail: () => [],
  } as unknown as ReturnType<Config['getLlmClient']>);
  const health = vi.spyOn(config.getClassifierHealth(), 'review');
  const complete = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete: complete,
    onToolCallsUpdate: vi.fn(),
    getPreferredEditor: () => 'vscode',
    onEditorClose: vi.fn(),
  });
  await scheduler.schedule(
    [
      {
        callId: 'paused',
        name: tool.name,
        args: {},
        isClientInitiated: false,
        prompt_id: 'test',
      },
    ],
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(complete).toHaveBeenCalled());
  const call = complete.mock.calls[0][0][0];
  expect(call).toMatchObject({
    status: 'error',
    response: {
      errorType: ToolErrorType.EXECUTION_DENIED,
      approvalRequired: true,
    },
  });
  expect(health).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
  expect(query).toHaveBeenCalledTimes(2);
});

it('uses one pending review, backs off up to five minutes and respects a recovery block', async () => {
  await open();
  for (const seconds of [30, 60, 120, 240, 300, 300]) {
    vi.setSystemTime(Date.now() + seconds * 1000 - 1);
    expect(await review()).toMatchObject(paused);
    vi.setSystemTime(Date.now() + 1);
    const pending = review();
    expect(await review()).toMatchObject(paused);
    expect(await pending).toMatchObject({ unavailable: true });
  }
  expect(query).toHaveBeenCalledTimes(8);
  vi.setSystemTime(Date.now() + 300_000);
  query
    .mockResolvedValueOnce({ shouldBlock: true })
    .mockResolvedValueOnce({ shouldBlock: true, reason: 'unsafe' })
    .mockResolvedValueOnce(allow);
  const decision = await review();
  expect(
    applyAutoModeDecision(decision, config, config.getAutoModeDenialState()),
  ).toMatchObject({ kind: 'blocked' });
  expect(await review()).toMatchObject({
    via: 'classifier',
    shouldBlock: false,
  });
});

it('ignores pre-open completions and releases a cancelled probe', async () => {
  let finish!: (value: typeof allow) => void;
  query.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const old = review();
  await open();
  finish(allow);
  await old;
  expect(await review()).toMatchObject(paused);
  vi.setSystemTime(Date.now() + 30_000);
  const controller = new AbortController();
  query.mockImplementationOnce(() => {
    controller.abort();
    return allow;
  });
  await expect(review({ signal: controller.signal })).rejects.toMatchObject({
    name: 'AbortError',
  });
  query.mockResolvedValueOnce(allow);
  expect(await review()).toMatchObject({ shouldBlock: false });
});

it('does not rearm on a late failure after a newer healthy response', async () => {
  let reject!: (error: Error) => void;
  query
    .mockReturnValueOnce(
      new Promise((_, r) => {
        reject = r;
      }),
    )
    .mockResolvedValueOnce(allow);
  const old = review();
  await review();
  reject(outage);
  await old;
  await review();
  expect(await review()).toMatchObject({ via: 'classifier' });
  expect(await review()).toMatchObject(paused);
});

it('excludes overflow at either stage, provider cancellation and local construction errors', async () => {
  const overflow = new Error(
    'Prompt is too long: 200000 tokens > 128000 maximum',
  );
  query
    .mockRejectedValueOnce(overflow)
    .mockResolvedValueOnce({ shouldBlock: true })
    .mockRejectedValueOnce(overflow)
    .mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'));
  vi.mocked(config.getToolRegistry).mockImplementationOnce(() => {
    throw new Error('registry');
  });
  for (let i = 0; i < 4; i++)
    expect(await review()).toMatchObject({
      via: 'classifier',
      unavailable: true,
    });
  await open();
  expect(await review()).toMatchObject(paused);
});

it('does not trip the circuit for provider cancellations wrapped by generateJson', async () => {
  const cancelled = new Error('Failed to generate JSON content', {
    cause: new DOMException('cancelled', 'AbortError'),
  });
  query
    .mockRejectedValueOnce(cancelled)
    .mockResolvedValueOnce({ shouldBlock: true })
    .mockRejectedValueOnce(cancelled)
    .mockResolvedValueOnce(allow);
  for (let i = 0; i < 2; i++) {
    expect(await review()).toMatchObject({
      via: 'classifier',
      unavailable: true,
    });
  }
  expect(await review()).toMatchObject({
    via: 'classifier',
    shouldBlock: false,
  });
});

it('isolates sessions, mode revisions and main and fast routes', async () => {
  await open();
  expect(await review({ config: session() })).toMatchObject({
    via: 'classifier',
  });
  expect(await review()).toMatchObject(paused);
  config.setApprovalMode(ApprovalMode.DEFAULT);
  config.setApprovalMode(ApprovalMode.AUTO);
  await open();
  vi.spyOn(config, 'getFastModel').mockReturnValue('other');
  await open();
  vi.spyOn(config, 'getModel').mockReturnValue('new-main');
  await open();
  vi.spyOn(config, 'getSessionId').mockReturnValue('new-session');
  await open();
});

it('does not let a success started before a newer failure clear it', async () => {
  let resolveOlder!: (value: typeof allow) => void;
  query
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOlder = resolve;
      }),
    )
    .mockRejectedValueOnce(outage);
  const older = review();
  await review();
  resolveOlder(allow);
  await expect(older).resolves.toMatchObject({
    via: 'classifier',
    shouldBlock: false,
  });
  await review();
  expect(await review()).toMatchObject(paused);
});

it('counts stage deadline aborts as service failures', async () => {
  const deadlines: AbortController[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  query.mockImplementation(
    (_config: unknown, options: { abortSignal: AbortSignal }) => {
      deadlines.at(-1)?.abort();
      return Promise.reject(options.abortSignal.reason);
    },
  );
  await open();
  expect(query).toHaveBeenCalledTimes(2);
  expect(await review()).toMatchObject(paused);
  expect(query).toHaveBeenCalledTimes(2);
});

it('restarts the pause at 30 seconds after a healthy probe', async () => {
  await open();
  vi.setSystemTime(Date.now() + 30_000);
  query.mockResolvedValueOnce(allow);
  expect(await review()).toMatchObject({
    via: 'classifier',
    shouldBlock: false,
  });
  await review();
  await review();
  const calls = query.mock.calls.length;
  vi.setSystemTime(Date.now() + 30_000 - 1);
  expect(await review()).toMatchObject(paused);
  expect(query).toHaveBeenCalledTimes(calls);
  vi.setSystemTime(Date.now() + 1);
  query.mockResolvedValueOnce(allow);
  expect(await review()).toMatchObject({
    via: 'classifier',
    shouldBlock: false,
  });
  expect(query).toHaveBeenCalledTimes(calls + 1);
});

it('starts a derived approval-mode config with fresh health', async () => {
  await open();
  config.setApprovalMode(ApprovalMode.DEFAULT);
  const { config: derived, cleanup } = deriveApprovalModeConfig(
    config,
    ApprovalMode.AUTO,
  );
  try {
    expect(await review({ config: derived })).toMatchObject({
      via: 'classifier',
      unavailable: true,
    });
    expect(await review({ config: derived })).toMatchObject({
      via: 'classifier',
      unavailable: true,
    });
    expect(await review({ config: derived })).toMatchObject(paused);
  } finally {
    cleanup();
  }
});

it('counts stage-2 failures after a stage-1 block as service failures', async () => {
  query
    .mockResolvedValueOnce({ shouldBlock: true, reason: 'risky' })
    .mockRejectedValueOnce(outage)
    .mockResolvedValueOnce({ shouldBlock: true, reason: 'risky' })
    .mockRejectedValueOnce(outage);
  for (let i = 0; i < 2; i++) {
    expect(await review()).toMatchObject({
      via: 'classifier',
      unavailable: true,
      shouldBlock: true,
      stage: 'thinking',
    });
  }
  expect(await review()).toMatchObject(paused);
  expect(query).toHaveBeenCalledTimes(4);
});

it('treats a stage-2 response after its deadline as unavailable', async () => {
  const deadlines: AbortController[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  const lateAllow = () => {
    deadlines.at(-1)?.abort();
    return Promise.resolve(allow);
  };
  query
    .mockResolvedValueOnce({ shouldBlock: true, reason: 'risky' })
    .mockImplementationOnce(lateAllow)
    .mockResolvedValueOnce({ shouldBlock: true, reason: 'risky' })
    .mockImplementationOnce(lateAllow);
  for (let i = 0; i < 2; i++) {
    expect(await review()).toMatchObject({
      via: 'classifier',
      unavailable: true,
      shouldBlock: true,
      stage: 'thinking',
    });
  }
  expect(await review()).toMatchObject(paused);
  expect(query).toHaveBeenCalledTimes(4);
});

it('counts a failed main-model fallback as a service failure', async () => {
  vi.spyOn(config, 'getFastModel').mockReturnValue('fast-model');
  const deadlines: AbortController[] = [];
  let call = 0;
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  query.mockImplementation(
    (_config: unknown, options: { abortSignal: AbortSignal }) => {
      call++;
      if (call % 2 === 1) {
        deadlines.at(-1)?.abort();
        return Promise.reject(options.abortSignal.reason);
      }
      return Promise.reject(outage);
    },
  );
  for (let i = 0; i < 2; i++) {
    expect(await review()).toMatchObject({
      via: 'classifier',
      unavailable: true,
    });
  }
  expect(await review()).toMatchObject(paused);
  expect(query).toHaveBeenCalledTimes(4);
});

it('rejects cancellation that lands while a paused review resolves', async () => {
  await open();
  const controller = new AbortController();
  vi.spyOn(config.getClassifierHealth(), 'review').mockImplementation(
    async () => {
      controller.abort();
      return undefined;
    },
  );
  await expect(review({ signal: controller.signal })).rejects.toMatchObject({
    name: 'AbortError',
  });
});

it('keeps the pause across refreshAuth when the route is unchanged', async () => {
  const stable = new Config({
    sessionId: 'stable-route',
    cwd: process.cwd(),
    targetDir: process.cwd(),
    model: 'main',
    debugMode: false,
    approvalMode: ApprovalMode.AUTO,
    trustedFolder: true,
    interactive: false,
    authType: AuthType.USE_OPENAI,
    generationConfig: {
      apiKey: 'test-key',
      baseUrl: 'https://classifier.example.test/v1',
    },
    generationConfigSources: {
      model: { kind: 'cli', detail: '--model' },
      apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' },
      baseUrl: { kind: 'env', envKey: 'OPENAI_BASE_URL' },
    },
  });
  vi.spyOn(stable, 'getToolRegistry').mockReturnValue(new ToolRegistry(stable));
  await stable.refreshAuth(AuthType.USE_OPENAI);
  for (let i = 0; i < 2; i++) {
    expect(await review({ config: stable })).toMatchObject({
      via: 'classifier',
      unavailable: true,
    });
  }
  expect(await review({ config: stable })).toMatchObject(paused);
  const calls = query.mock.calls.length;
  await stable.refreshAuth(AuthType.USE_OPENAI);
  expect(await review({ config: stable })).toMatchObject(paused);
  expect(query).toHaveBeenCalledTimes(calls);
});

it('keeps the pause when resuming the current session', async () => {
  await open();
  const calls = query.mock.calls.length;
  config.startNewSession(config.getSessionId());
  expect(await review()).toMatchObject(paused);
  expect(query).toHaveBeenCalledTimes(calls);
  config.startNewSession('replacement-session');
  expect(await review()).toMatchObject({
    via: 'classifier',
    unavailable: true,
  });
  expect(query).toHaveBeenCalledTimes(calls + 1);
});

it('ignores in-flight results invalidated when the breaker opens', async () => {
  let resolveOlder!: (value: typeof allow) => void;
  let rejectOpener!: (error: Error) => void;
  let resolveLate!: (value: typeof allow) => void;
  await review();
  query
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOlder = resolve;
      }),
    )
    .mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectOpener = reject;
      }),
    )
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLate = resolve;
      }),
    );
  const older = review();
  const opener = review();
  const late = review();
  rejectOpener(outage);
  await expect(opener).resolves.toMatchObject({
    via: 'classifier',
    unavailable: true,
  });
  resolveOlder(allow);
  resolveLate(allow);
  await older;
  await late;
  expect(await review()).toMatchObject(paused);
  expect(query).toHaveBeenCalledTimes(4);
});
