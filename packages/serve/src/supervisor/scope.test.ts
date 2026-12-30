/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import * as io from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createSupervisorScope } from './scope.js';
import {
  SUPERVISOR_APPEND_OVERLAP_BYTES,
  SUPERVISOR_TAIL_BYTES,
} from './snapshot.js';

const sessionId = randomUUID();
const workspaceId = 'secondary';
const selection = {
  workspaceId,
  sessionIds: [sessionId],
  modelServiceId: 'demo(openai)',
};
const signal = new AbortController().signal;
let root: string;
let runtime: WorkspaceRuntime;
let row: BridgeSessionSummary;
let file: string;
const list = vi.fn<() => BridgeSessionSummary[]>();
const transport = vi.fn(async (_url: string, init: RequestInit) => {
  const { messages } = JSON.parse(String(init.body));
  const [{ version }] = JSON.parse(messages[1].content);
  const content = JSON.stringify([
    {
      sessionId,
      workspaceId,
      version,
      category: 'followup',
      reason: 'Draft only',
    },
  ]);
  return Response.json({
    choices: [{ message: { role: 'assistant', content } }],
  });
});

beforeEach(async () => {
  vi.stubGlobal('fetch', transport.mockClear());
  root = await mkdtemp(join(tmpdir(), 'supervisor-scope-'));
  const workspaceCwd = join(root, 'workspace');
  await mkdir(workspaceCwd);
  await writeFile(
    join(root, 'settings.json'),
    JSON.stringify({
      modelProviders: {
        custom: [
          {
            id: 'demo',
            name: 'Demo',
            envKey: 'TEST_KEY',
            baseUrl: 'http://127.0.0.1:1/v1',
          },
        ],
      },
      providerProtocol: { custom: 'openai' },
    }),
  );
  row = {
    sessionId,
    workspaceCwd,
    createdAt: new Date().toISOString(),
    clientCount: 0,
    hasActivePrompt: false,
    activeWorkState: 'idle',
  };
  list.mockReset().mockReturnValue([row]);
  runtime = {
    workspaceId,
    workspaceCwd,
    sessionRuntimeBaseDir: root,
    trusted: true,
    generationGuard: createWorkspaceGenerationGuard(),
    env: {
      mode: 'runtime-overlay',
      effectiveEnv: { QWEN_HOME: root, TEST_KEY: 'fixture' },
    },
    routeFileSystemFactory: {},
    bridge: { listWorkspaceSessions: list },
  } as unknown as WorkspaceRuntime;
  file = new SessionService(workspaceCwd, {
    runtimeBaseDir: root,
  }).getSessionTranscriptPath(sessionId);
  await mkdir(dirname(file), { recursive: true });
  const records = [
    {
      type: 'user',
      provenance: 'real_user',
      message: { role: 'user', parts: [{ text: 'Publish the report' }] },
    },
    {
      type: 'assistant',
      provenance: 'assistant_output',
      message: { role: 'model', parts: [{ text: 'Draft only' }] },
    },
    {
      type: 'system',
      subtype: 'turn_result',
      systemPayload: { promptId: 'p', state: 'completed', endedAt: 1 },
    },
  ];
  await writeFile(
    file,
    records
      .map(
        (record) =>
          JSON.stringify({
            uuid: randomUUID(),
            parentUuid: null,
            timestamp: row.createdAt,
            sessionId,
            cwd: workspaceCwd,
            ...record,
          }) + '\n',
      )
      .join(''),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

it.each([true, false])(
  'classifies only selected complete idle evidence (live=%s)',
  async (live) => {
    list.mockReturnValue([
      ...Array.from({ length: 105 }, () => ({
        ...row,
        sessionId: randomUUID(),
      })),
      ...(live ? [row] : []),
    ]);
    const { readAuthorizedScope, triage } = createSupervisorScope();
    const scope = await readAuthorizedScope(runtime, selection, signal);
    expect(scope?.sessions).toMatchObject([
      { sessionId, state: 'idle', incomplete: false },
    ]);
    const { items } = await triage(scope!, signal);
    expect(items).toMatchObject([
      { sessionId, category: 'followup', reason: 'Draft only' },
    ]);
    const [url, init] = transport.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:1/v1/chat/completions');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer fixture' });
    const body = JSON.parse(String(init.body));
    expect(body.tools).toBeUndefined();
    expect(body.messages).toHaveLength(2);
    expect(JSON.parse(body.messages[1].content)).toMatchObject([
      { sessionId, goal: 'Publish the report', lastReply: 'Draft only' },
    ]);
    expect(await readdir(dirname(file))).toEqual([`${sessionId}.jsonl`]);
  },
);

it('bounds production reads on 100 MiB, caches per runtime and reads a new turn incrementally', async () => {
  const pair = await readFile(file, 'utf8');
  const tool =
    JSON.stringify({
      sessionId,
      cwd: row.workspaceCwd,
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              response: { output: 'private'.repeat(150000) },
            },
          },
        ],
      },
    }) + '\n';
  const handle = await open(file, 'a');
  try {
    for (let i = 0; i < 100; i++) await handle.write(tool);
    await handle.write(
      pair.replace('Publish the report', '发布报告').replace('\n', '\n' + tool),
    );
  } finally {
    await handle.close();
  }
  expect((await stat(file)).size).toBeGreaterThan(100 * 1024 * 1024);
  let bytes = 0;
  const original = io.readRangeAsync;
  vi.spyOn(io, 'readRangeAsync').mockImplementation(async (...args) => {
    const count = await original(...args);
    bytes += count;
    return count;
  });
  const { readAuthorizedScope, triage } = createSupervisorScope();
  const read = () => readAuthorizedScope(runtime, selection, signal);
  const cold = await read();
  expect(cold?.sessions[0]).toMatchObject({
    goal: '发布报告',
    lastReply: 'Draft only',
    incomplete: false,
    analysisOnly: true,
  });
  expect(bytes).toBeGreaterThan(Buffer.byteLength(tool));
  expect(bytes).toBeLessThan(1200000);
  expect((await triage(cold!, signal)).items[0].category).toBe('followup');
  expect(transport.mock.calls[0][1].body).not.toContain('private');
  bytes = 0;
  expect((await read())?.sessions).toEqual(cold!.sessions);
  expect(bytes).toBe(0);
  await appendFile(file, pair);
  const next = (await read())!.sessions[0];
  expect(next).toMatchObject({
    goal: 'Publish the report',
    analysisOnly: true,
    incomplete: false,
  });
  expect(next.version).not.toBe(cold!.sessions[0].version);
  expect(bytes).toBe(Buffer.byteLength(pair) + SUPERVISOR_APPEND_OVERLAP_BYTES);
  bytes = 0;
  Object.assign(runtime, { trusted: false });
  expect(await read()).toBeUndefined();
  Object.assign(runtime, { trusted: true });
  expect((await read())?.sessions[0]).toEqual(next);
  expect(bytes).toBe(SUPERVISOR_TAIL_BYTES);
}, 20000);

