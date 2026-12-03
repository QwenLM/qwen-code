/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Readable } from 'node:stream';
import { BRAND_FIXED_ENV_PREFIX, parseSdkInputBlock } from '@qwen-code/core';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SDKMessage, SDKResultMessage } from '@qwen-code/core';
import {
  HeadlessSession,
  type HeadlessSessionParams,
} from './headlessSession.js';
import type { ThreadHost } from '../thread-manager/thread-session/contract/hostContext.js';

function createSession() {
  const result = { type: 'result', subtype: 'success' } as SDKResultMessage;
  const manager = {
    requireSession: () => ({ signal: new AbortController().signal }),
    submitMessage: vi.fn(async (..._args: unknown[]) =>
      session['resolveTurn'](result),
    ),
  };
  const session = new HeadlessSession({
    settings: { merged: {} },
    cliArgs: { outputFormat: 'json' },
    threadManager: manager,
    workspaceRoot: '/workspace',
  } as unknown as HeadlessSessionParams);
  session['openedSessionId'] = 'test-session';
  session['host'] = {} as ThreadHost;
  return { session, manager, result };
}

describe('headless stream-json user content', () => {
  const image = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
  };

  it.each(
    [
      [image],
      [{ type: 'text', text: 'first' }, image, { type: 'text', text: 'last' }],
      [
        {
          type: 'image',
          source: { type: 'url', url: 'https://example.com/a.png' },
        },
      ],
    ].map((content) => ({ content })),
  )(
    'passes structured content intact to ThreadManager: %j',
    async ({ content: blocks }) => {
      const { session, manager, result } = createSession();
      const parsed = session['tryParseUserPrompt']({
        message: { content: blocks.map(block => parseSdkInputBlock(block)) },
      });
      await expect(session['submitTurn'](parsed!)).resolves.toBe(result);
      expect(manager.submitMessage.mock.calls[0]?.[2]).toMatchObject({
        type: 'user',
        message: { role: 'user', content: blocks.map(block => parseSdkInputBlock(block)) },
      });
    },
  );

  it('keeps plain prompts and legacy string entries working', async () => {
    const { session, manager } = createSession();
    await session['submitTurn']('hello');
    expect(manager.submitMessage.mock.calls[0]?.[2]).toMatchObject({
      message: { content: [{ type: 'text', text: 'hello' }] },
    });
    expect(session['tryParseUserPrompt']({ message: { content: 'hello' } })).toBe(
      'hello',
    );
    expect(
      session['tryParseUserPrompt']({ message: { content: ['hello', image] } }),
    ).toEqual([{ type: 'text', text: 'hello' }, parseSdkInputBlock(image)]);
  });

  it.each(
    [
      [null],
      [{ type: 'text', text: 1 }],
    ].map((content) => ({ content })),
  )('rejects invalid or empty content: %j', ({ content }) => {
    const { session } = createSession();
    expect(() =>
      session['tryParseUserPrompt']({ message: { content } }),
    ).toThrow();
  });
});

describe('headless background wind-down policy', () => {
  function printSession(
    cliArgs: { inputFormat?: string; outputFormat: string },
    result: SDKMessage,
    waitForPrintTasks: () => Promise<void>,
  ) {
    const emit = (message: SDKMessage) =>
      session.createThreadHost().events.emit({ kind: 'threadMessage', message });
    const manager = {
      requireSession: () => ({ signal: new AbortController().signal, waitForPrintTasks }),
      submitMessage: async () => emit(result),
    };
    const session = new HeadlessSession({
      settings: { merged: {} },
      cliArgs,
      threadManager: manager,
      workspaceRoot: '/workspace',
    } as unknown as HeadlessSessionParams);
    session['openedSessionId'] = 'test-session';
    session.createThreadHost();
    vi.spyOn(session as unknown as { composeTextInput(): string }, 'composeTextInput')
      .mockReturnValue('delegate');
    vi.spyOn(session as unknown as { initializeSession(): Promise<void> }, 'initializeSession')
      .mockResolvedValue(undefined);
    return { session, emit };
  }

  it.each(['text', 'stream-json'] as const)('emits the parent result before waiting for agents at the end of %s input', async (inputFormat) => {
    let finishAgent!: () => void;
    const waiting = new Promise<void>((resolve) => { finishAgent = resolve; });
    const waitForPrintTasks = vi.fn(() => waiting);
    const result = { type: 'result', subtype: 'success', result: 'dispatched' } as SDKMessage;
    const { session, emit } = printSession({ inputFormat, outputFormat: 'stream-json' }, result, waitForPrintTasks);
    const write = vi.spyOn(session['streamJsonOutput']!, 'writeMessage').mockImplementation(() => {});
    const exitCode = process.exitCode;
    const input = Readable.from([JSON.stringify({
      type: 'user', message: { role: 'user', content: 'delegate' },
    }) + '\n']);
    const stdin = vi.spyOn(process, 'stdin', 'get')
      .mockReturnValue(input as typeof process.stdin);
    try {
      let finished = false;
      const turn = (inputFormat === 'text'
        ? session['runTextTurn']()
        : session['runStreamJsonInput']()).then(() => { finished = true; });
      await vi.waitFor(() => expect(waitForPrintTasks).toHaveBeenCalledOnce());
      expect(write.mock.calls).toEqual([[result]]);
      expect(finished).toBe(false);
      const failure = {
        type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['follow-up failed'],
      } as SDKMessage;
      emit(failure);
      emit(result);
      finishAgent();
      await turn;
      expect(write.mock.calls).toEqual([[result], [failure], [result]]);
      expect(process.exitCode).toBe(1);
    } finally {
      stdin.mockRestore();
      finishAgent();
      process.exitCode = exitCode;
    }
  });

  it.each([
    ['text', false], ['text', true], ['json', false], ['json', true],
  ] as const)('renders follow-up results for %s output with initial failure %s', async (outputFormat, failed) => {
    const launched = (failed
      ? { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['request failed'] }
      : { type: 'result', subtype: 'success', result: 'LAUNCHED' }) as SDKMessage;
    const final = { type: 'result', subtype: 'success', result: 'FINAL' } as SDKMessage;
    const { session, emit } = printSession({ outputFormat }, launched, async () => {
      expect(render.mock.calls).toEqual(outputFormat === 'json' ? [] : [[launched]]);
      emit(final);
    });
    const render = vi.spyOn(session as unknown as { renderResult(message: SDKMessage): void }, 'renderResult')
      .mockImplementation(() => {});
    await session['runTextTurn']();
    expect(render.mock.calls).toEqual(outputFormat === 'json' ? [[failed ? launched : final]] : [[launched], [final]]);
  });

  const envName = `${BRAND_FIXED_ENV_PREFIX.replace(/_$/, '')}CLI_PRINT_BG_WAIT_CEILING_MS`;

  beforeEach(() => vi.stubEnv(envName, undefined));
  afterEach(() => vi.unstubAllEnvs());

  it('keeps the default hard bound for tasks collected during retirement', () => {
    const { session } = createSession();
    expect(session['backgroundWindDownPolicy']()).toEqual({
      waitCeilingMs: 600_000,
      boundMs: 10_000,
    });
  });

  it.each([
    ['30000', 30_000],
    ['0', 0],
  ])('honors explicit wait %s without a hard bound', (raw, expected) => {
    vi.stubEnv(envName, raw);
    const { session } = createSession();
    expect(session['backgroundWindDownPolicy']()).toEqual({
      waitCeilingMs: expected,
    });
  });
});
