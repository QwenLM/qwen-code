/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import type { AnyDeclarativeTool } from '../tools/tools.js';
import type { ToolCallRequestInfo } from './turn.js';
import { Kind } from '../tools/tools.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { ToolDisplayNames, ToolNames } from '../tools/tool-names.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { WriteFileTool } from '../tools/write-file.js';
import { CoreToolScheduler } from './coreToolScheduler.js';
import type { ToolCall } from './coreToolScheduler.js';

const RETRY_LOOP_STOP_DIRECTIVE = 'RETRY LOOP DETECTED';
const STRICT_TOOL = 'strictStringTool';
const URL_REQUIRED_PARAMS = {
  type: 'object',
  properties: { url: { type: 'string' } },
  required: ['url'],
};

function firstBatch(callback: Mock): ToolCall[] {
  return callback.mock.calls[0][0] as ToolCall[];
}

function lastBatch(callback: Mock): ToolCall[] {
  return callback.mock.calls.at(-1)?.[0] as ToolCall[];
}

function expectStatus<S extends ToolCall['status']>(
  call: ToolCall | undefined,
  status: S,
): asserts call is Extract<ToolCall, { status: S }> {
  expect(call?.status).toBe(status);
  if (call?.status !== status) throw new Error(`expected a ${status} call`);
}

function toolRequest(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  prompt_id: string,
): ToolCallRequestInfo {
  return { callId, name, args, isClientInitiated: false, prompt_id };
}

function scheduleBatch(
  scheduler: CoreToolScheduler,
  ...requests: ToolCallRequestInfo[]
): Promise<void> {
  return scheduler.schedule(requests, new AbortController().signal);
}

function toolMap<T extends AnyDeclarativeTool>(...tools: T[]): Map<string, T> {
  return new Map(tools.map((tool) => [tool.name, tool]));
}

function createSchedulerForLegacyToolTests({
  toolsByName,
  approvalMode = ApprovalMode.YOLO,
}: {
  toolsByName: Map<string, AnyDeclarativeTool>;
  approvalMode?: ApprovalMode;
}) {
  const toolSearch = new MockTool({ name: ToolNames.TOOL_SEARCH });
  const lookup = (name: string) => toolsByName.get(name);
  const registry = {
    getTool: (name: string) =>
      lookup(name) ?? (name === ToolNames.TOOL_SEARCH ? toolSearch : undefined),
    ensureTool: async (name: string) => lookup(name),
    getToolByName: lookup,
    getToolByDisplayName: (name: string) =>
      [...toolsByName.values()].find((tool) => tool.displayName === name),
    getTools: () => [...toolsByName.values()],
    getAllTools: () => [...toolsByName.values()],
    getAllToolNames: () => [...toolsByName.keys()],
    getFunctionDeclarations: () => [],
    isDeferredAndHidden: () => false,
    tools: toolsByName,
  } as unknown as ToolRegistry;
  const config = makeFakeConfig({
    approvalMode,
    disableAllHooks: true,
    interactive: true,
    truncateToolOutputThreshold: 100,
    truncateToolOutputLines: 10,
  });
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  // These tests never initialize a model client or execute model requests.
  Object.assign(config, { getLlmClient: () => null });
  const onAllToolCallsComplete = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    getPreferredEditor: () => 'vscode',
    onEditorClose: vi.fn(),
    onAllToolCallsComplete,
  });
  return { scheduler, onAllToolCallsComplete };
}

function createTruncationTestScheduler(tool: AnyDeclarativeTool) {
  return createSchedulerForLegacyToolTests({
    toolsByName: toolMap(tool),
    approvalMode: ApprovalMode.AUTO_EDIT,
  });
}

async function completeBridgeCall(
  scheduler: CoreToolScheduler,
  onAllToolCallsComplete: Mock,
  callId: string,
  target: string,
  promptId: string,
): Promise<ToolCall> {
  onAllToolCallsComplete.mockClear();
  await scheduleBatch(
    scheduler,
    toolRequest(
      callId,
      ToolNames.TOOL_CALL,
      { name: target, arguments: {} },
      promptId,
    ),
  );
  await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
  return firstBatch(onAllToolCallsComplete)[0];
}

