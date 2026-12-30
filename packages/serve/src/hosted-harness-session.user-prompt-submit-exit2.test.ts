/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SESSION_ID,
  app,
  headers,
  hookPin,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import supertest from 'supertest';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  HookEventName,
  HookType,
  type HookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookResult } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import {
  parseHookExecution,
  type HookExecution,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { hostedHookOccurrenceId } from './hosted-hook-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import {
  ManagedExtensionProcessOwners,
  type ManagedExtensionProcessReceipt,
} from './managed-extension-process.js';
import { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import {
  ManagedHookRuntime,
  type ManagedHookDefinition,
} from './managed-hook-runtime.js';

interface RecordedModelRequest {
  messages: Array<{ role: string; content: unknown }>;
}

interface BlockingCase {
  readonly label: string;
  readonly script: string;
  readonly expectedOutcome: 'blocking' | 'success';
  readonly expectedChildDecision: 'block' | 'deny';
  readonly expectedSingleAggregateDecision: 'block' | 'deny';
  readonly exactChildOutput?: HookOutput;
}

const SESSION_KEY = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: SESSION_ID,
};

const PARALLEL_CONTEXT = 'PARALLEL_HOOK_CONTEXT_21458';

// Read stdin to EOF before deciding, matching real UserPromptSubmit hooks.
function promptHookScript(body: string): string {
  return [
    'let raw = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => { raw += chunk; });',
    'process.stdin.on("end", () => {',
    '  const input = JSON.parse(raw);',
    '  if (typeof input.prompt === "string" && input.prompt.includes("ALLOW_MARKER")) {',
    '    process.exit(0);',
    '  }',
    body,
    '});',
  ].join('\n');
}

const EMPTY_STDERR_CASES: readonly BlockingCase[] = [
  {
    label: 'silent exit 2',
    script: promptHookScript('process.exit(2);'),
    expectedOutcome: 'blocking',
    expectedChildDecision: 'deny',
    expectedSingleAggregateDecision: 'deny',
    exactChildOutput: { decision: 'deny' },
  },
  {
    label: 'JSON block on stdout only, exit 2',
    script: promptHookScript(
      'process.stdout.write(JSON.stringify({ decision: "block", reason: "stop" })); process.exit(2);',
    ),
    expectedOutcome: 'blocking',
    expectedChildDecision: 'deny',
    expectedSingleAggregateDecision: 'deny',
    exactChildOutput: { decision: 'deny' },
  },
];

const EXPLICIT_CONTROL_CASES: readonly BlockingCase[] = [
  {
    label: 'JSON block on stdout, exit 0',
    script: promptHookScript(
      'process.stdout.write(JSON.stringify({ decision: "block", reason: "stop" })); process.exit(0);',
    ),
    expectedOutcome: 'success',
    expectedChildDecision: 'block',
    expectedSingleAggregateDecision: 'block',
  },
  {
    label: 'JSON block on stderr, exit 2',
    script: promptHookScript(
      'process.stderr.write(JSON.stringify({ decision: "block", reason: "stop" })); process.exit(2);',
    ),
    expectedOutcome: 'blocking',
    expectedChildDecision: 'block',
    expectedSingleAggregateDecision: 'block',
  },
  {
    label: 'plain text on stderr, exit 2',
    script: promptHookScript(
      'process.stderr.write("blocked by policy"); process.exit(2);',
    ),
    expectedOutcome: 'blocking',
    expectedChildDecision: 'deny',
    expectedSingleAggregateDecision: 'deny',
  },
];

const BLOCKING_CASES: readonly BlockingCase[] = [
  ...EMPTY_STDERR_CASES,
  ...EXPLICIT_CONTROL_CASES,
];

