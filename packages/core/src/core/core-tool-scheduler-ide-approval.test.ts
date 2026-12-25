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
import { Kind, ToolConfirmationOutcome } from '../tools/tools.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
  type ToolCall,
} from './coreToolScheduler.js';

vi.mock('../ide/ide-client.js', () => ({
  IdeClient: { getInstance: vi.fn() },
}));

const openDiff = vi.fn<IdeClient['openDiff']>();
type DiffResult = Awaited<ReturnType<IdeClient['openDiff']>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function makeScheduler(modToolCheck?: ModToolCheck) {
  const config = makeFakeConfig({
    approvalMode: ApprovalMode.DEFAULT,
    chatRecording: false,
    disableAllHooks: true,
    ideMode: true,
    inputFormat: InputFormat.STREAM_JSON,
    sdkMode: true,
    targetDir: '/tmp',
    cwd: '/tmp',
  });
  const execute = vi.fn(async (_params: Record<string, unknown>) => ({
    llmContent: 'ok',
    returnDisplay: 'ok',
  }));
  const confirm = vi.fn(async () => {});
  const tool = new MockTool({
    name: 'mock_edit',
    kind: Kind.Edit,
    execute,
    getDefaultPermission: async () => 'ask',
  });
  const build = tool.build.bind(tool);
  vi.spyOn(tool, 'build').mockImplementation((params) =>
    Object.assign(build(params), {
      getConfirmationDetails: async () => ({
        type: 'edit',
        title: 'Mock edit',
        fileName: 'mock.txt',
        filePath: '/tmp/mock.txt',
        fileDiff: '',
        originalContent: '',
        newContent: String(params['value']),
        onConfirm: confirm,
      }),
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
    vi.mocked(IdeClient.getInstance).mockResolvedValue({
      isDiffingEnabled: () => true,
      openDiff,
    } as unknown as IdeClient);
  });

  it('keeps an IDE response from scheduling a host replacement still under review', async () => {
    const diff = deferred<DiffResult>();
    openDiff.mockReturnValueOnce(diff.promise);
    const review = deferred<ModToolCheckResult>();
    const check = vi
      .fn<ModToolCheck>()
      .mockResolvedValueOnce({ decision: 'ask' })
      .mockReturnValueOnce(review.promise);
    const { schedule, current, ideTask, completed, execute } =
      makeScheduler(check);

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

  it.each(['accepted', 'rejected'] as const)(
    'ignores an older %s IDE response after the call ID is reused',
    async (status) => {
      const earlierDiff = deferred<DiffResult>();
      const currentDiff = deferred<DiffResult>();
      openDiff
        .mockReturnValueOnce(earlierDiff.promise)
        .mockReturnValueOnce(currentDiff.promise);
      const { schedule, current, ideTask, completed, execute } =
        makeScheduler();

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

      earlierDiff.resolve({ status, content: undefined });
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
