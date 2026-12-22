/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { LlmChat } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  ManagedHookCatalog,
  ManagedHookDescriptor,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import {
  HostedHookSession,
  semanticInputDigest,
} from './hosted-hook-session.js';
import {
  hostedToolOutputBudget,
  runHostedHarnessTextTurn,
  type HostedHarnessTextDeltas,
} from './hosted-harness-model.js';
import {
  clearHostedSettingsCacheForTesting,
  loadHostedSettings,
} from './hosted-settings-cache.js';
import { executeHostedTurn } from './hosted-harness-session/turn.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import type { HostedSession } from './hosted-harness-session/session-state.js';

/** The base (pre-cache) load: re-reads and re-merges on every call. */
function baseLoadSettings(cwd: string) {
  return loadSettings(cwd, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
    workspaceTrusted: false,
  });
}

function hookDescriptor(
  overrides: Partial<ManagedHookDescriptor> & { eventName: HookEventName },
): ManagedHookDescriptor {
  return {
    hookId: overrides.hookId ?? `hook-${randomUUID()}`,
    sequential: false,
    async: false,
    failClosed: true,
    onceKey: null,
    config: { type: 'command' },
    ...overrides,
  };
}

/** Events the Hosted dispatcher must never claim, regardless of catalog. */
const EXPLICIT_EVENTS: readonly HookEventName[] = [
  HookEventName.SessionStart,
  HookEventName.SessionEnd,
  HookEventName.SessionDelete,
  HookEventName.UserPromptSubmit,
  HookEventName.UserPromptExpansion,
  HookEventName.Stop,
  HookEventName.StopFailure,
  HookEventName.MessageDisplay,
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PostToolUseFailure,
  HookEventName.PostToolBatch,
  HookEventName.PermissionRequest,
];

/** Events the Hosted dispatcher must still claim when the catalog has them. */
const NON_EXPLICIT_EVENTS: readonly HookEventName[] = [
  HookEventName.Notification,
  HookEventName.PreCompact,
  HookEventName.PostCompact,
  HookEventName.SubagentStart,
  HookEventName.SubagentStop,
  HookEventName.PermissionDenied,
  HookEventName.TodoCreated,
  HookEventName.TodoCompleted,
  HookEventName.FileChanged,
];