function writeFileTool() {
  return new WriteFileTool({
    getProjectRoot: () => '/tmp',
    getTargetDir: () => '/tmp',
    getFileSystemService: () => ({
      readTextFile: vi.fn(),
      writeTextFile: vi.fn(),
    }),
    getDefaultFileEncoding: () => undefined,
    setApprovalMode: vi.fn(),
  } as unknown as Config);
}

function createStrictTool(
  name = STRICT_TOOL,
  displayName = 'StrictStringTool',
  description = 'A tool that requires a string value param.',
) {
  return new MockTool({
    name,
    displayName,
    description,
    params: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
  });
}

function createRetryScheduler(tools: AnyDeclarativeTool[]) {
  const { scheduler, onAllToolCallsComplete } =
    createSchedulerForLegacyToolTests({ toolsByName: toolMap(...tools) });
  return async (...requests: ToolCallRequestInfo[]) => {
    onAllToolCallsComplete.mockClear();
    await scheduleBatch(scheduler, ...requests);
    await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
    const calls = lastBatch(onAllToolCallsComplete);
    for (const call of [...calls].reverse()) {
      if (call.status !== 'error') continue;
      for (const part of call.response.responseParts) {
        const response = part.functionResponse?.response as
          | { error?: string }
          | undefined;
        if (response?.error) return response.error;
      }
    }
    return undefined;
  };
}

function createSchedulerWithTool() {
  return createRetryScheduler([createStrictTool()]);
}

function makeRequest(
  callId: string,
  name: string,
  args: Record<string, unknown>,
) {
  return toolRequest(callId, name, args, `prompt-${callId}`);
}

function invalid(callId: string) {
  return makeRequest(callId, STRICT_TOOL, { value: {} });
}

function expectErrorWithoutDirective(msg: string | undefined): void {
  expect(msg).toBeDefined();
  expect(msg).not.toContain(RETRY_LOOP_STOP_DIRECTIVE);
}

