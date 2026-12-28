/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AcpBridge } from './AcpBridge.js';
import {
  CHANNEL_LOOP_UNAVAILABLE_NOTICE_PREFIX,
  SESSION_MCP_RUNTIME_ADD_METHOD,
} from './ChannelLoopTools.js';

type TestableAcpBridge = Pick<
  AcpBridge,
  'newSession' | 'loadSession' | 'discardSession' | 'prompt' | 'on' | 'emit'
> & {
  child: { killed: boolean; exitCode: number | null };
  connection: {
    extMethod: ReturnType<typeof vi.fn>;
    newSession?: ReturnType<typeof vi.fn>;
    resumeSession?: ReturnType<typeof vi.fn>;
    prompt?: ReturnType<typeof vi.fn>;
  };
  channelLoopMcpServer: unknown;
  channelLoopMcpBoundSessions: Set<string>;
  channelLoopMcpWarnedReasonBySession: Map<string, Set<string>>;
  pendingChannelLoopMcpNoticeBySession: Map<string, string>;
  channelLoopMcpBindings: Map<string, Promise<boolean>>;
  registerChannelLoopMcpServer(sessionId: string): Promise<boolean>;
};

describe('AcpBridge — channel_loop MCP bind & notices', () => {
  it('warns once per channel loop bind failure reason until a successful bind', async () => {
    const excluded = new Error(
      "server 'channel_loop' is in excludedMcpServers",
    );
    const extMethod = vi
      .fn()
      .mockRejectedValueOnce(excluded)
      .mockRejectedValueOnce(excluded)
      .mockRejectedValueOnce(new Error('runtime add timed out'))
      .mockRejectedValueOnce(excluded)
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(excluded);
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const prompt = vi.fn(async () => {
      await bridge.channelLoopMcpBindings.get('s-1');
      return { stopReason: 'end_turn' };
    });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession, prompt };
    bridge.channelLoopMcpServer = {};
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const warningLines = () =>
      stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.startsWith('[AcpBridge] Warning:'));

    try {
      await bridge.newSession('/tmp');
      expect(warningLines()).toEqual([
        expect.stringContaining(excluded.message),
      ]);

      await bridge.prompt('s-1', 'first');
      expect(extMethod).toHaveBeenCalledTimes(2);
      expect(warningLines()).toHaveLength(1);

      await bridge.prompt('s-1', 'second');
      expect(extMethod).toHaveBeenCalledTimes(3);
      expect(warningLines()).toHaveLength(2);
      expect(warningLines().at(-1)).toContain('runtime add timed out');

      await bridge.prompt('s-1', 'third');
      expect(extMethod).toHaveBeenCalledTimes(4);
      expect(warningLines()).toHaveLength(2);

      await bridge.prompt('s-1', 'bind succeeds');
      expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(true);
      expect(extMethod).toHaveBeenCalledTimes(5);
      expect(warningLines()).toHaveLength(2);

      // Simulate losing the binding while the same session remains open.
      expect(bridge.channelLoopMcpBoundSessions.delete('s-1')).toBe(true);
      await bridge.prompt('s-1', 'bind fails again');
      expect(extMethod).toHaveBeenCalledTimes(6);
      expect(warningLines()).toHaveLength(3);
      expect(warningLines().at(-1)).toContain(excluded.message);
    } finally {
      stderr.mockRestore();
    }
  });

  it.each([
    { label: 'stale failed bind', outcome: 'failure' },
    { label: 'stale successful bind', outcome: 'success' },
  ])('preserves the current bind state after a $label', async ({ outcome }) => {
    const pending: Array<{
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
    }> = [];
    let addCalls = 0;
    const extMethod = vi.fn((method: string) => {
      if (method !== SESSION_MCP_RUNTIME_ADD_METHOD) {
        return Promise.resolve({});
      }
      addCalls += 1;
      if (addCalls === 1) {
        return new Promise((resolve, reject) =>
          pending.push({ resolve, reject }),
        );
      }
      return outcome === 'success'
        ? Promise.reject(new Error('current failure'))
        : Promise.resolve({});
    });
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession };
    bridge.channelLoopMcpServer = {};

    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const warnings = () =>
      stderr.mock.calls.filter(([line]) =>
        String(line).startsWith('[AcpBridge] Warning:'),
      );
    try {
      const firstSession = bridge.newSession('/tmp');
      await vi.waitFor(() => expect(addCalls).toBe(1));

      await bridge.discardSession('s-1');
      await expect(bridge.newSession('/tmp')).resolves.toBe('s-1');
      const currentBound = outcome !== 'success';
      expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(currentBound);
      const currentReasons = [
        ...(bridge.channelLoopMcpWarnedReasonBySession.get('s-1') ?? []),
      ];
      const currentNotice =
        bridge.pendingChannelLoopMcpNoticeBySession.get('s-1');
      if (!currentBound) {
        expect(currentReasons).toEqual([
          expect.stringContaining('current failure'),
        ]);
        expect(currentNotice).toContain('current failure');
      }
      stderr.mockClear();
      extMethod.mockClear();

      if (outcome === 'success')
        pending[0]!.resolve({ replaced: false, toolCount: 3 });
      else pending[0]!.reject(new Error('connection closed'));
      await expect(firstSession).resolves.toBe('s-1');
      expect(extMethod).not.toHaveBeenCalled();
      expect(warnings()).toHaveLength(0);
      expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(currentBound);
      expect([
        ...(bridge.channelLoopMcpWarnedReasonBySession.get('s-1') ?? []),
      ]).toEqual(currentReasons);
      expect(bridge.pendingChannelLoopMcpNoticeBySession.get('s-1')).toBe(
        currentNotice,
      );

      extMethod.mockRejectedValueOnce(new Error('owning failure'));
      await expect(bridge.registerChannelLoopMcpServer('s-2')).resolves.toBe(
        false,
      );
      expect(warnings()).toEqual([[expect.stringContaining('owning failure')]]);
    } finally {
      stderr.mockRestore();
    }
  });

  it.each([
    'deliver',
    'plain RPC error',
    'defer',
    'cancelled',
    'retrying',
    'recover',
    'discard',
    'newSession',
    'loadSession',
  ] as const)('handles a pending bind turn notice: %s', async (scenario) => {
    const sessionId = 's-1';
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const reason =
      scenario === 'plain RPC error' ? 'excluded by policy' : 'excluded';
    const extMethod = vi
      .fn()
      .mockRejectedValue(
        scenario === 'plain RPC error'
          ? { code: -32099, message: reason }
          : new Error(reason),
      );
    const prompt = vi.fn(async () => {
      await bridge.channelLoopMcpBindings.get(sessionId);
      bridge.emit('textChunk', sessionId, 'Model text');
      return { stopReason: 'end_turn' };
    });
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod,
      prompt,
      newSession: vi.fn().mockResolvedValue({ sessionId }),
      resumeSession: vi.fn().mockResolvedValue({}),
    };
    bridge.channelLoopMcpServer = {};
    const notice = vi.fn();
    bridge.on('turnNotice', notice);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await bridge.newSession('/tmp');
      if (scenario === 'plain RPC error') {
        expect(stderr).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(reason),
        );
        expect(stderr.mock.calls[0]?.[0]).not.toContain('"code"');
      }
      if (scenario === 'recover' || scenario === 'discard') {
        extMethod.mockResolvedValue({});
        if (scenario === 'recover') {
          await expect(
            bridge.registerChannelLoopMcpServer(sessionId),
          ).resolves.toBe(true);
          bridge.channelLoopMcpBoundSessions.delete(sessionId);
        } else {
          await bridge.discardSession(sessionId);
        }
        bridge.channelLoopMcpServer = undefined;
        await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
          'Model text',
        );
        expect(notice).not.toHaveBeenCalled();
        return;
      }
      if (scenario === 'cancelled') {
        prompt.mockImplementationOnce(async () => {
          await bridge.channelLoopMcpBindings.get(sessionId);
          return { stopReason: 'cancelled' };
        });
        await expect(bridge.prompt(sessionId, 'cancel me')).resolves.toBe('');
        expect(notice).not.toHaveBeenCalled();
      }
      if (scenario === 'defer') {
        prompt.mockImplementationOnce(async () => {
          await bridge.channelLoopMcpBindings.get(sessionId);
          bridge.emit('turnNotice', sessionId, 'Existing notice');
          bridge.emit('textChunk', sessionId, 'Model text');
          return { stopReason: 'end_turn' };
        });
        await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
          'Existing notice\n\nModel text',
        );
        expect(notice.mock.calls).toEqual([[sessionId, 'Existing notice']]);
        notice.mockClear();
      }
      if (scenario === 'retrying') {
        let rejectRetry!: (error: Error) => void;
        extMethod.mockReturnValueOnce(
          new Promise<never>((_resolve, reject) => {
            rejectRetry = reject;
          }),
        );
        prompt.mockImplementationOnce(async () => {
          bridge.emit('textChunk', sessionId, 'Model text');
          return { stopReason: 'end_turn' };
        });
        await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
          'Model text',
        );
        expect(notice).not.toHaveBeenCalled();
        const binding = bridge.channelLoopMcpBindings.get(sessionId);
        rejectRetry(new Error('excluded'));
        await expect(binding).resolves.toBe(false);
      }
      const warning = `Warning: Channel loop tools are unavailable for this session (failed: ${reason}).`;
      const expectNoticeOnce = async () => {
        await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
          warning + '\n\nModel text',
        );
        expect(notice.mock.calls).toEqual([[sessionId, warning]]);
        await expect(bridge.prompt(sessionId, 'hello')).resolves.toBe(
          'Model text',
        );
        expect(notice).toHaveBeenCalledOnce();
      };
      await expectNoticeOnce();

      if (scenario === 'newSession' || scenario === 'loadSession') {
        // Reuse the ID without discarding it: discard also resets warning history.
        notice.mockClear();
        stderr.mockClear();
        if (scenario === 'newSession') {
          await bridge.newSession('/tmp');
        } else {
          await bridge.loadSession(sessionId, '/tmp');
        }
        await expectNoticeOnce();
        expect(stderr).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(reason),
        );
      }
    } finally {
      stderr.mockRestore();
    }
  });

  it.each(['skipped', 'failed'])(
    'sanitizes %s session binding reasons',
    async (outcome) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const reason = 'budget\n\u001b[31mforged';
      const extMethod =
        outcome === 'skipped'
          ? vi.fn().mockResolvedValue({ skipped: true, reason })
          : vi.fn().mockRejectedValue(new Error(reason + 'x'.repeat(600)));
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      }) as unknown as TestableAcpBridge;
      bridge.child = { killed: false, exitCode: null };
      bridge.connection = {
        extMethod,
        prompt: vi.fn(async () => {
          bridge.emit('textChunk', 's-1', 'Model text');
          return { stopReason: 'end_turn' };
        }),
      };
      const notice = vi.fn();
      bridge.on('turnNotice', notice);
      bridge.channelLoopMcpServer = {};

      try {
        await bridge.registerChannelLoopMcpServer('s-1');
        const reply = await bridge.prompt('s-1', 'hello');
        expect(notice).toHaveBeenCalledExactlyOnceWith(
          's-1',
          expect.any(String),
        );
        for (const text of [reply, notice.mock.calls[0]![1]]) {
          expect(text.startsWith(CHANNEL_LOOP_UNAVAILABLE_NOTICE_PREFIX)).toBe(
            true,
          );
          expect(text).toContain('budget\\n');
          expect(text).not.toContain('\u001b');
        }
        expect(stderr).toHaveBeenCalledOnce();
        const output = stderr.mock.calls.flat().join('');
        const prefix =
          '[AcpBridge] Warning: Channel loop MCP server binding for session s-1 ';
        expect(output.startsWith(prefix + outcome + ': budget\\n')).toBe(true);
        expect(
          Array.from(output.trimEnd().slice(prefix.length)).length,
        ).toBeLessThanOrEqual(512);
        expect(output).not.toContain('budget\n');
        expect(output.trimEnd()).not.toContain('\n');
        expect(output).not.toContain('\u001b');
      } finally {
        stderr.mockRestore();
      }
    },
  );
});
