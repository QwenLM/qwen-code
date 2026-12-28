/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Part } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import type {
  Config,
  ToolOutputReferenceResolver,
} from '@qwen-code/qwen-code-core/config/config.js';
import { convertToFunctionResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { finalizeToolResponses } from '@qwen-code/qwen-code-core/tools/tool-response-finalizer.js';
import { PERSISTED_OUTPUT_ARTIFACT_PREFIX } from '@qwen-code/qwen-code-core/tools/truncation.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import {
  HOSTED_TOOL_RESULT_UNAVAILABLE_ERROR,
  formatHostedToolResultReference,
} from './hosted-tool-result-reference.js';
import {
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import { findHostedApprovalContinuation } from './hosted-approval-continuation.js';
import {
  answer,
  replaceWith,
  setupHostedWorkspaceToolTurnFixture,
  type HostedBrokerMock,
  type HostedCommit,
  type HostedHarness,
  type HostedMessageFitsInline,
} from './__tests__/hosted-workspace-tool-turn-fixture.js';

const broker = vi.hoisted(() => {
  const fns: Record<string, unknown> = {
    capabilityDigest: '',
    runtimeSessionId: undefined,
  };
  return new Proxy(fns, {
    get: (t, k: string) => (k in t ? t[k] : (t[k] = vi.fn())),
  }) as unknown as HostedBrokerMock;
});
const enablement = vi.hoisted(() => ({ childRun: true, monitorRun: true }));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => {
  const mocked = await (
    await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
  ).mockHostedWorkspaceBroker(importOriginal, broker);
  return {
    ...mocked,
    HostedWorkspaceBroker: class extends mocked.HostedWorkspaceBroker {
      runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    },
  };
});
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) =>
    (
      await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
    ).mockManagedSessionRecords(importOriginal, enablement),
);

let root: string;
let session: ManagedSession;
let harness: HostedHarness;
let turn: HostedWorkspaceToolTurn;
let commit: HostedCommit;
let waiters: HostedApprovalWaiters;
let expectWritesStopped: boolean;
const messageFitsInline = vi.fn<HostedMessageFitsInline>(() => true);
const { durableHooks, requested } = setupHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  () => ({
    root,
    session,
    harness,
    turn,
    commit,
    waiters,
    expectWritesStopped,
  }),
  (s) =>
    ({ root, session, harness, turn, commit, waiters, expectWritesStopped } =
      s),
  messageFitsInline,
);

function makeReadCall(callId: string, args: Record<string, unknown>) {
  const call = {
    name: 'read_file',
    callId,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt',
  };
  const callParts: Part[] = [
    { functionCall: { id: call.callId, name: call.name, args: call.args } },
  ];
  return { call, parts: callParts };
}

function makeFinalizerConfig(
  budget: number,
  targetTurn: HostedWorkspaceToolTurn,
): Config {
  const resolver: ToolOutputReferenceResolver = (entry) =>
    targetTurn.toolResultReference(entry);
  return {
    getToolOutputBatchBudget: () => budget,
    getToolOutputReferenceResolver: () => resolver,
  } as unknown as Config;
}

function extractAdvertisedReference(output: string): string {
  const prefix = `${PERSISTED_OUTPUT_ARTIFACT_PREFIX}: `;
  const start = output.indexOf(prefix);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = output.slice(start + prefix.length);
  const end = rest.indexOf('\n');
  return end === -1 ? rest : rest.slice(0, end);
}

