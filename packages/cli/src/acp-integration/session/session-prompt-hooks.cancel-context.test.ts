/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockLlmClient,
  mockChatRecordingService,
  mockClient,
  mockToolRegistry,
  pinLegacyLoop,
  session,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

const CONTEXT = 'P02A_PRE';
const CONTEXT_TEXT = `${CONTEXT} ${'c'.repeat(400)}`;

/**
 * A turn cancelled once the scheduler has handed its results to the agent
 * loop, so the results carry PreToolUse context the ACP batch must drop by
 * finalizing them again.
 */
describe('Session: turn cancelled after the tool scheduler finished', () => {
  setupSessionTests();

  let root: string;
  let dir: string;
  let bytesWritten: number;
  let byteChanges: number[];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-tool-results-'));
    dir = path.join(root, 'tool-results');
    bytesWritten = 0;
    byteChanges = [];
    Object.assign(mockConfig.storage, { getToolResultsDir: () => dir });
    mockConfig.getToolResultBytesWritten = vi
      .fn()
      .mockImplementation(() => bytesWritten);
    mockConfig.trackToolResultBytes = vi
      .fn()
      .mockImplementation((bytes: number) => {
        bytesWritten += bytes;
        byteChanges.push(bytes);
      });
    mockChat.addHistory = vi.fn();
  });

  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  /**
   * Runs one read_file call per entry of `outputs` (keyed by path, in order),
   * with PreToolUse context on the paths in `withContext`. The turn is
   * cancelled when the agent loop receives the scheduler's results, after the
   * scheduler appended the context and persisted what its budget cut, so only
   * the batch's own second finalization can undo either. A path in `toolFiles`
   * names a file the tool persisted itself. On the legacy loop, which has no
   * scheduler pass, the turn is cancelled as the first finalization reserves
   * bytes for the file it writes.
   */
  async function runCancelled(
    outputs: Record<string, string>,
    withContext: string[],
    budget: number,
    { toolFiles = {}, legacy = false } = {} as {
      toolFiles?: Record<string, string>;
      legacy?: boolean;
    },
  ) {
    if (legacy) pinLegacyLoop();
    mockConfig.getToolOutputBatchBudget = vi.fn().mockReturnValue(budget);
    mockConfig.getTruncateToolOutputThreshold = vi.fn().mockReturnValue(25_000);
    mockConfig.getMessageBus = vi.fn().mockReturnValue({
      request: vi
        .fn()
        .mockImplementation(
          async (request: {
            eventName: string;
            input?: { tool_input?: { path?: string } };
          }) => ({
            success: true,
            output:
              request.eventName === 'PreToolUse' &&
              withContext.includes(request.input?.tool_input?.path ?? '')
                ? {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      additionalContext: CONTEXT_TEXT,
                    },
                  }
                : {},
          }),
        ),
    });
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    mockToolRegistry.getTool.mockReturnValue({
      name: 'read_file',
      kind: core.Kind.Read,
      build: vi.fn().mockImplementation((params: { path: string }) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        execute: vi.fn().mockResolvedValue({
          llmContent: outputs[params.path],
          returnDisplay: 'done',
          ...(toolFiles[params.path] && {
            persistedOutputFiles: [toolFiles[params.path]],
          }),
        }),
      })),
    });
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            functionCalls: Object.keys(outputs).map((p, index) => ({
              id: `call-${index}`,
              name: 'read_file',
              args: { path: p },
            })),
          },
        },
      ]),
    );
    let cancel: Promise<void> | undefined;
    if (legacy) {
      const track = mockConfig.trackToolResultBytes;
      mockConfig.trackToolResultBytes = vi
        .fn()
        .mockImplementation((bytes: number) => {
          track(bytes);
          if (bytes > 0) cancel ??= session.cancelPendingPrompt();
        });
    } else {
      mockLlmClient.recordCompletedToolCall.mockImplementation(() => {
        cancel ??= session.cancelPendingPrompt();
      });
    }

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'read the files' }],
    });
    await cancel;

    expect(cancel).toBeDefined();
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    expect(
      JSON.stringify(mockChatRecordingService.recordToolResult.mock.calls),
    ).not.toContain(CONTEXT);
    expect(
      JSON.stringify(vi.mocked(mockChat.addHistory).mock.calls),
    ).not.toContain(CONTEXT);
    return {
      recorded: (callId: string) => {
        const [parts, result] =
          mockChatRecordingService.recordToolResult.mock.calls.find(
            ([, recorded]) => recorded.callId === callId,
          )!;
        return { text: JSON.stringify(parts), result };
      },
      files: (directory = dir) =>
        fs.readdir(directory).catch(() => [] as string[]),
      emitted: (callId: string) =>
        vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.map(([{ update }]) => update)
          .filter(
            (update) =>
              update.sessionUpdate === 'tool_call_update' &&
              update.toolCallId === callId &&
              update.status === 'completed',
          ),
    };
  }

  it('replaces the persisted file that held the context, charging the byte budget once', async () => {
    const { recorded, files } = await runCancelled(
      { '/tmp/a.txt': 'x'.repeat(5_000) },
      ['/tmp/a.txt'],
      1_000,
    );

    const { text, result } = recorded('call-0');
    expect(result.persistedOutputFiles).toEqual([path.join(dir, 'call-0.txt')]);
    expect(text).toContain(result.persistedOutputFiles![0]);
    expect(await files()).toEqual(['call-0.txt']);
    expect(await fs.readFile(result.persistedOutputFiles![0], 'utf8')).toBe(
      'x'.repeat(5_000),
    );
    // The scheduler's file with the context is charged, released, and replaced.
    expect(byteChanges).toEqual([
      expect.toSatisfy((bytes: number) => bytes > 5_000),
      -byteChanges[0],
      5_000,
    ]);
    expect(bytesWritten).toBe(5_000);
  });

  it('leaves no file behind when the result fits the budget without the context', async () => {
    const { recorded, files } = await runCancelled(
      { '/tmp/a.txt': 'x'.repeat(900) },
      ['/tmp/a.txt'],
      1_000,
    );

    const { text, result } = recorded('call-0');
    expect(text).toContain('x'.repeat(900));
    expect(result.persistedOutputFiles ?? []).toEqual([]);
    expect(await files()).toEqual([]);
    expect(byteChanges).toEqual([
      expect.toSatisfy((bytes: number) => bytes > 900),
      -byteChanges[0],
    ]);
    expect(bytesWritten).toBe(0);
  });

  it('replaces the file in an execution environment output directory without a fallback copy', async () => {
    const outputDirectory = path.join(root, 'out');
    mockConfig.getExecutionEnvironment = vi
      .fn()
      .mockReturnValue({ outputDirectory });
    const { recorded, files } = await runCancelled(
      { '/tmp/a.txt': 'x'.repeat(5_000) },
      ['/tmp/a.txt'],
      1_000,
    );

    const { result } = recorded('call-0');
    expect(result.persistedOutputFiles).toEqual([
      path.join(outputDirectory, 'call-0.txt'),
    ]);
    expect(await files(outputDirectory)).toEqual(['call-0.txt']);
    expect(await fs.readFile(result.persistedOutputFiles![0], 'utf8')).toBe(
      'x'.repeat(5_000),
    );
    expect(await files()).toEqual([]);
    expect(bytesWritten).toBe(5_000);
  });

  it('gives a sibling its full text back when only the context made the budget cut it', async () => {
    const { recorded, files } = await runCancelled(
      { '/tmp/a.txt': 'a'.repeat(900), '/tmp/b.txt': 'b'.repeat(100) },
      ['/tmp/b.txt'],
      1_000,
    );

    // The scheduler cut both calls to make room for the second call's context.
    expect(byteChanges.some((bytes) => bytes > 0)).toBe(true);
    expect(recorded('call-0').text).toContain('a'.repeat(900));
    expect(recorded('call-0').result.persistedOutputFiles ?? []).toEqual([]);
    expect(recorded('call-1').text).toContain('b'.repeat(100));
    expect(await files()).toEqual([]);
    expect(bytesWritten).toBe(0);
    // Every call's result is kept, in order, for the cancelled turn's history.
    const history = JSON.stringify(vi.mocked(mockChat.addHistory).mock.calls);
    expect(history.indexOf('"id":"call-0"')).toBeGreaterThan(-1);
    expect(history.indexOf('"id":"call-1"')).toBeGreaterThan(
      history.indexOf('"id":"call-0"'),
    );
    expect(history).toContain('a'.repeat(900));
    expect(history).toContain('b'.repeat(100));
  });

  describe('a file the tool persisted itself', () => {
    let toolFile: string;

    beforeEach(async () => {
      toolFile = path.join(dir, 'tool-output.txt');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(toolFile, 'x'.repeat(5_000));
    });

    it('survives while the output is still over the budget without the context', async () => {
      const { recorded, files } = await runCancelled(
        { '/tmp/a.txt': 'x'.repeat(5_000) },
        ['/tmp/a.txt'],
        1_000,
        { toolFiles: { '/tmp/a.txt': toolFile } },
      );

      const { text, result } = recorded('call-0');
      expect(result.persistedOutputFiles).toEqual([toolFile]);
      expect(text).toContain(toolFile);
      expect(await files()).toEqual(['tool-output.txt']);
      expect(await fs.readFile(toolFile, 'utf8')).toBe('x'.repeat(5_000));
      expect(byteChanges).toEqual([]);
    });

    it('is still recorded once the output fits without the context', async () => {
      const { recorded, files } = await runCancelled(
        { '/tmp/a.txt': 'x'.repeat(900) },
        ['/tmp/a.txt'],
        1_000,
        { toolFiles: { '/tmp/a.txt': toolFile } },
      );

      const { text, result } = recorded('call-0');
      expect(text).toContain('x'.repeat(900));
      expect(result.persistedOutputFiles).toEqual([toolFile]);
      expect(await files()).toEqual(['tool-output.txt']);
      expect(byteChanges).toEqual([]);
    });
  });

  it('never names a file it removed in a result the client was sent', async () => {
    const { files, emitted } = await runCancelled(
      { '/tmp/a.txt': 'x'.repeat(900) },
      ['/tmp/a.txt'],
      1_000,
    );

    // The scheduler wrote call-0.txt for the batch budget after the client was
    // sent the result, which carries the whole output, so there is nothing to
    // correct once the cancelled turn's second finalization deletes it.
    expect(byteChanges.some((bytes) => bytes > 0)).toBe(true);
    expect(await files()).toEqual([]);
    const sent = emitted('call-0').map((update) => JSON.stringify(update));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('x'.repeat(900));
    expect(sent[0]).not.toContain('call-0.txt');
  });

  describe('on the legacy loop', () => {
    it('replaces the persisted file that held the context, charging the byte budget once', async () => {
      const { recorded, files } = await runCancelled(
        { '/tmp/a.txt': 'x'.repeat(5_000) },
        ['/tmp/a.txt'],
        1_000,
        { legacy: true },
      );

      const { text, result } = recorded('call-0');
      expect(result.persistedOutputFiles).toEqual([
        path.join(dir, 'call-0.txt'),
      ]);
      expect(text).toContain(result.persistedOutputFiles![0]);
      expect(await files()).toEqual(['call-0.txt']);
      expect(await fs.readFile(result.persistedOutputFiles![0], 'utf8')).toBe(
        'x'.repeat(5_000),
      );
      expect(byteChanges).toEqual([
        expect.toSatisfy((bytes: number) => bytes > 5_000),
        -byteChanges[0],
        5_000,
      ]);
      expect(bytesWritten).toBe(5_000);
    });

    it('leaves no file behind when the result fits the budget without the context', async () => {
      const { recorded, files } = await runCancelled(
        { '/tmp/a.txt': 'x'.repeat(900) },
        ['/tmp/a.txt'],
        1_000,
        { legacy: true },
      );

      expect(recorded('call-0').text).toContain('x'.repeat(900));
      expect(await files()).toEqual([]);
      expect(bytesWritten).toBe(0);
    });
  });
});