describe('CoreToolScheduler bridge retry identity', () => {
  it('keeps per-target retry buckets for bridge envelopes rejected before resolution (#13073)', async () => {
    // Three envelopes aimed at three different visible tools each fail with
    // "already visible / not deferred". Keyed on the resolved target they stay
    // in separate buckets, so the third target's FIRST failure must not carry
    // the directive; the wrapper-name fallback used to share one bucket.
    const { scheduler, onAllToolCallsComplete } =
      createSchedulerForLegacyToolTests({
        toolsByName: toolMap(
          new MockTool({ name: ToolNames.TOOL_CALL }),
          new MockTool({ name: 'visibleToolA' }),
          new MockTool({ name: 'visibleToolB' }),
          new MockTool({ name: 'visibleToolC' }),
        ),
      });

    const first = await completeBridgeCall(
      scheduler,
      onAllToolCallsComplete,
      'bt-1',
      'visibleToolA',
      'p-bt',
    );
    const second = await completeBridgeCall(
      scheduler,
      onAllToolCallsComplete,
      'bt-2',
      'visibleToolB',
      'p-bt',
    );
    const third = await completeBridgeCall(
      scheduler,
      onAllToolCallsComplete,
      'bt-3',
      'visibleToolC',
      'p-bt',
    );

    for (const completed of [first, second, third]) {
      expectStatus(completed, 'error');
      expect(completed.response.errorType).toBe(
        ToolErrorType.INVALID_TOOL_PARAMS,
      );
      expect(completed.response.error?.message).not.toContain(
        'RETRY LOOP DETECTED',
      );
    }
  });

  it('keeps a bridge target counter alive across batches (#13073)', async () => {
    // The envelope request keeps the wrapper name while its counter is keyed
    // on the resolved target, so the batch-start prune must count the target
    // as present — otherwise the counter is deleted at the top of every batch
    // and a repeated refusal to the same target never reaches the threshold.
    const { scheduler, onAllToolCallsComplete } =
      createSchedulerForLegacyToolTests({
        toolsByName: toolMap(
          new MockTool({ name: ToolNames.TOOL_CALL }),
          new MockTool({ name: 'visibleToolA' }),
        ),
      });

    const first = await completeBridgeCall(
      scheduler,
      onAllToolCallsComplete,
      'bt-a1',
      'visibleToolA',
      'p-bt',
    );
    const second = await completeBridgeCall(
      scheduler,
      onAllToolCallsComplete,
      'bt-a2',
      'visibleToolA',
      'p-bt',
    );
    const third = await completeBridgeCall(
      scheduler,
      onAllToolCallsComplete,
      'bt-a3',
      'visibleToolA',
      'p-bt',
    );

    for (const completed of [first, second]) {
      expectStatus(completed, 'error');
      expect(completed.response.error?.message).not.toContain(
        'RETRY LOOP DETECTED',
      );
    }
    expectStatus(third, 'error');
    expect(third.response.error?.message).toContain('RETRY LOOP DETECTED');
  });

  it('gives bridge refusals their own counter and directive (#13073)', async () => {
    // A refusal (the bridge could not resolve the envelope) and the target's
    // own argument-schema failure are different causes: the refusal's
    // remedy is "call the tool directly", so it must not share the
    // validation counter nor carry the schema-recheck directive.
    const { scheduler, onAllToolCallsComplete } =
      createSchedulerForLegacyToolTests({
        toolsByName: toolMap(
          new MockTool({ name: ToolNames.TOOL_CALL }),
          new MockTool({ name: 'visibleToolA' }),
        ),
      });

    const first = await completeBridgeCall(
      scheduler,
      onAllToolCallsComplete,
      'ref-1',
      'visibleToolA',
      'p-ref',
    );
    const second = await completeBridgeCall(
      scheduler,
      onAllToolCallsComplete,
      'ref-2',
      'visibleToolA',
      'p-ref',
    );
    const third = await completeBridgeCall(
      scheduler,
      onAllToolCallsComplete,
      'ref-3',
      'visibleToolA',
      'p-ref',
    );

    for (const completed of [first, second]) {
      expectStatus(completed, 'error');
      expect(completed.response.error?.message).not.toContain(
        'RETRY LOOP DETECTED',
      );
    }
    expectStatus(third, 'error');
    expect(third.response.error?.message).toContain('RETRY LOOP DETECTED');
    expect(third.response.error?.message).toContain(
      'Follow the remedy stated in the refusal above',
    );
  });

  it("keeps an ambiguity refusal out of a registered tool's counter (#13073)", async () => {
    // The registry holds `foo` and `Foo`; an envelope naming `FOO` is
    // ambiguous by case. That refusal names neither tool's schema, so it
    // must not share the real `foo` tool's validation counter.
    // NOTE: the two envelope calls naming `foo` below are refusals too —
    // `foo` is visible, so the bridge refuses them ("call it directly") and
    // keys them `foo:bridge-refusal`. They exercise the class separation
    // (refusal vs validation), not foo's validation counter; the direct
    // validation failure at the end is what owns that counter.
    const { scheduler, onAllToolCallsComplete } =
      createSchedulerForLegacyToolTests({
        toolsByName: toolMap(
          new MockTool({ name: ToolNames.TOOL_CALL }),
          new MockTool({ name: 'foo' }),
          new MockTool({ name: 'Foo' }),
        ),
      });

    const refusal = await completeBridgeCall(
      scheduler,
      onAllToolCallsComplete,
      'amb-1',
      'FOO',
      'p-amb',
    );
    expectStatus(refusal, 'error');
    expect(refusal.response.error?.message).toContain('matches more than one');

    // Two envelope calls naming `foo`: refused as already-visible (class
    // `bridge-refusal`), so they must not trip any loop directive either.
    for (const id of ['foo-1', 'foo-2']) {
      const completed = await completeBridgeCall(
        scheduler,
        onAllToolCallsComplete,
        id,
        'foo',
        'p-foo',
      );
      expectStatus(completed, 'error');
      expect(completed.response.error?.message).not.toContain(
        'RETRY LOOP DETECTED',
      );
    }
  });

  it('keeps the joined ambiguity counter alive across a successful Foo call (#13073)', async () => {
    // The ambiguity refusal's counter key is the joined candidate set
    // ("Foo,foo"), so clearing the real `Foo` tool's own counters (a
    // successful Foo call) must not reset the refusal count. Keying the
    // refusal on one candidate ("Foo") would let that clear delete the
    // count and the refusal would never reach the threshold. The success
    // rides in the SAME batch as the second refusal so the batch-start
    // prune sees the refusal's target before the clear runs.
    const { scheduler, onAllToolCallsComplete } =
      createSchedulerForLegacyToolTests({
        toolsByName: toolMap(
          new MockTool({ name: ToolNames.TOOL_CALL }),
          new MockTool({ name: 'foo', params: URL_REQUIRED_PARAMS }),
          new MockTool({ name: 'Foo', params: URL_REQUIRED_PARAMS }),
        ),
      });

    const ambiguityRefusal = async (callId: string) => {
      const completed = await completeBridgeCall(
        scheduler,
        onAllToolCallsComplete,
        callId,
        'FOO',
        'p-amb',
      );
      expectStatus(completed, 'error');
      expect(completed.response.error?.message).toContain(
        'matches more than one',
      );
      return completed;
    };

    await ambiguityRefusal('amb-1');

    // Mixed batch: the refusal (count 2) + a successful direct `Foo` call
    // whose success-clear wipes Foo's own counters — the joined refusal key
    // survives it ("Foo,foo" is not Foo's bucket).
    onAllToolCallsComplete.mockClear();
    await scheduler.schedule(
      [
        toolRequest(
          'amb-2-envelope',
          ToolNames.TOOL_CALL,
          { name: 'FOO', arguments: {} },
          'p-amb-mixed',
        ),
        toolRequest(
          'foo-success',
          'Foo',
          { url: 'https://example.com' },
          'p-amb-mixed',
        ),
      ],
      new AbortController().signal,
    );
    await vi.waitFor(() => {
      expect(onAllToolCallsComplete).toHaveBeenCalled();
    });
    const mixed = firstBatch(onAllToolCallsComplete);
    const mixedRefusal = mixed.find(
      (call) => call.request.name === ToolNames.TOOL_CALL,
    );
    const mixedSuccess = mixed.find((call) => call.request.name === 'Foo');
    expectStatus(mixedRefusal, 'error');
    expect(mixedRefusal.response.error?.message).toContain(
      'matches more than one',
    );
    expect(mixedRefusal.response.error?.message).not.toContain(
      'RETRY LOOP DETECTED',
    );
    expectStatus(mixedSuccess, 'success');

    // The count survived the clear: the very next refusal is the third.
    const third = await ambiguityRefusal('amb-3');
    expectStatus(third, 'error');
    expect(third.response.error?.message).toContain('RETRY LOOP DETECTED');
  });

  it("keeps envelope refusals out of the target's validation counter (#13073)", async () => {
    // Two already-visible refusals for `foo` + one real validation failure:
    // the cause classes are separate, so the validation failure is the FIRST
    // strike and must not carry the stop directive. Collapsing
    // `bridge-refusal` back into `validation` would put foo at the threshold
    // here and tell the model to stop retrying over refusals that never
    // touched foo's schema.
    const { scheduler, onAllToolCallsComplete } =
      createSchedulerForLegacyToolTests({
        toolsByName: toolMap(
          new MockTool({ name: ToolNames.TOOL_CALL }),
          new MockTool({ name: 'foo', params: URL_REQUIRED_PARAMS }),
        ),
      });

    for (const callId of ['vis-1', 'vis-2']) {
      const completed = await completeBridgeCall(
        scheduler,
        onAllToolCallsComplete,
        callId,
        'foo',
        'p-vis',
      );
      expectStatus(completed, 'error');
      expect(completed.response.error?.message).toContain(
        'Call it directly instead of using tool_call',
      );
      expect(completed.response.error?.message).not.toContain(
        'RETRY LOOP DETECTED',
      );
    }

    onAllToolCallsComplete.mockClear();
    await scheduler.schedule(
      toolRequest('foo-direct', 'foo', {}, 'prompt-foo-direct'),
      new AbortController().signal,
    );
    const direct = firstBatch(onAllToolCallsComplete)[0];
    expectStatus(direct, 'error');
    expect(direct.response.error?.message).toContain(
      "must have required property 'url'",
    );
    expect(direct.response.error?.message).not.toContain('RETRY LOOP DETECTED');
  });

  it('clears the canonical retry counter when an aliased call succeeds (#13073)', async () => {
    // `FindFiles` is a legacy alias of `Glob`: failures keyed under the
    // canonical name must be cleared by a success arriving through the alias
    // spelling too. Clearing by the raw request name would leave the count
    // alive and fire the directive on the first failure after a success.
    // (The map carries both spellings because the harness registry looks up
    // by exact name; production resolves the alias through
    // `canonicalToolName` before the lookup.)
    const glob = new MockTool({
      name: ToolDisplayNames.GLOB,
      params: URL_REQUIRED_PARAMS,
    });
    const { scheduler, onAllToolCallsComplete } =
      createSchedulerForLegacyToolTests({
        toolsByName: toolMap(
          new MockTool({ name: ToolNames.TOOL_CALL }),
          glob,
        ).set('FindFiles', glob),
      });

    const fail = async (callId: string) => {
      onAllToolCallsComplete.mockClear();
      await scheduler.schedule(
        toolRequest(callId, 'FindFiles', {}, 'prompt-alias-fail'),
        new AbortController().signal,
      );
      const completed = firstBatch(onAllToolCallsComplete)[0];
      expectStatus(completed, 'error');
      return completed;
    };
    const succeed = async (callId: string) => {
      onAllToolCallsComplete.mockClear();
      await scheduler.schedule(
        toolRequest(
          callId,
          'FindFiles',
          { url: 'https://example.com' },
          'prompt-alias-ok',
        ),
        new AbortController().signal,
      );
      const completed = firstBatch(onAllToolCallsComplete)[0];
      expectStatus(completed, 'success');
    };

    await fail('alias-1');
    await fail('alias-2');
    await succeed('alias-3');
    const after = await fail('alias-4');
    expect(after.response.error?.message).not.toContain('RETRY LOOP DETECTED');
  });
});