it('invalidates the selected evidence on replacement, truncation and torn appends', async () => {
  const { readAuthorizedScope } = createSupervisorScope();
  const read = async () =>
    (await readAuthorizedScope(runtime, selection, signal))!.sessions[0];
  const first = await read();
  const pair = await readFile(file, 'utf8');
  await writeFile(file + '.new', pair);
  await rename(file + '.new', file);
  const replaced = await read();
  expect(replaced.version).not.toBe(first.version);
  await truncate(file, pair.indexOf('\n') + 1);
  expect((await read()).incomplete).toBe(true);
  await appendFile(file, pair.slice(pair.indexOf('\n') + 1));
  expect((await read()).incomplete).toBe(false);
  await appendFile(file, '{');
  expect((await read()).lastReply).toBeUndefined();
});

it('negatively caches unchanged failed transcript scans until the file changes', async () => {
  let bytes = 0;
  const original = io.readRangeAsync;
  vi.spyOn(io, 'readRangeAsync').mockImplementation(async (...args) => {
    const count = await original(...args);
    bytes += count;
    return count;
  });
  const { readAuthorizedScope } = createSupervisorScope();
  const read = async () =>
    (await readAuthorizedScope(runtime, selection, signal))!.sessions[0];
  const valid = await readFile(file, 'utf8');
  await appendFile(file, '{');
  bytes = 0;
  expect((await read()).lastReply).toBeUndefined();
  expect(bytes).toBeGreaterThan(0);
  bytes = 0;
  expect((await read()).lastReply).toBeUndefined();
  expect(bytes).toBe(0);
  await writeFile(file, valid);
  bytes = 0;
  expect((await read()).lastReply).toBe('Draft only');
  expect(bytes).toBeGreaterThan(0);
});