const DISPATCHED_GUARD_SCRIPT = promptHookScript(
  [
    'if (input.prompt.includes("CASE_SILENT_EXIT2")) {',
    '  process.exit(2);',
    '}',
    'if (input.prompt.includes("CASE_STDOUT_JSON_EXIT2")) {',
    '  process.stdout.write(JSON.stringify({ decision: "block", reason: "stop" }));',
    '  process.exit(2);',
    '}',
    'if (input.prompt.includes("CONTROL_STDOUT_EXIT0")) {',
    '  process.stdout.write(JSON.stringify({ decision: "block", reason: "stop" }));',
    '  process.exit(0);',
    '}',
    'if (input.prompt.includes("CONTROL_STDERR_JSON_EXIT2")) {',
    '  process.stderr.write(JSON.stringify({ decision: "block", reason: "stop" }));',
    '  process.exit(2);',
    '}',
    'if (input.prompt.includes("CONTROL_STDERR_TEXT_EXIT2")) {',
    '  process.stderr.write("blocked by policy");',
    '  process.exit(2);',
    '}',
    'process.exit(0);',
  ].join('\n'),
);

const CONTEXT_HOOK_SCRIPT = [
  'process.stdin.resume();',
  'process.stdin.on("end", () => {',
  `  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: ${JSON.stringify(PARALLEL_CONTEXT)} } }));`,
  '  process.exit(0);',
  '});',
].join('\n');