describe('CoreToolScheduler retry causes and truncation', () => {
  it('keeps the cause-matched guidance on the threshold turn without an Error prefix', async () => {
    const readTool = new MockTool({
      name: 'mockReadThresholdGuidance',
      kind: Kind.Read,
      params: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    });
    const { scheduler, onAllToolCallsComplete } =
      createTruncationTestScheduler(readTool);

    const messages: string[] = [];
    for (const callId of ['1', '2', '3']) {
      await scheduler.schedule(
        [
          {
            callId,
            name: 'mockReadThresholdGuidance',
            args: {},
            isClientInitiated: false,
            prompt_id: `prompt-id-${callId}`,
            hadIncompleteArguments: true,
          },
        ],
        new AbortController().signal,
      );
      await vi.waitFor(() => {
        expect(onAllToolCallsComplete).toHaveBeenCalled();
      });
      const completedCalls = onAllToolCallsComplete.mock
        .calls[0][0] as ToolCall[];
      expectStatus(completedCalls[0], 'error');
      messages.push(completedCalls[0].response.error?.message ?? '');
      onAllToolCallsComplete.mockClear();
    }

    expect(messages[0]).not.toContain('RETRY LOOP DETECTED');
    expect(messages[1]).not.toContain('RETRY LOOP DETECTED');
    expect(messages[2]).toContain('RETRY LOOP DETECTED');
    // The guidance survives the threshold turn (the counter exists for this
    // cause; dropping its remedy would blame the tool's schema) ...
    expect(messages[2]).toContain('malformed generation');
    // ... and the message interpolates the error TEXT, not the Error object:
    // a stringified Error would prefix "Error: " and double the diagnostic
    // marker on the one turn meant to give clean guidance.
    expect(messages[2].startsWith('Error: ')).toBe(false);
    expect(messages[2]).toContain("required property 'path'");
  });

  it('does not resurrect a mid-batch restarted count (#13073)', async () => {
    const writeFileConfig = {
      getProjectRoot: () => '/tmp',
      getTargetDir: () => '/tmp',
      getFileSystemService: () => ({
        readTextFile: vi.fn(),
        writeTextFile: vi.fn(),
      }),
      getDefaultFileEncoding: () => undefined,
      setApprovalMode: vi.fn(),
    } as unknown as Config;
    const { scheduler, onAllToolCallsComplete } = createTruncationTestScheduler(
      new WriteFileTool(writeFileConfig),
    );

    const sendOne = async (request: ToolCallRequestInfo) => {
      await scheduler.schedule([request], new AbortController().signal);
      await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
      const call = lastBatch(onAllToolCallsComplete)?.[0];
      onAllToolCallsComplete.mockClear();
      return call;
    };

    // Pre-load write_file:validation to 2 over two batches.
    for (const id of ['p1', 'p2']) {
      const call = await sendOne(
        toolRequest(
          id,
          WriteFileTool.Name,
          { file_path: 'rel.txt' },
          `prompt-${id}`,
        ),
      );
      expectStatus(call, 'error');
      expect(call.response.error?.message).not.toContain('RETRY LOOP DETECTED');
    }

    // One batch: invalid params, a truncated write (different cause — resets
    // the validation count), then invalid params again. The last call must
    // start fresh rather than resurrect the restarted count.
    onAllToolCallsComplete.mockClear();
    await scheduler.schedule(
      [
        toolRequest(
          'm1',
          WriteFileTool.Name,
          { file_path: 'rel.txt' },
          'prompt-m1',
        ),
        {
          ...toolRequest(
            'm2',
            WriteFileTool.Name,
            { file_path: '/tmp/m2.txt', content: 'p' },
            'prompt-m2',
          ),
          wasOutputTruncated: true,
        },
        toolRequest('m3', WriteFileTool.Name, {}, 'prompt-m3'),
      ],
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
    const batch = onAllToolCallsComplete.mock.calls[0][0] as ToolCall[];
    const last = batch[batch.length - 1];
    expectStatus(last, 'error');
    expect(last.response.error?.message).not.toContain('RETRY LOOP DETECTED');
  });

  it('keeps truncation and incomplete-args in separate buckets (#13073)', async () => {
    const writeFileConfig = {
      getProjectRoot: () => '/tmp',
      getTargetDir: () => '/tmp',
      getFileSystemService: () => ({
        readTextFile: vi.fn(),
        writeTextFile: vi.fn(),
      }),
      getDefaultFileEncoding: () => undefined,
      setApprovalMode: vi.fn(),
    } as unknown as Config;
    const { scheduler, onAllToolCallsComplete } = createTruncationTestScheduler(
      new WriteFileTool(writeFileConfig),
    );

    const sendKind = async (callId: string, truncated: boolean) => {
      await scheduler.schedule(
        [
          {
            ...toolRequest(
              callId,
              WriteFileTool.Name,
              { file_path: '/tmp/x.txt', content: truncated ? 'p' : undefined },
              `prompt-${callId}`,
            ),
            ...(truncated ? { wasOutputTruncated: true } : {}),
            ...(truncated ? {} : { hadIncompleteArguments: true }),
          },
        ],
        new AbortController().signal,
      );
      await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
      const call = lastBatch(onAllToolCallsComplete)?.[0];
      expectStatus(call, 'error');
      onAllToolCallsComplete.mockClear();
      return call.response.error?.message ?? '';
    };

    // Three consecutive truncations reach the truncation bucket's threshold
    // and deliver the truncation wording...
    expect(await sendKind('t1', true)).not.toContain('RETRY LOOP DETECTED');
    expect(await sendKind('t2', true)).not.toContain('RETRY LOOP DETECTED');
    const t3 = await sendKind('t3', true);
    expect(t3).toContain('RETRY LOOP DETECTED');
    expect(t3).toContain('content is too large');
    // ...and an incomplete-args rejection is its own cause: it starts fresh
    // (never inherits the truncation count) and carries the incomplete
    // wording, not the truncation one (#12982's misdiagnosis guard).
    const i1 = await sendKind('i1', false);
    expect(i1).not.toContain('RETRY LOOP DETECTED');
    expect(i1).toContain('incomplete content');
    expect(i1).not.toContain('content is too large');
  });

  it('restarts a spent truncation counter when a different cause records (#13073)', async () => {
    const { scheduler, onAllToolCallsComplete } =
      createTruncationTestScheduler(writeFileTool());

    const sendTruncated = async (callId: string, filePath: string) => {
      await scheduleBatch(scheduler, {
        ...toolRequest(
          callId,
          WriteFileTool.Name,
          {
            file_path: filePath,
            content: 'partial',
          },
          `prompt-${callId}`,
        ),
        wasOutputTruncated: true,
      });
      await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
      const call = lastBatch(onAllToolCallsComplete)?.[0];
      expectStatus(call, 'error');
      onAllToolCallsComplete.mockClear();
      return call.response.error?.message ?? '';
    };

    // Three truncated writes reach the threshold and deliver the directive.
    expect(await sendTruncated('t1', '/tmp/a.txt')).not.toContain(
      'RETRY LOOP DETECTED',
    );
    expect(await sendTruncated('t2', '/tmp/a.txt')).not.toContain(
      'RETRY LOOP DETECTED',
    );
    expect(await sendTruncated('t3', '/tmp/a.txt')).toContain(
      'RETRY LOOP DETECTED',
    );

    // A validation-class failure (different cause) restarts the count: the
    // next FIRST truncation of unrelated content must not re-fire the spent
    // directive — the model is doing exactly what the directive asked.
    await scheduleBatch(
      scheduler,
      toolRequest(
        'v1',
        WriteFileTool.Name,
        { file_path: '/tmp/b.txt' },
        'prompt-v1',
      ),
    );
    await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
    expectStatus(lastBatch(onAllToolCallsComplete)?.[0], 'error');
    onAllToolCallsComplete.mockClear();

    expect(await sendTruncated('t4', '/tmp/c.txt')).not.toContain(
      'RETRY LOOP DETECTED',
    );
  });
});

describe('CoreToolScheduler validation retry identity', () => {
  it('accumulates differently-worded validation failures across batches (#13073)', async () => {
    // The #12970 shape: each failure words the message differently, same root
    // cause. Per-message keying restarts on every wording change (A, B, A
    // never reaches 3); cause-class keying accumulates. Keep the second
    // wording — identical messages would pass on the old keying too.
    const send = createSchedulerWithTool();
    expectErrorWithoutDirective(await send(invalid('c1')));
    expectErrorWithoutDirective(await send(makeRequest('c2', STRICT_TOOL, {})));
    const fired = await send(invalid('c3'));
    expect(fired).toContain(RETRY_LOOP_STOP_DIRECTIVE);
    // Cause-class accumulation deliberately spans distinct wordings, so the
    // directive must not still claim the failures share "the same error".
    expect(fired).not.toContain('with the same error');
  });

  it('counts an alias-mixed direct-call loop toward one counter (#13073)', async () => {
    // `search_file_content` is a legacy alias of `grep_search`; the scheduler
    // resolves both through canonicalToolName, so the retry counter must key
    // on the canonical name or the loop never reaches the threshold.
    const send = createRetryScheduler([
      createStrictTool(
        'grep_search',
        'GrepSearch',
        'A grep-ish tool requiring a string value param.',
      ),
    ]);

    for (let i = 1; i <= 6; i++) {
      const msg = await send(
        makeRequest(
          `alias-${i}`,
          i % 2 === 0 ? 'grep_search' : 'search_file_content',
          { value: {} },
        ),
      );
      // Both spellings land in one counter, so the third failure trips the
      // threshold. Under the raw-name keying the two spellings kept separate
      // buckets and the directive did not fire until the fifth call.
      if (i < 3) expect(msg).not.toContain(RETRY_LOOP_STOP_DIRECTIVE);
      else expect(msg).toContain(RETRY_LOOP_STOP_DIRECTIVE);
    }
  });
});