it('forwards invalid model items to the configured callback', async () => {
  transport.mockImplementationOnce(async (_url, init) => {
    const { messages } = JSON.parse(String(init.body));
    const [{ version }] = JSON.parse(messages[1].content);
    return Response.json({
      choices: [
        {
          message: {
            role: 'assistant',
            content: JSON.stringify([
              {
                sessionId,
                workspaceId,
                version,
                category: 'followup',
                reason: 'Not present in evidence',
              },
            ]),
          },
        },
      ],
    });
  });
  const onInvalid = vi.fn();
  const { readAuthorizedScope, triage } = createSupervisorScope({ onInvalid });
  const scope = await readAuthorizedScope(runtime, selection, signal);
  await triage(scope!, signal);
  expect(onInvalid).toHaveBeenCalledWith({
    workspaceId,
    sessionId,
    reason: 'ungrounded_reason',
  });
});

it('checks scope, canonical IDs, bounds, model and cancellation before listing', async () => {
  const { readAuthorizedScope } = createSupervisorScope();
  for (const invalid of [
    { workspaceId: 'primary' },
    { sessionIds: [] },
    { sessionIds: [sessionId, sessionId] },
    { sessionIds: ['../escape'] },
    { sessionIds: Array.from({ length: 25 }, () => randomUUID()) },
    { modelServiceId: 'missing' },
  ]) {
    expect(
      await readAuthorizedScope(runtime, { ...selection, ...invalid }, signal),
    ).toBeUndefined();
  }
  expect(
    await readAuthorizedScope(
      { ...runtime, trusted: false },
      selection,
      signal,
    ),
  ).toBeUndefined();
  expect(
    await readAuthorizedScope(runtime, selection, AbortSignal.abort()),
  ).toBeUndefined();
  runtime.generationGuard!.close();
  expect(await readAuthorizedScope(runtime, selection, signal)).toBeUndefined();
  expect(list).not.toHaveBeenCalled();
});

it('rejects missing, foreign, archived and duplicate rows as a whole', async () => {
  const { readAuthorizedScope } = createSupervisorScope();
  expect(
    await readAuthorizedScope(
      runtime,
      { ...selection, sessionIds: [sessionId, randomUUID()] },
      signal,
    ),
  ).toBeUndefined();
  for (const rows of [
    [{ ...row, workspaceCwd: root }],
    [{ ...row, isArchived: true }],
    [{ ...row, sourceType: 'standalone' }],
    [row, row],
  ]) {
    list.mockReturnValue(rows);
    expect(
      await readAuthorizedScope(runtime, selection, signal),
    ).toBeUndefined();
  }
});

it('excludes SSH, standalone and scratch runtimes before listing', async () => {
  const { readAuthorizedScope } = createSupervisorScope();
  for (const excluded of [
    { provenance: 'live-conversation' },
    { provenance: 'managed-scratch' },
    { routeFileSystemFactory: { sshWorkspace: {} } },
  ]) {
    expect(
      await readAuthorizedScope(
        Object.assign({}, runtime, excluded),
        selection,
        signal,
      ),
    ).toBeUndefined();
  }
  expect(list).not.toHaveBeenCalled();
});

it('rejects a non-regular worktree sidecar', async () => {
  const service = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: root,
  });
  await mkdir(
    service.getWorktreeSessionPathForArchiveState(sessionId, 'active'),
  );
  expect(
    await createSupervisorScope().readAuthorizedScope(
      runtime,
      selection,
      signal,
    ),
  ).toBeUndefined();
});

