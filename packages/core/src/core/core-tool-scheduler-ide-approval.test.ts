/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import { IdeClient } from '../ide/ide-client.js';
import type { ModToolCheck, ModToolCheckResult } from '../mods/tool-events.js';
import { InputFormat } from '../output/types.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import {
  Kind,
  ToolConfirmationOutcome,
  type ToolCallConfirmationDetails,
} from '../tools/tools.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
  type ToolCall,
} from './coreToolScheduler.js';

vi.mock('../ide/ide-client.js', () => ({
  IdeClient: { getInstance: vi.fn() },
}));

const openDiff = vi.fn<IdeClient['openDiff']>();
const isDiffingEnabled = vi.fn<() => boolean>();
const supportsDiffRequestIds = vi.fn<() => boolean>();
type DiffResult = Awaited<ReturnType<IdeClient['openDiff']>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function makeScheduler({
  modToolCheck,
  ideOnly = false,
  terminal = false,
  ideMode = true,
  infoOnly = false,
  skipIdeDiff = false,
}: {
  modToolCheck?: ModToolCheck;
  ideOnly?: boolean;
  terminal?: boolean;
  ideMode?: boolean;
  infoOnly?: boolean;
  skipIdeDiff?: boolean;
} = {}) {
  const textInput = ideOnly || terminal;
  const config = makeFakeConfig({
    approvalMode: ApprovalMode.DEFAULT,
    chatRecording: false,
    disableAllHooks: true,
    ideMode,
    inputFormat: textInput ? InputFormat.TEXT : InputFormat.STREAM_JSON,
    sdkMode: !textInput,
    interactive: textInput,
    targetDir: '/tmp',
    cwd: '/tmp',
  });
  if (ideOnly) {
    config.getShouldAvoidPermissionPrompts = (channel?: 'ide-diff') =>
      channel !== 'ide-diff';
  }
  const execute = vi.fn(async (_params: Record<string, unknown>) => ({
    llmContent: 'ok',
    returnDisplay: 'ok',
  }));
  const confirm = vi.fn(async () => {});
  const tool = new MockTool({
    name: 'mock_edit',
    kind: infoOnly ? Kind.Other : Kind.Edit,
    execute,
    getDefaultPermission: async () => 'ask',
  });
  const build = tool.build.bind(tool);
  vi.spyOn(tool, 'build').mockImplementation((params) =>
    Object.assign(build(params), {
      getConfirmationDetails: async (): Promise<ToolCallConfirmationDetails> =>
        infoOnly
          ? {
              type: 'info',
              title: 'Mock prompt',
              prompt: 'Confirm',
              onConfirm: confirm,
            }
          : {
              type: 'edit',
              title: 'Mock edit',
              fileName: 'mock.txt',
              filePath: '/tmp/mock.txt',
              fileDiff: '',
              originalContent: '',
              newContent: String(params['value']),
              skipIdeDiff,
              onConfirm: confirm,
            },
    }),
  );
  const registry = new ToolRegistry(config);
  registry.registerTool(tool);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  const completed = vi.fn<(done: CompletedToolCall[]) => void>();
  let calls: ToolCall[] = [];
  const scheduler = new CoreToolScheduler({
    config,
    modToolCheck,
    onAllToolCallsComplete: async (done) => completed(done),
    onToolCallsUpdate: (update) => (calls = update),
    getPreferredEditor: () => undefined,
    onEditorClose: () => {},
  });
  const ideTask = vi.spyOn(
    scheduler as unknown as { openIdeDiffIfEnabled(): Promise<void> },
    'openIdeDiffIfEnabled',
  );
  const schedule = async (value: string) =>
    scheduler.schedule(
      {
        callId: 'mock-call',
        name: tool.name,
        args: { value },
        isClientInitiated: false,
        prompt_id: value,
      },
      new AbortController().signal,
    );
  return {
    schedule,
    ideTask,
    completed,
    confirm,
    execute,
    current: () => calls[0],
  };
}