function createProcessOwners(directory: string): ManagedExtensionProcessOwners {
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const ledger = ManagedRuntimeLedger.create({
      workFile: path.join(directory, 'ledger.json'),
      worker: {
        pid: process.pid,
        pgid: process.pid,
        incarnation: 'issue-21458-test',
        startedAt: Date.now(),
        groupOwned: false,
      },
    });
    return new ManagedExtensionProcessOwners('developer-process-group', {
      ledger,
      directory: path.join(directory, 'owners'),
    });
  }
  const children = new Map<string, ChildProcess>();
  return {
    mode: 'developer-process-group',
    async start(input: {
      sessionId: string;
      configRevision: number;
      executable: string;
      args: string[];
      env: NodeJS.ProcessEnv;
      cwd: string;
      onSpawned?: () => void;
    }) {
      const ownerId = randomUUID();
      const child = spawn(input.executable, input.args, {
        cwd: input.cwd,
        env: input.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      input.onSpawned?.();
      children.set(ownerId, child);
      return { ownerId, child };
    },
    async stop(ownerId: string): Promise<ManagedExtensionProcessReceipt> {
      const child = children.get(ownerId);
      children.delete(ownerId);
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
      return {
        ownerId,
        sessionId: SESSION_ID,
        configRevision: 1,
        mode: 'developer-process-group',
        scope: 'process_group',
        state: 'stopped',
      };
    },
  } as unknown as ManagedExtensionProcessOwners;
}

describe('Hosted Harness UserPromptSubmit exit code 2 blocking (#21458)', () => {
  useHostedTextSession();

  let modelServer: Server;
  let modelBaseUrl: string;
  let modelRequests: RecordedModelRequest[];
  let runtimes: ManagedHookRuntime[];

  beforeAll(async () => {
    modelRequests = [];
    modelServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (req.method !== 'POST') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      modelRequests.push(
        JSON.parse(Buffer.concat(chunks).toString()) as RecordedModelRequest,
      );
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [delta, finishReason] of [
        [{ role: 'assistant', content: 'MODEL_REPLY_OK' }, null],
        [{}, 'stop'],
      ]) {
        res.write(
          `data: ${JSON.stringify({
            id: 'fixture',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'issue21458-fixture',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      }
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) =>
      modelServer.listen(0, '127.0.0.1', resolve),
    );
    const address = modelServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind local model server');
    }
    modelBaseUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  afterAll(async () => {
    modelServer.closeAllConnections();
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
  });

  beforeEach(async () => {
    modelRequests.length = 0;
    runtimes = [];
    const actualModel = await vi.importActual<
      typeof import('./hosted-harness-model.js')
    >('./hosted-harness-model.js');
    state.model.mockImplementation(
      actualModel.runHostedHarnessTextTurn as never,
    );

    const configDir = path.join(state.root, 'qwen-home');
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, 'settings.json'),
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'issue21458-fixture' },
        telemetry: { enabled: false },
        modelProviders: {
          openai: [
            {
              id: 'issue21458-fixture',
              envKey: 'OPENAI_API_KEY',
              baseUrl: modelBaseUrl,
            },
          ],
        },
      }),
    );
    vi.stubEnv('QWEN_HOME', configDir);
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(state.root, 'qwen-runtime'));
    vi.stubEnv('OPENAI_API_KEY', 'issue21458-fixture-key');
    vi.stubEnv('OPENAI_BASE_URL', modelBaseUrl);
    vi.stubEnv('OPENAI_MODEL', 'issue21458-fixture');
    vi.stubEnv('QWEN_MODEL', 'issue21458-fixture');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(runtimes.map((runtime) => runtime.close()));
  });

  async function startSessionWithHooks(
    hooks: readonly ManagedHookDefinition[],
  ) {
    const workspaceDir = path.join(state.root, 'workspace');
    await mkdir(workspaceDir, { recursive: true });
    const owners = createProcessOwners(path.join(state.root, 'process-owners'));
    const runtime = new ManagedHookRuntime(
      {
        tenantId: SESSION_KEY.tenantId,
        workspaceId: SESSION_KEY.workspaceId,
        workspaceGeneration: '1',
      },
      async () => workspaceDir,
      {
        version: 1,
        catalogs: [
          {
            ...hookPin,
            tenantId: SESSION_KEY.tenantId,
            workspaceId: SESSION_KEY.workspaceId,
            hooks,
          },
        ],
      },
      owners,
    );
    runtimes.push(runtime);

    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'authorizeLifecycle',
    ).mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async function (this: HostedWorkspaceBroker, operation) {
        return runtime.control(this.runtimeSessionId, operation);
      },
    );

    const server = await app(true);
    const definition = {
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
      approvalMode: 'yolo',
      hookCatalog: hookPin,
    };
    const created = await headers(supertest(server).post('/session')).send(
      definition,
    );
    expect(created.status).toBe(200);
    const authorize = (clientId: string) => (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', clientId);
    return {
      server,
      definition,
      authorize: authorize(created.body.clientId as string),
      authorizeFor: authorize,
    };
  }

  async function submitAndWait(
    server: Server,
    authorize: (request: supertest.Test) => supertest.Test,
    text: string,
  ) {
    const promptId = randomUUID();
    const prompt = [{ type: 'text', text }];
    const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
    await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({ prompt, promptId, payloadDigest })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs(), interval: 10 },
    );
    const transcript = await authorize(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    );
    expect(transcript.status).toBe(200);
    const events = (
      transcript.body.events as Array<{
        type: string;
        promptId?: string;
        data?: Record<string, unknown>;
      }>
    ).filter((event) => event.promptId === promptId);
    return { promptId, events };
  }

  async function readPersistedHookData(promptId: string) {
    const saved = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: SESSION_KEY,
    });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: SESSION_KEY,
    });
    const occurrenceId = hostedHookOccurrenceId(
      HookEventName.UserPromptSubmit,
      promptId,
    );
    const latestById = new Map<string, HookExecution>();
    for (const event of saved.events) {
      if (
        event.kind !== 'domain.committed' ||
        event.payload['domain'] !== 'hook_execution'
      ) {
        continue;
      }
      const recordRef = assertManagedSessionDurableRef(
        event.payload['recordRef'],
        'hook_execution',
      );
      const record = parseHookExecution(
        JSON.parse((await resources.read(recordRef)).toString('utf8')),
      );
      if (record.occurrenceId === occurrenceId) {
        latestById.set(record.hookExecutionId, record);
      }
    }
    const records = [...latestById.values()];
    const planRecord = records.find((record) => record.hookId === '__plan__');
    const guardRecord = records.find((record) => record.hookId === 'guard');
    const contextRecord = records.find((record) => record.hookId === 'context');
    const aggregate = planRecord?.resultRef
      ? (JSON.parse(
          (await resources.read(planRecord.resultRef)).toString('utf8'),
        ) as { output?: HookOutput })
      : undefined;
    const guardReceipt = guardRecord?.resultRef
      ? (JSON.parse(
          (await resources.read(guardRecord.resultRef)).toString('utf8'),
        ) as ManagedHookResult)
      : undefined;
    const contextReceipt = contextRecord?.resultRef
      ? (JSON.parse(
          (await resources.read(contextRecord.resultRef)).toString('utf8'),
        ) as ManagedHookResult)
      : undefined;
    return { aggregate, guardReceipt, contextReceipt };
  }

  function nodeScriptCommand(scriptPath: string): {
    command: string;
    shell: 'bash' | 'powershell';
  } {
    if (process.platform === 'win32') {
      const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
      return {
        command: `& ${quote(process.execPath)} ${quote(scriptPath)}`,
        shell: 'powershell',
      };
    }
    return {
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
      shell: 'bash',
    };
  }

  async function guardDefinition(
    script: string,
  ): Promise<ManagedHookDefinition> {
    const scriptPath = path.join(state.root, `guard-${randomUUID()}.mjs`);
    await writeFile(scriptPath, script);
    return {
      hookId: 'guard',
      eventName: HookEventName.UserPromptSubmit,
      sequential: false,
      async: false,
      failClosed: true,
      onceKey: null,
      config: {
        type: HookType.Command,
        ...nodeScriptCommand(scriptPath),
        timeout: 10_000,
      },
    };
  }

  async function contextDefinition(): Promise<ManagedHookDefinition> {
    const scriptPath = path.join(state.root, `context-${randomUUID()}.mjs`);
    await writeFile(scriptPath, CONTEXT_HOOK_SCRIPT);
    return {
      hookId: 'context',
      eventName: HookEventName.UserPromptSubmit,
      sequential: false,
      async: false,
      failClosed: true,
      onceKey: null,
      config: {
        type: HookType.Command,
        ...nodeScriptCommand(scriptPath),
        timeout: 10_000,
      },
    };
  }

  it.each(BLOCKING_CASES)(
    'blocks the first prompt before any model request ($label)',
    async ({
      script,
      expectedOutcome,
      expectedChildDecision,
      expectedSingleAggregateDecision,
      exactChildOutput,
    }) => {
      const { server, authorize } = await startSessionWithHooks([
        await guardDefinition(script),
      ]);
      const marker = `BLOCK_FIRST_${randomUUID()}`;
      const { promptId, events } = await submitAndWait(
        server,
        authorize,
        marker,
      );

      expect(modelRequests).toHaveLength(0);
      expect(
        events.find((event) => event.type === 'turn_complete'),
      ).toBeUndefined();
      expect(events.find((event) => event.type === 'turn_error')).toMatchObject(
        {
          type: 'turn_error',
          promptId,
          data: {
            sessionId: SESSION_ID,
            promptId,
            code: 'hosted_turn_failed',
          },
        },
      );

      const { guardReceipt, aggregate } = await readPersistedHookData(promptId);
      expect(guardReceipt).toMatchObject({
        outcome: expectedOutcome,
        output: { decision: expectedChildDecision },
      });
      expect(aggregate?.output?.decision).toBe(expectedSingleAggregateDecision);
      if (exactChildOutput) {
        expect(guardReceipt?.output).toEqual(exactChildOutput);
        expect(aggregate?.output).toEqual(exactChildOutput);
      }
    },
  );

  async function reloadAfterAllowedTurn(script: string) {
    const { server, definition, authorize, authorizeFor } =
      await startSessionWithHooks([
        await guardDefinition(script),
        await contextDefinition(),
      ]);

    const allowedMarker = `ALLOW_MARKER_${randomUUID()}`;
    const allowedTurn = await submitAndWait(server, authorize, allowedMarker);
    expect(
      allowedTurn.events.find((event) => event.type === 'turn_complete'),
    ).toMatchObject({
      type: 'turn_complete',
      promptId: allowedTurn.promptId,
      data: { stopReason: 'end_turn' },
    });
    expect(modelRequests).toHaveLength(1);
    const allowedWire = JSON.stringify(modelRequests[0]!.messages);
    expect(allowedWire).toContain(allowedMarker);
    expect(allowedWire).toContain(PARALLEL_CONTEXT);

    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    ).expect(204);
    const reloaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send(definition);
    expect(reloaded.status).toBe(200);
    return {
      server,
      authorize: authorizeFor(reloaded.body.clientId as string),
    };
  }

  const reloadSuites: ReadonlyArray<{
    readonly label: string;
    readonly cases: ReadonlyArray<{
      readonly tag: string;
      readonly expectedOutcome: 'blocking' | 'success';
      readonly expectedChildDecision: 'block' | 'deny';
      readonly exactChildOutput?: HookOutput;
    }>;
  }> = [
    {
      label: 'both empty-stderr exit 2 cases',
      cases: [
        {
          tag: 'CASE_SILENT_EXIT2',
          expectedOutcome: 'blocking',
          expectedChildDecision: 'deny',
          exactChildOutput: { decision: 'deny' },
        },
        {
          tag: 'CASE_STDOUT_JSON_EXIT2',
          expectedOutcome: 'blocking',
          expectedChildDecision: 'deny',
          exactChildOutput: { decision: 'deny' },
        },
      ],
    },
    {
      label: 'exit-2 stderr blocking controls',
      cases: [
        {
          tag: 'CONTROL_STDERR_JSON_EXIT2',
          expectedOutcome: 'blocking',
          expectedChildDecision: 'block',
        },
        {
          tag: 'CONTROL_STDERR_TEXT_EXIT2',
          expectedOutcome: 'blocking',
          expectedChildDecision: 'deny',
        },
      ],
    },
    {
      label: 'exit-0 stdout JSON blocking control',
      cases: [
        {
          tag: 'CONTROL_STDOUT_EXIT0',
          expectedOutcome: 'success',
          expectedChildDecision: 'block',
        },
      ],
    },
  ];

  it.each(reloadSuites)(
    'blocks $label after detach/reload with a parallel context hook',
    async ({ cases }) => {
      const { server, authorize } = await reloadAfterAllowedTurn(
        DISPATCHED_GUARD_SCRIPT,
      );

      for (const item of cases) {
        const marker = `${item.tag}_${randomUUID()}`;
        const turn = await submitAndWait(server, authorize, marker);
        expect(modelRequests).toHaveLength(1);
        expect(JSON.stringify(modelRequests)).not.toContain(marker);
        expect(
          turn.events.find((event) => event.type === 'turn_complete'),
        ).toBeUndefined();
        expect(
          turn.events.find((event) => event.type === 'turn_error'),
        ).toMatchObject({
          type: 'turn_error',
          promptId: turn.promptId,
          data: {
            sessionId: SESSION_ID,
            promptId: turn.promptId,
            code: 'hosted_turn_failed',
          },
        });
        const { guardReceipt, contextReceipt, aggregate } =
          await readPersistedHookData(turn.promptId);
        expect(guardReceipt).toMatchObject({
          outcome: item.expectedOutcome,
          output: { decision: item.expectedChildDecision },
        });
        expect(contextReceipt).toMatchObject({ outcome: 'success' });
        expect(aggregate?.output?.decision).toBe('block');
        expect(
          aggregate?.output?.hookSpecificOutput?.['additionalContext'],
        ).toBe(PARALLEL_CONTEXT);
        if (item.exactChildOutput) {
          expect(guardReceipt?.output).toEqual(item.exactChildOutput);
          expect(aggregate?.output?.reason).toBeUndefined();
        }
      }
    },
  );

  it('blocks a legacy UserPromptSubmit receipt that reports outcome blocking without output', async () => {
    const { server, authorize } = await startSessionWithHooks([
      await guardDefinition(promptHookScript('process.exit(0);')),
      await contextDefinition(),
    ]);
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const original = control.getMockImplementation()!;
    control.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation,
    ) {
      if (operation.kind === 'hook-execute' && operation.hookId === 'guard') {
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: {
            success: false,
            outcome: 'blocking',
            duration: 1,
          },
        };
      }
      return original.call(this, operation);
    });

    const marker = `BLOCK_LEGACY_${randomUUID()}`;
    const { promptId, events } = await submitAndWait(server, authorize, marker);

    expect(modelRequests).toHaveLength(0);
    expect(events.find((event) => event.type === 'turn_error')).toMatchObject({
      type: 'turn_error',
      promptId,
      data: { code: 'hosted_turn_failed' },
    });
    const { guardReceipt, aggregate } = await readPersistedHookData(promptId);
    expect(guardReceipt).toMatchObject({
      success: false,
      outcome: 'blocking',
    });
    expect(guardReceipt?.output).toBeUndefined();
    expect(aggregate?.output?.decision).toBe('block');
  });
});