it('uses the trusted workspace route rather than a same-name operator model', async () => {
  const directory = join(runtime.workspaceCwd, '.qwen');
  await mkdir(directory);
  await writeFile(
    join(directory, 'settings.json'),
    JSON.stringify({
      modelProviders: {
        custom: [
          {
            id: 'demo',
            name: 'Demo',
            envKey: 'TEST_KEY',
            baseUrl: 'http://127.0.0.1:2/v1',
          },
        ],
      },
    }),
  );
  const { readAuthorizedScope, triage } = createSupervisorScope();
  const scope = await readAuthorizedScope(runtime, selection, signal);
  await triage(scope!, signal);
  expect(transport.mock.calls[0][0]).toBe(
    'http://127.0.0.1:2/v1/chat/completions',
  );
});

it('fails closed on a malformed, torn, empty, oversized or non-file ledger after idle evidence', async () => {
  const ledger = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: root,
  }).getPromptLedgerPath(sessionId);
  const { readAuthorizedScope } = createSupervisorScope();
  const read = () => readAuthorizedScope(runtime, selection, signal);
  const terminal =
    JSON.stringify({ v: 1, promptId: 'p', terminal: 'completed', at: 1 }) +
    '\n';
  await writeFile(ledger, terminal);
  expect((await read())?.sessions[0]).toMatchObject({
    state: 'idle',
    incomplete: false,
  });
  for (const contents of [
    '',
    terminal + '{',
    terminal + '{}\n',
    JSON.stringify({ v: 1, kind: 'recovery_dismissed', at: 1 }) + '\n',
    '{}\n' + terminal,
    terminal.repeat(20000),
  ]) {
    await writeFile(ledger, contents);
    expect(await read()).toBeUndefined();
  }
  await rm(ledger);
  await mkdir(ledger);
  expect(await read()).toBeUndefined();
});

it('preserves pending admissions and teardown through unrelated terminals and recovery dismissals', async () => {
  const ledger = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: root,
  }).getPromptLedgerPath(sessionId);
  const { readAuthorizedScope } = createSupervisorScope();
  const pending = { promptId: 'a', state: 'in_flight' };
  const completed = { promptId: 'b', terminal: 'completed' };
  const dismissed = { kind: 'recovery_dismissed' };
  for (const [entries, state] of [
    [[pending, completed, dismissed], 'waiting'],
    [
      [
        pending,
        { promptId: 'a', terminal: 'error', code: 'trust_reconfigured' },
        dismissed,
      ],
      'waiting',
    ],
    [
      [
        pending,
        { promptId: 'a', terminal: 'error', code: 'workspace_removed' },
        dismissed,
      ],
      'waiting',
    ],
    [
      [
        pending,
        { promptId: 'a', terminal: 'error', code: 'daemon_shutdown' },
        dismissed,
      ],
      'waiting',
    ],
    [[pending, { promptId: 'a', terminal: 'completed' }, dismissed], 'idle'],
  ] as const) {
    await writeFile(
      ledger,
      entries
        .map((entry) => JSON.stringify({ v: 1, at: 1, ...entry }) + '\n')
        .join(''),
    );
    expect(
      (await readAuthorizedScope(runtime, selection, signal))?.sessions[0]
        .state,
    ).toBe(state);
  }
});

it('invalidates the model revision on credential rotation and blocks stale inference', async () => {
  const { readAuthorizedScope, triage } = createSupervisorScope();
  const scope = await readAuthorizedScope(runtime, selection, signal);
  Object.assign(runtime.env.effectiveEnv!, { TEST_KEY: 'rotated' });
  const latest = await readAuthorizedScope(runtime, selection, signal);
  expect(scope!.registryRouteKey).toEqual(expect.stringMatching(/\S/));
  expect(latest!.registryRouteKey).toBe(scope!.registryRouteKey);
  expect(latest!.modelRevision).not.toBe(scope!.modelRevision);
  await expect(triage(scope!, signal)).rejects.toThrow('model changed');
  expect(transport).not.toHaveBeenCalled();
});