describe('Hosted Harness per-turn performance — adversarial surfaces', () => {
  let root: string;
  let server: Server;
  let port: number;
  let promptTokens: number;
  let failRequests: boolean;

  beforeEach(async () => {
    clearHostedSettingsCacheForTesting();
    root = await mkdtemp(path.join(tmpdir(), 'hosted-perf-adv-'));
    promptTokens = 1234;
    failRequests = false;
    server = createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      if (failRequests) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'fixture failure' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [delta, finishReason] of [
        [{ role: 'assistant', content: 'ADV_OK' }, null],
        [{}, 'stop'],
      ]) {
        res.write(
          `data: ${JSON.stringify({
            id: 'adv-fixture',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'adv-fixture-model',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      }
      res.write(
        `data: ${JSON.stringify({
          id: 'adv-fixture',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'adv-fixture-model',
          choices: [],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 42,
            total_tokens: promptTokens + 42,
          },
        })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    port = address.port;
    vi.stubEnv('QWEN_HOME', path.join(root, 'config'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'runtime'));
    vi.stubEnv('OPENAI_API_KEY', 'adv-fixture-key');
    vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${port}/v1`);
    vi.stubEnv('OPENAI_MODEL', 'adv-fixture-model');
    vi.stubEnv('QWEN_MODEL', 'adv-fixture-model');
    await mkdir(path.join(root, 'config'), { recursive: true });
    await writeFile(
      path.join(root, 'config', 'settings.json'),
      JSON.stringify({
        $version: 4,
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'adv-fixture-model' },
        telemetry: { enabled: false },
        tools: { toolOutputBatchBudget: 42_000 },
        modelProviders: {
          openai: [
            {
              id: 'adv-fixture-model',
              envKey: 'OPENAI_API_KEY',
              baseUrl: `http://127.0.0.1:${port}/v1`,
              generationConfig: { contextWindowSize: 65_536 },
            },
          ],
        },
      }),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearHostedSettingsCacheForTesting();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });

  function historyRecord(
    type: 'user' | 'assistant',
    text: string,
    uuid = randomUUID(),
  ): ChatRecord {
    return {
      uuid,
      parentUuid: null,
      sessionId: randomUUID(),
      timestamp: '2026-12-19T00:00:00.000Z',
      type,
      cwd: root,
      version: 'hosted-harness/1',
      message: {
        role: type === 'user' ? 'user' : 'model',
        parts: [{ text }],
      },
    };
  }

  function recordingDeltas(): HostedHarnessTextDeltas & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      delta: async (text) => {
        calls.push(`delta:${text}`);
      },
      thought: async (text) => {
        calls.push(`thought:${text}`);
      },
      flush: async () => {
        calls.push('flush');
      },
      retract: async () => {
        calls.push('retract');
      },
    };
  }

  async function createRealHostedHookSession(
    hooksCatalog: ManagedHookDescriptor[],
  ) {
    const hookRoot = path.join(root, `hooks-${randomUUID()}`);
    await mkdir(hookRoot, { recursive: true });
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: hookRoot,
      sessionKey,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: hookRoot,
      cwd: hookRoot,
      transcriptPath: path.join(hookRoot, 'session.jsonl'),
      sessionId: sessionKey.sessionId,
      sessionKey,
      version: 'adv-test',
      workerId: 'adv-worker',
      activationLeaseDurationMs: 60_000,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from('{}'),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from('{}'),
        ),
        createdBy: 'adv-test',
      },
    });
    const pin = {
      catalogId: 'deployment',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const catalog: ManagedHookCatalog = { ...pin, hooks: hooksCatalog };
    const hooks = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:9999', token: 'test' },
      managed,
      pin,
    );
    const executed: Array<Record<string, unknown>> = [];
    vi.spyOn(hooks.broker, 'warm').mockResolvedValue();
    vi.spyOn(hooks.broker, 'acquire').mockImplementation(async () => {
      hooks.broker.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
      Object.defineProperty(hooks.broker, 'acquired', {
        value: true,
        configurable: true,
      });
    });
    vi.spyOn(hooks.broker, 'authorizeLifecycle').mockResolvedValue();
    vi.spyOn(hooks.broker, 'hookControl').mockImplementation(
      async (operation) => {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: structuredClone(catalog),
          };
        if (operation.kind === 'hook-execute') {
          executed.push(operation.input as unknown as Record<string, unknown>);
          return {
            operationId: operation.operationId,
            state: 'settled',
            result: { success: true, outcome: 'success', duration: 1 },
          };
        }
        return { operationId: operation.operationId, state: 'settled' };
      },
    );
    return { managed, hooks, sessionId: sessionKey.sessionId, executed };
  }

  // ---------------------------------------------------------------- oracle 1
  it('never serves stale settings when a rewrite preserves byte size and restores mtime', async () => {
    const settingsPath = path.join(root, 'config', 'settings.json');
    const originalText = await readFile(settingsPath, 'utf8');
    const setBudget = (text: string, budget: string) =>
      text.replace(
        /"toolOutputBatchBudget":\d+/,
        `"toolOutputBatchBudget":${budget}`,
      );

    // Pin mtime to a whole millisecond first, so every later restoration is
    // bit-exact (utimes only carries microsecond resolution, while a fresh
    // write carries nanoseconds). The cache is then warmed against that
    // pinned signature, which the attack below reproduces exactly.
    const pinnedSeconds = Math.floor((await stat(settingsPath)).mtimeMs) / 1000;
    await utimes(settingsPath, pinnedSeconds, pinnedSeconds);
    const pinned = await stat(settingsPath);
    expect(hostedToolOutputBudget(root)).toBe(42_000);
    // Confirm the warm load really cached under this signature.
    expect(loadHostedSettings(root)).toBe(loadHostedSettings(root));

    // (a)+(b) Same-byte-length rewrites that restore ino, size AND mtimeMs
    // exactly. ctime is the only stat component userspace cannot roll back.
    for (const budget of ['99000', '99001', '99002', '99003']) {
      const text = setBudget(originalText, budget);
      expect(Buffer.byteLength(text)).toBe(Buffer.byteLength(originalText));
      await writeFile(settingsPath, text);
      await utimes(settingsPath, pinnedSeconds, pinnedSeconds);
      const now = await stat(settingsPath);
      expect(now.size).toBe(pinned.size);
      expect(now.ino).toBe(pinned.ino);
      expect(now.mtimeMs).toBe(pinned.mtimeMs);
      expect(now.ctimeMs).not.toBe(pinned.ctimeMs);
      // Head must agree with the base arm, which re-reads every call.
      expect(hostedToolOutputBudget(root)).toBe(
        baseLoadSettings(root).merged.tools?.toolOutputBatchBudget,
      );
      expect(hostedToolOutputBudget(root)).toBe(Number(budget));
    }

    // (c) Atomic rename replacement: new inode, same size, same exact mtime.
    const staged = `${settingsPath}.staged`;
    const renamed = setBudget(originalText, '77000');
    expect(Buffer.byteLength(renamed)).toBe(Buffer.byteLength(originalText));
    await writeFile(staged, renamed);
    await utimes(staged, pinnedSeconds, pinnedSeconds);
    const beforeRename = await stat(settingsPath);
    await rename(staged, settingsPath);
    const afterRename = await stat(settingsPath);
    expect(afterRename.size).toBe(beforeRename.size);
    expect(afterRename.mtimeMs).toBe(beforeRename.mtimeMs);
    expect(afterRename.ino).not.toBe(beforeRename.ino);
    expect(hostedToolOutputBudget(root)).toBe(
      baseLoadSettings(root).merged.tools?.toolOutputBatchBudget,
    );
    expect(hostedToolOutputBudget(root)).toBe(77_000);
  });

  // ---------------------------------------------------------------- oracle 2
  it('hasHooks stays conservative for ineligible hooks and stays event-scoped', async () => {
    const mine = randomUUID();
    const ineligible: Array<[string, Partial<ManagedHookDescriptor>]> = [
      ['disabled', { enabled: false }],
      ['untrusted', { sourceTrusted: false }],
      ['other-session', { owner: { sessionId: 'other', agentId: null } }],
      [
        'agent-scoped',
        {
          agentScope: 'agent-x',
          owner: { sessionId: mine, agentId: 'agent-x' },
        },
      ],
    ];
    for (const [label, overrides] of ineligible) {
      const fixture = await createRealHostedHookSession([
        hookDescriptor({
          eventName: HookEventName.UserPromptSubmit,
          ...overrides,
        }),
      ]);
      try {
        await fixture.hooks.ensureReady(AbortSignal.timeout(15_000));
        // Conservative: an ineligible hook still forces messages to be built.
        expect(fixture.hooks.hasHooks(HookEventName.UserPromptSubmit)).toBe(
          true,
        );
        // Inverse: a hook for another event never claims this event.
        expect(fixture.hooks.hasHooks(HookEventName.PreToolUse)).toBe(false);
        expect(fixture.hooks.hasHooks(HookEventName.Stop)).toBe(false);

        const fireSpy = vi.spyOn(fixture.hooks, 'fire');
        const res = await runHostedHarnessTextTurn({
          sessionId: fixture.sessionId,
          cwd: root,
          history: [
            historyRecord('user', 'u1'),
            historyRecord('assistant', 'a1'),
          ],
          prompt: `ineligible ${label}`,
          promptId: randomUUID(),
          hooks: fixture.hooks,
          signal: AbortSignal.timeout(15_000),
        });
        expect(res.text).toBe('ADV_OK');
        const submit = fireSpy.mock.calls.find(
          ([event]) => event === HookEventName.UserPromptSubmit,
        );
        expect(Array.isArray(submit?.[2]['messages'])).toBe(true);
        // No eligible hook matched, so nothing was dispatched.
        expect(fixture.executed).toHaveLength(0);
      } finally {
        await fixture.managed.close();
      }
    }
  }, 120_000);

  it('omitting messages cannot change hook input identity, and Function hooks still receive them', async () => {
    // structural: messages is stripped from both the occurrence identity and
    // the saved-plan comparison, so its absence cannot cause a conflict.
    const fields = { prompt: 'p', permission_mode: 'default', prompt_id: 'x' };
    expect(
      semanticInputDigest({ ...fields, messages: [{ role: 'user' }] }),
    ).toBe(semanticInputDigest(fields));

    // A Function hook on a DIFFERENT event must not make UserPromptSubmit
    // carry messages, and must not receive them itself.
    const other = await createRealHostedHookSession([
      hookDescriptor({
        eventName: HookEventName.PostToolUse,
        config: { type: 'function' },
      }),
    ]);
    try {
      const fireSpy = vi.spyOn(other.hooks, 'fire');
      await runHostedHarnessTextTurn({
        sessionId: other.sessionId,
        cwd: root,
        history: [],
        prompt: 'other event',
        promptId: randomUUID(),
        hooks: other.hooks,
        signal: AbortSignal.timeout(15_000),
      });
      const submit = fireSpy.mock.calls.find(
        ([event]) => event === HookEventName.UserPromptSubmit,
      );
      expect(submit?.[2]['messages']).toBeUndefined();
      expect(other.executed).toHaveLength(0);
    } finally {
      await other.managed.close();
    }

    // Control arm: an eligible Function hook on UserPromptSubmit MUST still
    // receive messages. This is what a blanket omission would break.
    const matching = await createRealHostedHookSession([
      hookDescriptor({
        eventName: HookEventName.UserPromptSubmit,
        config: { type: 'function' },
      }),
    ]);
    try {
      const fireSpy = vi.spyOn(matching.hooks, 'fire');
      await runHostedHarnessTextTurn({
        sessionId: matching.sessionId,
        cwd: root,
        history: [
          historyRecord('user', 'u1'),
          historyRecord('assistant', 'a1'),
        ],
        prompt: 'matching function hook',
        promptId: randomUUID(),
        hooks: matching.hooks,
        signal: AbortSignal.timeout(15_000),
      });
      // UserPromptSubmit fires before historyReady, so the only source for its
      // messages is the history the model layer prepared. Presence alone is not
      // discriminating: HostedHookSession falls back to messagesProvider, so a
      // blanket omission would still deliver *different* messages. Pin content.
      const submit = fireSpy.mock.calls.find(
        ([event]) => event === HookEventName.UserPromptSubmit,
      );
      const prepared = submit?.[2]['messages'];
      expect(Array.isArray(prepared)).toBe(true);
      expect(JSON.stringify(prepared)).toContain('matching function hook');
      const submitExecutions = matching.executed.filter(
        (input) => input['hook_event_name'] === HookEventName.UserPromptSubmit,
      );
      expect(submitExecutions).toHaveLength(1);
      expect(submitExecutions[0]!['messages']).toEqual(prepared);
    } finally {
      await matching.managed.close();
    }
  }, 120_000);

  // ---------------------------------------------------------------- oracle 3
  it('textDeltas stay enabled unless an eligible MessageDisplay hook exists', async () => {
    const mine = randomUUID();
    const cases: Array<{
      label: string;
      hooks: ManagedHookDescriptor[] | undefined;
      expectStreaming: boolean;
    }> = [
      { label: 'no hook session', hooks: undefined, expectStreaming: true },
      { label: 'empty catalog', hooks: [], expectStreaming: true },
      {
        label: 'MessageDisplay disabled',
        hooks: [
          hookDescriptor({
            eventName: HookEventName.MessageDisplay,
            enabled: false,
          }),
        ],
        expectStreaming: true,
      },
      {
        label: 'MessageDisplay untrusted',
        hooks: [
          hookDescriptor({
            eventName: HookEventName.MessageDisplay,
            sourceTrusted: false,
          }),
        ],
        expectStreaming: true,
      },
      {
        label: 'MessageDisplay other session',
        hooks: [
          hookDescriptor({
            eventName: HookEventName.MessageDisplay,
            owner: { sessionId: 'other', agentId: null },
          }),
        ],
        expectStreaming: true,
      },
      {
        label: 'MessageDisplay agent-scoped',
        hooks: [
          hookDescriptor({
            eventName: HookEventName.MessageDisplay,
            agentScope: 'agent-x',
            owner: { sessionId: mine, agentId: 'agent-x' },
          }),
        ],
        expectStreaming: true,
      },
      {
        label: 'MessageDisplay eligible',
        hooks: [hookDescriptor({ eventName: HookEventName.MessageDisplay })],
        expectStreaming: false,
      },
    ];

    for (const testCase of cases) {
      const deltas = recordingDeltas();
      const fixture =
        testCase.hooks === undefined
          ? undefined
          : await createRealHostedHookSession(testCase.hooks);
      try {
        if (fixture && testCase.hooks?.length) {
          await fixture.hooks.ensureReady(AbortSignal.timeout(15_000));
          // hasHooks is conservative even when the full predicate is false.
          expect(fixture.hooks.hasHooks(HookEventName.MessageDisplay)).toBe(
            true,
          );
        }
        const res = await runHostedHarnessTextTurn({
          sessionId: fixture?.sessionId ?? randomUUID(),
          cwd: root,
          history: [],
          prompt: testCase.label,
          promptId: randomUUID(),
          hooks: fixture?.hooks,
          textDeltas: deltas,
          signal: AbortSignal.timeout(15_000),
        });
        expect(res.text).toBe('ADV_OK');
        const streamed = deltas.calls.some((entry) =>
          entry.startsWith('delta:'),
        );
        expect(streamed).toBe(testCase.expectStreaming);
        if (testCase.expectStreaming)
          expect(deltas.calls).toContain('delta:ADV_OK');
        else expect(deltas.calls).toEqual([]);
      } finally {
        await fixture?.managed.close();
      }
    }
  }, 120_000);

  // ---------------------------------------------------------------- oracle 4
  it('dispatcher excludes every explicit event but still claims non-explicit ones', async () => {
    const fixture = await createRealHostedHookSession([
      ...EXPLICIT_EVENTS.map((eventName) => hookDescriptor({ eventName })),
      ...NON_EXPLICIT_EVENTS.map((eventName) => hookDescriptor({ eventName })),
    ]);
    try {
      const initSpy = vi.spyOn(Config.prototype, 'initialize');
      await runHostedHarnessTextTurn({
        sessionId: fixture.sessionId,
        cwd: root,
        history: [],
        prompt: 'explicit event enumeration',
        promptId: randomUUID(),
        hooks: fixture.hooks,
        signal: AbortSignal.timeout(15_000),
      });
      const dispatcher = initSpy.mock.calls
        .map(([options]) => options?.managedHookDispatcher)
        .find((candidate) => candidate !== undefined);
      expect(dispatcher).toBeDefined();
      for (const eventName of EXPLICIT_EVENTS) {
        // The catalog really does contain the event; exclusion still wins.
        expect(fixture.hooks.hasHooks(eventName)).toBe(true);
        expect(dispatcher!.hasHooksForEvent(eventName)).toBe(false);
      }
      // Control arm: without it, an always-false dispatcher would pass above.
      for (const eventName of NON_EXPLICIT_EVENTS) {
        expect(fixture.hooks.hasHooks(eventName)).toBe(true);
        expect(dispatcher!.hasHooksForEvent(eventName)).toBe(true);
      }
      // An event absent from the catalog is never claimed.
      expect(
        dispatcher!.hasHooksForEvent(HookEventName.InstructionsLoaded),
      ).toBe(false);
    } finally {
      await fixture.managed.close();
    }
  }, 60_000);

  // ---------------------------------------------------------------- oracle 5
  it('bounded settings LRU never returns another cwd settings and survives eviction', async () => {
    const cwds: string[] = [];
    for (let i = 0; i < 40; i++) {
      const cwd = path.join(root, `ws-${i}`);
      await mkdir(cwd, { recursive: true });
      cwds.push(cwd);
    }
    const workspaceSettingsPath = (cwd: string) =>
      path.join(cwd, '.qwen', 'settings.json');
    const first = loadHostedSettings(cwds[0]!);
    expect(path.resolve(first.workspace.path)).toBe(
      workspaceSettingsPath(cwds[0]!),
    );

    for (const cwd of cwds) {
      const settings = loadHostedSettings(cwd);
      expect(path.resolve(settings.workspace.path)).toBe(
        workspaceSettingsPath(cwd),
      );
    }
    // 40 > 32: the earliest entry was evicted, so this is a fresh object that
    // still describes its own cwd (never a neighbour's).
    const reloaded = loadHostedSettings(cwds[0]!);
    expect(reloaded).not.toBe(first);
    expect(path.resolve(reloaded.workspace.path)).toBe(
      workspaceSettingsPath(cwds[0]!),
    );
    // ...and it is now cached again.
    expect(loadHostedSettings(cwds[0]!)).toBe(reloaded);

    // Concurrent interleaving of two cwds must not cross-contaminate.
    const left = cwds[1]!;
    const right = cwds[2]!;
    for (let round = 0; round < 25; round++) {
      const [a, b] = await Promise.all([
        Promise.resolve().then(() => loadHostedSettings(left)),
        Promise.resolve().then(() => loadHostedSettings(right)),
      ]);
      expect(path.resolve(a!.workspace.path)).toBe(workspaceSettingsPath(left));
      expect(path.resolve(b!.workspace.path)).toBe(
        workspaceSettingsPath(right),
      );
    }
  });

  // ---------------------------------------------------------------- oracle 6
  it('clears the token anchor on cancelled and failed turns and re-arms on success', async () => {
    const runtimeBaseDir = path.join(root, 'runtime');
    const sessionId = randomUUID();
    const sessionKey = {
      tenantId: 'tenant-adv',
      workspaceId: 'ws-adv',
      sessionId,
    };
    const transcriptPath = path.join(
      runtimeBaseDir,
      'projects',
      'adv',
      'chats',
      `${sessionId}.jsonl`,
    );
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    });
    const managed = await openManagedSession({
      runtimeBaseDir,
      sessionId,
      transcriptPath,
      sessionKey,
      cwd: root,
      version: 'hosted-harness/1',
      workerId: 'worker-adv',
      activationLeaseDurationMs: 60_000,
      create: {
        definitionRef: await resources.publish(
          'managed-session-definition',
          Buffer.from('{}'),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-session-root-snapshot',
          Buffer.from('{}'),
        ),
        createdBy: 'daemon',
      },
    });
    const session: HostedSession = {
      streamOwner: { bootId: 'boot-adv', eventEpoch: 'epoch-adv' },
      managed,
      storeBaseUrl: 'http://127.0.0.1:1',
      definition: {},
      clientId: 'client-adv',
      cwd: root,
      streams: new Set(),
      admissions: new Map(),
      blocked: false,
      waiters: new HostedApprovalWaiters(),
      heldRuntimeTurns: new Set(),
      childConsumption: new Set(),
      mcpRecovering: 0,
      storeDescriptor: {
        baseUrl: 'http://127.0.0.1:1',
        tenantId: 'tenant-adv',
        workspaceId: 'ws-adv',
        writerId: 'worker-adv',
        leaseDurationMs: 60_000,
      },
    };
    const runTurn = async (text: string, abort = new AbortController()) => {
      const promptId = randomUUID();
      return executeHostedTurn(
        session,
        sessionId,
        root,
        promptId,
        text,
        abort,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { input: { text, parts: [{ text }], attachments: [] } },
      );
    };

    try {
      await runTurn('turn one');
      const armed = session.lastTurnTokenCounts;
      expect(armed).toMatchObject({
        promptTokenCount: 1234,
        outputTokenCount: 42,
      });

      // Cancelled turn: anchor must not survive.
      const cancelled = new AbortController();
      cancelled.abort();
      await runTurn('turn two cancelled', cancelled).catch(() => undefined);
      expect(session.lastTurnTokenCounts).toBeUndefined();

      // A fresh successful turn re-arms with its own tail record.
      const seedSpy = vi.spyOn(LlmChat.prototype, 'seedResumeTokenCounts');
      await runTurn('turn three');
      expect(seedSpy).not.toHaveBeenCalled();
      const rearmed = session.lastTurnTokenCounts;
      expect(rearmed).toMatchObject({ promptTokenCount: 1234 });
      expect(rearmed!.lastRecordUuid).not.toBe(armed!.lastRecordUuid);

      // Failed turn (model route error): anchor cleared again.
      failRequests = true;
      await runTurn('turn four fails').catch(() => undefined);
      expect(session.lastTurnTokenCounts).toBeUndefined();

      // Recovery: the next successful turn seeds nothing stale and re-arms.
      failRequests = false;
      seedSpy.mockClear();
      promptTokens = 4321;
      await runTurn('turn five');
      expect(seedSpy).not.toHaveBeenCalled();
      expect(session.lastTurnTokenCounts).toMatchObject({
        promptTokenCount: 4321,
      });
    } finally {
      await managed.close();
    }
  }, 180_000);
});