describe('Hosted read_file tool-result:// references', () => {
  it('advertises a Session-scoped reference on send_guard truncation and reads row 0600 verbatim without dispatching to the broker', async () => {
    const rows = Array.from(
      { length: 1200 },
      (_, i) =>
        `${String(i).padStart(4, '0')}:${randomBytes(7).toString('hex')}`,
    );
    const fullOutput = rows.join('\n');
    expect(fullOutput.length).toBeGreaterThan(22_000);

    const signal = new AbortController().signal;
    turn.setToolOutputBudget(8192);
    await turn.declarations(signal);

    broker.execute.mockResolvedValueOnce({
      executionStatus: 'success',
      responseParts: [{ text: fullOutput }],
    });
    const initialCall = makeReadCall('call_large_1', { file_path: 'data.txt' });
    const toolResponses = await turn.execute(
      [initialCall.call],
      initialCall.parts,
      'model',
      signal,
    );
    expect(broker.execute).toHaveBeenCalledTimes(1);

    const finalized = await finalizeToolResponses(
      makeFinalizerConfig(8192, turn),
      toolResponses.map((part) => ({
        callId: 'send-boundary-synthetic',
        toolName: 'tool-response-batch',
        responseParts: [part],
      })),
      undefined,
      false,
      false,
      8192,
      false,
      'send_guard',
      false,
    );

    const preview = finalized[0].responseParts[0].functionResponse?.response?.[
      'output'
    ] as string;
    const reference = extractAdvertisedReference(preview);
    expect(reference).toMatch(/^tool-result:\/\/call_large_1\/[0-9a-f]{32}$/);
    expect(preview).not.toContain(root);
    expect(preview).not.toContain(rows[600]);

    broker.prepare.mockClear();
    broker.execute.mockClear();

    const readCall = makeReadCall('call_read_600', {
      file_path: reference,
      offset: 600,
      limit: 1,
    });
    const readResponses = await turn.execute(
      [readCall.call],
      readCall.parts,
      'model',
      signal,
    );

    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const readOutput = readResponses[0].functionResponse?.response?.[
      'output'
    ] as string;
    expect(readOutput).toBe(
      `Lines 600-600 of 1200 from ${reference}; next offset: 601\n\n${rows[600]}`,
    );
    expect(
      readResponses[0].functionResponse?.response?.['executionStatus'],
    ).toBe('success');
  });

  it('resolves the same deterministic reference and reads the original result on a replacement Harness instance', async () => {
    const rows = Array.from(
      { length: 1200 },
      (_, i) => `${String(i).padStart(4, '0')}:value_${i}`,
    );
    const fullOutput = rows.join('\n');
    const signal = new AbortController().signal;
    await turn.declarations(signal);

    broker.execute.mockResolvedValueOnce({
      executionStatus: 'success',
      responseParts: [{ text: fullOutput }],
    });
    const first = makeReadCall('call_takeover', { file_path: 'log.txt' });
    const committedParts = await turn.execute(
      [first.call],
      first.parts,
      'model',
      signal,
    );
    await turn.consumeResults();

    // Simulate a replacement Harness with an empty in-memory table reading only
    // from the Session Store projection.
    const replacementTurn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
    );
    replacementTurn.setToolOutputBudget(8192);
    await replacementTurn.declarations(signal);

    const refFromOriginal = await turn.toolResultReference({
      functionCallId: 'call_takeover',
      toolName: 'read_file',
      content: fullOutput,
    });
    const refFromReplacement = await replacementTurn.toolResultReference({
      functionCallId: 'call_takeover',
      toolName: 'read_file',
      content: fullOutput,
    });
    expect(refFromOriginal).toBeDefined();
    expect(refFromReplacement).toBe(refFromOriginal);

    broker.acquire.mockClear();
    broker.prepare.mockClear();
    broker.execute.mockClear();

    const readCall = makeReadCall('call_read_after_takeover', {
      file_path: refFromReplacement!,
      offset: 600,
      limit: 1,
    });
    const responses = await replacementTurn.execute(
      [readCall.call],
      readCall.parts,
      'model',
      signal,
    );

    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(responses[0].functionResponse?.response?.['output']).toBe(
      `Lines 600-600 of 1200 from ${refFromReplacement}; next offset: 601\n\n${rows[600]}`,
    );
    expect(committedParts.length).toBe(1);
  });

  it('denies cross-Session access when a second Session requests the first Session reference', async () => {
    const content = 'secret-session-1-data\n'.repeat(1000);
    const signal = new AbortController().signal;
    await turn.declarations(signal);

    broker.execute.mockResolvedValueOnce({
      executionStatus: 'success',
      responseParts: [{ text: content }],
    });
    const first = makeReadCall('call_secret', { file_path: 'secret.txt' });
    await turn.execute([first.call], first.parts, 'model', signal);

    const ref = await turn.toolResultReference({
      functionCallId: 'call_secret',
      toolName: 'read_file',
      content,
    });
    expect(ref).toBeDefined();

    const otherRoot = await mkdtemp(path.join(tmpdir(), 'hosted-tool-ref-s2-'));
    let otherSession: ManagedSession | undefined;
    try {
      const otherSessionKey = {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: randomUUID(),
      };
      const otherResources = LocalManagedSessionResourceStore.create({
        runtimeBaseDir: otherRoot,
        sessionKey: otherSessionKey,
      });
      const definitionRef = await otherResources.publish(
        'managed-definition',
        Buffer.from('{}'),
      );
      const rootSnapshotRef = await otherResources.publish(
        'managed-root',
        Buffer.from('{}'),
      );
      otherSession = await openManagedSession({
        runtimeBaseDir: otherRoot,
        cwd: otherRoot,
        transcriptPath: path.join(otherRoot, 'transcript.jsonl'),
        sessionId: otherSessionKey.sessionId,
        sessionKey: otherSessionKey,
        version: 'test',
        workerId: 'worker-2',
        activationLeaseDurationMs: 60_000,
        create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
      });
      const otherHarness = createManagedHarnessHandle(otherSession);
      await otherHarness.ensureRunnable();
      const otherTurn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        otherSession,
        otherHarness,
        'prompt-other',
        async (type, p, model) => {
          const uuid = randomUUID();
          await otherSession!.sink.write({
            uuid,
            parentUuid: null,
            sessionId: otherSessionKey.sessionId,
            timestamp: new Date().toISOString(),
            type,
            cwd: otherRoot,
            version: 'test',
            model,
            daemonPromptId: 'prompt-other',
            message: {
              role: type === 'assistant' ? 'model' : 'user',
              parts: p,
            },
          });
          return uuid;
        },
        messageFitsInline,
      );
      await otherTurn.declarations(signal);

      broker.prepare.mockClear();
      broker.execute.mockClear();
      const attempt = makeReadCall('call_cross_session', { file_path: ref! });
      const responses = await otherTurn.execute(
        [attempt.call],
        attempt.parts,
        'model',
        signal,
      );

      expect(broker.prepare).not.toHaveBeenCalled();
      expect(broker.execute).not.toHaveBeenCalled();
      expect(responses[0].functionResponse?.response?.['error']).toBe(
        HOSTED_TOOL_RESULT_UNAVAILABLE_ERROR,
      );
      expect(responses[0].functionResponse?.response?.['executionStatus']).toBe(
        'error',
      );
    } finally {
      await otherSession?.close().catch(() => undefined);
      await rm(otherRoot, { recursive: true, force: true });
    }
  });

  it('disambiguates repeated callIds across turns by content digest', async () => {
    const signal = new AbortController().signal;
    await turn.declarations(signal);

    const contentA = 'first-turn-line-0\nfirst-turn-line-1';
    const contentB = 'second-turn-line-0\nsecond-turn-line-1';

    // Prior Turn committed call_qwen_1 to the Session Store journal.
    await commit(
      'tool_result',
      convertToFunctionResponse('read_file', 'call_qwen_1', [
        { text: contentA },
      ]),
      'model',
    );

    // Current Turn executes a fresh call_qwen_1 with different content (in memory + journal).
    broker.execute.mockResolvedValueOnce({
      executionStatus: 'success',
      responseParts: [{ text: contentB }],
    });
    const callB = makeReadCall('call_qwen_1', { file_path: 'b.txt' });
    await turn.execute([callB.call], callB.parts, 'model', signal);

    const refA = await turn.toolResultReference({
      functionCallId: 'call_qwen_1',
      toolName: 'read_file',
      content: contentA,
    });
    const refB = await turn.toolResultReference({
      functionCallId: 'call_qwen_1',
      toolName: 'read_file',
      content: contentB,
    });
    expect(refA).toBeDefined();
    expect(refB).toBeDefined();
    expect(refA).not.toBe(refB);

    const readA = makeReadCall('read-a', { file_path: refA! });
    const readB = makeReadCall('read-b', { file_path: refB! });
    const resA = await turn.execute([readA.call], readA.parts, 'model', signal);
    const resB = await turn.execute([readB.call], readB.parts, 'model', signal);

    expect(resA[0].functionResponse?.response?.['output']).toContain(contentA);
    expect(resB[0].functionResponse?.response?.['output']).toContain(contentB);
  });

  it('preserves path restrictions and rejects malformed or write tool-result:// attempts before broker dispatch', async () => {
    const signal = new AbortController().signal;
    await turn.declarations(signal);
    const validRef = formatHostedToolResultReference('call_1', 'body')!;

    const cases: Array<{
      name: string;
      args: Record<string, unknown>;
      expected: string;
    }> = [
      {
        name: 'read_file',
        args: { file_path: '/harness/tool-results/send-boundary-1.txt' },
        expected: 'relative to the saved Session working directory',
      },
      {
        name: 'read_file',
        args: { file_path: '../secret.txt' },
        expected: 'relative to the saved Session working directory',
      },
      {
        name: 'read_file',
        args: { file_path: 'tool-result://../bad' },
        expected: 'Invalid tool-result:// reference',
      },
      {
        name: 'read_file',
        args: { file_path: `TOOL-RESULT://call_1/${'a'.repeat(32)}` },
        expected: 'Invalid tool-result:// reference',
      },
      {
        name: 'read_file',
        args: { file_path: validRef, pages: '1-2' },
        expected: 'does not support pages',
      },
      {
        name: 'write_file',
        args: { file_path: validRef, content: 'overwrite' },
        expected: 'read-only and supported only by read_file',
      },
      {
        name: 'edit',
        args: {
          file_path: validRef,
          old_string: 'a',
          new_string: 'b',
        },
        expected: 'read-only and supported only by read_file',
      },
    ];

    for (const [index, testCase] of cases.entries()) {
      broker.prepare.mockClear();
      broker.execute.mockClear();
      const call = {
        name: testCase.name,
        callId: `reject-${index}`,
        args: testCase.args,
        isClientInitiated: false,
        prompt_id: 'prompt',
      };
      const responses = await turn.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'model',
        signal,
      );
      expect(broker.prepare).not.toHaveBeenCalled();
      expect(broker.execute).not.toHaveBeenCalled();
      expect(responses[0].functionResponse?.response?.['error']).toContain(
        testCase.expected,
      );
    }
  });

  it('returns undefined from toolResultReference when content does not match or read_file is not advertised', async () => {
    const signal = new AbortController().signal;
    await turn.declarations(signal);

    broker.execute.mockResolvedValueOnce({
      executionStatus: 'success',
      responseParts: [{ text: 'actual committed text' }],
    });
    const call = makeReadCall('call_mismatch', { file_path: 'a.txt' });
    await turn.execute([call.call], call.parts, 'model', signal);

    await expect(
      turn.toolResultReference({
        functionCallId: 'call_mismatch',
        toolName: 'read_file',
        content: 'different mutated text',
      }),
    ).resolves.toBeUndefined();

    const noReadTurn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { allowedToolNames: ['write_file'] },
    );
    await noReadTurn.declarations(signal);
    await expect(
      noReadTurn.toolResultReference({
        functionCallId: 'call_mismatch',
        toolName: 'read_file',
        content: 'actual committed text',
      }),
    ).resolves.toBeUndefined();
  });

  it('handles PreToolUse rewrites to and from tool-result:// and fires PostToolUse', async () => {
    const signal = new AbortController().signal;
    const savedContent = 'line-zero\nline-one\nline-two';

    // Seed an earlier tool_result in the Session journal.
    await commit(
      'tool_result',
      convertToFunctionResponse('read_file', 'call_seed', [
        { text: savedContent },
      ]),
      'model',
    );
    await turn.declarations(signal);
    const ref = (await turn.toolResultReference({
      functionCallId: 'call_seed',
      toolName: 'read_file',
      content: savedContent,
    }))!;

    // 1. PreToolUse rewrites workspace read_file -> tool-result:// (executes in-Harness and fires PostToolUse)
    const hooksToRef = durableHooks({
      [HookEventName.PreToolUse]: replaceWith({
        file_path: ref,
        offset: 1,
        limit: 1,
      }),
      [HookEventName.PostToolUse]: () => ({}),
    });
    const hookedTurn1 = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { hooks: hooksToRef.create() },
    );
    await hookedTurn1.declarations(signal);
    broker.prepare.mockClear();
    broker.execute.mockClear();

    const workspaceRead = makeReadCall('call_rewrite_to_ref', {
      file_path: 'ignored.txt',
    });
    const res1 = await hookedTurn1.execute(
      [workspaceRead.call],
      workspaceRead.parts,
      'model',
      signal,
    );
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(res1[0].functionResponse?.response?.['output']).toContain(
      'line-one',
    );
    expect(
      hooksToRef.seen.some((h) => h.event === HookEventName.PostToolUse),
    ).toBe(true);

    // 2. PreToolUse rewrites tool-result:// -> workspace file (acquires Runtime and dispatches to broker)
    const hooksToFile = durableHooks({
      [HookEventName.PreToolUse]: replaceWith({ file_path: 'real.txt' }),
    });
    const hookedTurn2 = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { hooks: hooksToFile.create() },
    );
    await hookedTurn2.declarations(signal);
    broker.acquire.mockClear();
    broker.prepare.mockClear();
    broker.execute.mockClear();
    broker.execute.mockResolvedValueOnce({
      executionStatus: 'success',
      responseParts: [{ text: 'from workspace' }],
    });

    const refRead = makeReadCall('call_rewrite_to_file', { file_path: ref });
    const res2 = await hookedTurn2.execute(
      [refRead.call],
      refRead.parts,
      'model',
      signal,
    );
    expect(broker.acquire).toHaveBeenCalledTimes(1);
    expect(broker.execute).toHaveBeenCalledTimes(1);
    expect(res2[0].functionResponse?.response?.['output']).toBe(
      'from workspace',
    );
  });

  it('restores a saved mixed batch containing read_file(tool-result://) without dispatching it to the broker', async () => {
    const signal = new AbortController().signal;
    const savedContent = 'alpha\nbeta\ngamma';

    await commit(
      'tool_result',
      convertToFunctionResponse('read_file', 'call_seed_restore', [
        { text: savedContent },
      ]),
      'model',
    );
    await turn.declarations(signal);
    const ref = (await turn.toolResultReference({
      functionCallId: 'call_seed_restore',
      toolName: 'read_file',
      content: savedContent,
    }))!;

    let takenOver = false;
    const pausedCommit: HostedCommit = (...args) => {
      if (takenOver) return Promise.reject(new Error('taken over'));
      return commit(...args);
    };
    const approvalTurn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      pausedCommit,
      messageFitsInline,
      undefined,
      undefined,
      {
        settings: { mode: 'default', timeoutMs: 60_000 },
        waiters: new HostedApprovalWaiters(),
      },
    );
    await approvalTurn.declarations(signal);

    const mixedCalls = [
      {
        name: 'read_file',
        callId: 'call_ref_in_mixed',
        args: { file_path: ref, offset: 1, limit: 1 },
        isClientInitiated: false,
        prompt_id: 'prompt',
      },
      {
        name: 'write_file',
        callId: 'call_write_in_mixed',
        args: { file_path: 'out.txt', content: 'hi' },
        isClientInitiated: false,
        prompt_id: 'prompt',
      },
    ];
    const mixedParts: Part[] = mixedCalls.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));

    const abortFirst = new AbortController();
    const pending = approvalTurn.execute(
      mixedCalls,
      mixedParts,
      'model',
      abortFirst.signal,
    );
    try {
      const requestId = await requested();
      const saved = await findHostedApprovalContinuation(session, 'prompt');
      expect(saved).toBeDefined();
      takenOver = true;
      await resolveHostedAction(
        session,
        new HostedApprovalWaiters(),
        requestId,
        answer('allow'),
      );
      await harness.resolveDurableWait();

      broker.prepare.mockClear();
      broker.execute.mockClear();
      broker.execute.mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ text: 'written' }],
      });

      const resumedTurn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        undefined,
        undefined,
        {
          settings: { mode: 'default', timeoutMs: 60_000 },
          waiters,
        },
      );
      const resumedResponses = await resumedTurn.resumeSavedNativeBatch(
        saved!,
        saved!.plan.approvalOrdinal + 1,
        signal,
      );

      // Only write_file hits the broker; read_file(tool-result://...) runs in-Harness.
      expect(broker.prepare).toHaveBeenCalledTimes(1);
      expect(broker.execute).toHaveBeenCalledTimes(1);
      expect(resumedResponses[0].functionResponse?.response?.['output']).toBe(
        `Lines 1-1 of 3 from ${ref}; next offset: 2\n\nbeta`,
      );
      expect(resumedResponses[1].functionResponse?.response?.['output']).toBe(
        'written',
      );
    } finally {
      takenOver = true;
      abortFirst.abort();
      await pending.catch(() => undefined);
    }
  });

  it('reuses an already-committed read_file(tool-result://) result when resuming a restored batch', async () => {
    const signal = new AbortController().signal;
    const savedContent = 'one\ntwo\nthree';

    await commit(
      'tool_result',
      convertToFunctionResponse('read_file', 'call_seed_dedup', [
        { text: savedContent },
      ]),
      'model',
    );
    await turn.declarations(signal);
    const ref = (await turn.toolResultReference({
      functionCallId: 'call_seed_dedup',
      toolName: 'read_file',
      content: savedContent,
    }))!;

    let takenOver = false;
    const pausedCommit: HostedCommit = (...args) => {
      if (takenOver) return Promise.reject(new Error('taken over'));
      return commit(...args);
    };
    const approvalTurn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      pausedCommit,
      messageFitsInline,
      undefined,
      undefined,
      {
        settings: { mode: 'default', timeoutMs: 60_000 },
        waiters: new HostedApprovalWaiters(),
      },
    );
    await approvalTurn.declarations(signal);

    const mixedCalls = [
      {
        name: 'read_file',
        callId: 'call_ref_already_done',
        args: { file_path: ref, offset: 0, limit: 1 },
        isClientInitiated: false,
        prompt_id: 'prompt',
      },
      {
        name: 'write_file',
        callId: 'call_write_pending',
        args: { file_path: 'out.txt', content: 'hi' },
        isClientInitiated: false,
        prompt_id: 'prompt',
      },
    ];
    const mixedParts: Part[] = mixedCalls.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));

    const abortFirst = new AbortController();
    const pending = approvalTurn.execute(
      mixedCalls,
      mixedParts,
      'model',
      abortFirst.signal,
    );
    try {
      const requestId = await requested();
      const saved = await findHostedApprovalContinuation(session, 'prompt');
      expect(saved).toBeDefined();
      takenOver = true;
      await resolveHostedAction(
        session,
        new HostedApprovalWaiters(),
        requestId,
        answer('allow'),
      );
      await harness.resolveDurableWait();

      // Simulate the prior Harness having committed call 0's tool_result before crashing.
      const preCommitted = convertToFunctionResponse(
        'read_file',
        'call_ref_already_done',
        [{ text: 'pre-committed-chunk' }],
      );
      await commit('tool_result', preCommitted, 'model');

      broker.prepare.mockClear();
      broker.execute.mockClear();
      broker.execute.mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ text: 'written' }],
      });

      const resumedTurn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        undefined,
        undefined,
        {
          settings: { mode: 'default', timeoutMs: 60_000 },
          waiters,
        },
      );
      const resumedResponses = await resumedTurn.resumeSavedNativeBatch(
        saved!,
        saved!.plan.approvalOrdinal + 1,
        signal,
      );

      expect(resumedResponses[0].functionResponse?.response?.['output']).toBe(
        'pre-committed-chunk',
      );
      const committedForCall0 = (await session.sink.project())
        .filter((record) => record.type === 'tool_result')
        .flatMap((record) => record.message?.parts ?? [])
        .filter(
          (part) => part.functionResponse?.id === 'call_ref_already_done',
        );
      expect(committedForCall0).toHaveLength(1);
    } finally {
      takenOver = true;
      abortFirst.abort();
      await pending.catch(() => undefined);
    }
  });
});