describe('IDE approval for the current tool call', () => {
  beforeEach(() => {
    openDiff.mockReset();
    isDiffingEnabled.mockReturnValue(true);
    supportsDiffRequestIds.mockReturnValue(false);
    vi.mocked(IdeClient.getInstance).mockResolvedValue({
      isDiffingEnabled,
      openDiff,
      supportsDiffRequestIds,
    } as unknown as IdeClient);
  });

  it('runs a background edit only after the IDE accepts the current diff', async () => {
    const diff = deferred<DiffResult>();
    openDiff.mockReturnValueOnce(diff.promise);
    const { schedule, current, completed, confirm, execute } = makeScheduler({
      ideOnly: true,
    });

    await schedule('original');
    await vi.waitFor(() => expect(openDiff).toHaveBeenCalledOnce());
    expect(current().status).toBe('awaiting_approval');
    expect(confirm).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    diff.resolve({ status: 'accepted' });
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
    expect(execute).toHaveBeenCalledExactlyOnceWith({ value: 'original' });
  });

  it.each([
    ['IDE mode is disabled', { ideMode: false }, true],
    ['the IDE has no diff receiver', {}, false],
    ['the request needs a non-edit prompt', { infoOnly: true }, true],
    ['the edit requires a terminal-only prompt', { skipIdeDiff: true }, true],
  ] as const)(
    'denies an IDE-only request when %s',
    async (_, options, connected) => {
      isDiffingEnabled.mockReturnValue(connected);
      const { schedule, completed, confirm, execute } = makeScheduler({
        ...options,
        ideOnly: true,
      });

      await schedule('unavailable');
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(completed.mock.calls[0][0][0]).toMatchObject({
        status: 'error',
        response: { executionStatus: 'not_started' },
      });
      expect(openDiff).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each(['rejected', 'connection lost'] as const)(
    'finishes an IDE-only edit without running it when the diff is %s',
    async (outcome) => {
      const diff = deferred<DiffResult>();
      openDiff.mockReturnValueOnce(diff.promise);
      const { schedule, completed, execute } = makeScheduler({ ideOnly: true });

      await schedule('edit');
      await vi.waitFor(() => expect(openDiff).toHaveBeenCalledOnce());
      expect(completed).not.toHaveBeenCalled();
      if (outcome === 'rejected')
        diff.resolve({ status: 'rejected', content: undefined });
      else diff.reject(new Error('IDE connection ended'));

      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(completed.mock.calls[0][0][0]).toMatchObject({
        status: outcome === 'rejected' ? 'cancelled' : 'error',
        response: { executionStatus: 'not_started' },
      });
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it('keeps an IDE response from scheduling a host replacement still under review', async () => {
    const diff = deferred<DiffResult>();
    openDiff.mockReturnValueOnce(diff.promise);
    const review = deferred<ModToolCheckResult>();
    const check = vi
      .fn<ModToolCheck>()
      .mockResolvedValueOnce({ decision: 'ask' })
      .mockReturnValueOnce(review.promise);
    const { schedule, current, ideTask, completed, execute } = makeScheduler({
      modToolCheck: check,
    });

    await schedule('original');
    await vi.waitFor(() => expect(openDiff).toHaveBeenCalledOnce());
    const waiting = current();
    if (waiting.status !== 'awaiting_approval') {
      throw new Error('Expected the initial call to await approval');
    }
    const hostReply = waiting.confirmationDetails.onConfirm(
      ToolConfirmationOutcome.ProceedOnce,
      { updatedInput: { value: 'replacement' } },
    );
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));

    diff.resolve({ status: 'accepted' });
    await ideTask.mock.results[0].value;
    expect(execute).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
    expect(current().status).toBe('awaiting_approval');

    review.resolve({ decision: 'allow' });
    await hostReply;
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
    expect(execute.mock.calls).toEqual([[{ value: 'replacement' }]]);
  });

  it.each([
    ToolConfirmationOutcome.Cancel,
    ToolConfirmationOutcome.ProceedOnce,
  ])(
    'ends the IDE diff wait when the host responds with %s',
    async (outcome) => {
      supportsDiffRequestIds.mockReturnValue(true);
      const diff = deferred<DiffResult>();
      openDiff.mockReturnValueOnce(diff.promise);
      const { schedule, current, completed, ideTask, execute } = makeScheduler({
        terminal: true,
      });
      await schedule('edit');
      await vi.waitFor(() => expect(openDiff).toHaveBeenCalledOnce());
      const signal = openDiff.mock.calls[0][2]?.signal;
      expect(signal?.aborted).toBe(false);
      const waiting = current();
      if (waiting.status !== 'awaiting_approval') {
        throw new Error('Expected the edit to await approval');
      }

      await waiting.confirmationDetails.onConfirm(outcome);
      expect(signal?.aborted).toBe(true);
      diff.reject(new Error('IDE diff request was cancelled.'));
      await ideTask.mock.results[0].value;
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(execute).toHaveBeenCalledTimes(
        outcome === ToolConfirmationOutcome.ProceedOnce ? 1 : 0,
      );
    },
  );

  it.each(['accepted', 'rejected', 'unavailable'] as const)(
    'ignores an older %s IDE outcome after the call ID is reused',
    async (status) => {
      const earlierDiff = deferred<DiffResult>();
      const currentDiff = deferred<DiffResult>();
      openDiff
        .mockReturnValueOnce(earlierDiff.promise)
        .mockReturnValueOnce(currentDiff.promise);
      const { schedule, current, ideTask, completed, execute } = makeScheduler({
        ideOnly: status === 'unavailable',
      });

      await schedule('earlier');
      await vi.waitFor(() => expect(openDiff).toHaveBeenCalledOnce());
      const earlier = current();
      if (earlier.status !== 'awaiting_approval') {
        throw new Error('Expected the earlier call to await approval');
      }
      await earlier.confirmationDetails.onConfirm(
        ToolConfirmationOutcome.Cancel,
      );
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      await schedule('current');
      await vi.waitFor(() => expect(openDiff).toHaveBeenCalledTimes(2));
      const waiting = current();

      if (status === 'unavailable') {
        earlierDiff.reject(new Error('Earlier IDE diff is unavailable'));
      } else {
        earlierDiff.resolve({ status, content: undefined });
      }
      await ideTask.mock.results[0].value;
      expect(current()).toBe(waiting);
      expect(current().status).toBe('awaiting_approval');
      expect(completed).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();

      currentDiff.resolve({ status: 'accepted' });
      await ideTask.mock.results[1].value;
      await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(2));
      expect(execute.mock.calls).toEqual([[{ value: 'current' }]]);
    },
  );

  it('keeps the original input when its IDE approval is already in progress', async () => {
    const { schedule, current, ideTask, completed, confirm, execute } =
      makeScheduler();
    const approval = deferred<void>();
    confirm.mockReturnValueOnce(approval.promise);
    openDiff.mockResolvedValueOnce({ status: 'accepted' });
    await schedule('original');
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    const waiting = current();
    if (waiting.status !== 'awaiting_approval') {
      throw new Error('Expected the current call to await approval');
    }

    await waiting.confirmationDetails.onConfirm(
      ToolConfirmationOutcome.ProceedOnce,
      { updatedInput: { value: 'replacement' } },
    );
    expect(current()).toBe(waiting);
    expect(execute).not.toHaveBeenCalled();

    approval.resolve();
    await ideTask.mock.results[0].value;
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
    expect(execute.mock.calls).toEqual([[{ value: 'original' }]]);
  });
});