it('stops queued batches once the workspace generation closes', async () => {
  const { readAuthorizedScope, triage } = createSupervisorScope();
  const scope = await readAuthorizedScope(runtime, selection, signal);
  const sessions = Array.from({ length: 24 }, (_, i) => ({
    ...scope!.sessions[0],
    sessionId: String(i),
  }));
  transport.mockImplementationOnce(async () => {
    runtime.generationGuard!.close();
    return new Response(null, { status: 500 });
  });
  const { items } = await triage({ ...scope!, sessions }, signal);
  expect(transport).toHaveBeenCalledTimes(2);
  expect(items).toHaveLength(24);
});

it('refreshes busy and incomplete versions without sending model requests', async () => {
  const { readAuthorizedScope, triage } = createSupervisorScope();
  const first = await readAuthorizedScope(runtime, selection, signal);
  row.hasActivePrompt = true;
  const busy = await readAuthorizedScope(runtime, selection, signal);
  expect(busy!.sessions[0].version).not.toBe(first!.sessions[0].version);
  expect((await triage(busy!, signal)).items[0].category).toBe('running');
  row.hasActivePrompt = false;
  await rm(file);
  const incomplete = await readAuthorizedScope(runtime, selection, signal);
  expect(incomplete!.sessions[0].incomplete).toBe(true);
  expect((await triage(incomplete!, signal)).items[0].category).toBe('unknown');
  expect(transport).not.toHaveBeenCalled();
});

it('resolves and triages Anthropic protocol routes with matching registryRouteKey', async () => {
  await writeFile(
    join(root, 'settings.json'),
    JSON.stringify({
      modelProviders: {
        anthropic: [
          {
            id: 'claude-sonnet',
            name: 'Claude Sonnet',
            envKey: 'TEST_KEY',
            baseUrl: 'http://127.0.0.1:1/api/anthropic',
          },
        ],
      },
    }),
  );
  transport.mockImplementationOnce(async (url: string, init: RequestInit) => {
    expect(url).toBe('http://127.0.0.1:1/api/anthropic/v1/messages');
    const body = JSON.parse(String(init.body));
    const [{ version }] = JSON.parse(body.messages[0].content);
    return Response.json({
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [
        {
          type: 'text',
          text: JSON.stringify([
            {
              sessionId,
              workspaceId,
              version,
              category: 'followup',
              reason: 'Draft only',
            },
          ]),
        },
      ],
    });
  });
  const { readAuthorizedScope, triage } = createSupervisorScope();
  const scope = await readAuthorizedScope(
    runtime,
    { ...selection, modelServiceId: 'claude-sonnet(anthropic)' },
    signal,
  );
  expect(scope?.registryRouteKey).toMatch(
    /^anthropic\/claude-sonnet#[a-f0-9]{64}$/,
  );
  expect((await triage(scope!, signal)).items[0]).toMatchObject({
    sessionId,
    category: 'followup',
    reason: 'Draft only',
  });
});

it('threads configured worktree.root into readSelectedSnapshot to reject detached custom worktrees', async () => {
  await mkdir(join(row.workspaceCwd, '.qwen'), { recursive: true });
  await writeFile(
    join(row.workspaceCwd, '.qwen', 'settings.json'),
    JSON.stringify({ worktree: { root: 'agents/worktrees' } }),
  );
  const detachedCustomWt = join(
    row.workspaceCwd,
    'agents',
    'worktrees',
    'detached',
  );
  const wtRecords = [
    {
      type: 'user',
      provenance: 'real_user',
      message: { role: 'user', parts: [{ text: 'Detached worktree prompt' }] },
    },
    {
      type: 'assistant',
      provenance: 'assistant_output',
      message: { role: 'model', parts: [{ text: 'Detached worktree reply' }] },
    },
  ];
  await writeFile(
    file,
    wtRecords
      .map(
        (rec) =>
          JSON.stringify({
            uuid: randomUUID(),
            parentUuid: null,
            timestamp: row.createdAt,
            sessionId,
            cwd: detachedCustomWt,
            ...rec,
          }) + '\n',
      )
      .join(''),
  );
  const { readAuthorizedScope } = createSupervisorScope();
  const scope = await readAuthorizedScope(runtime, selection, signal);
  expect(scope?.sessions[0]).toMatchObject({
    sessionId,
    incomplete: true,
  });
  expect(scope?.sessions[0]?.lastReply).toBeUndefined();
});
