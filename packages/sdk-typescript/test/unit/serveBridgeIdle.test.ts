/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type { PromptResult } from '../../src/daemon/types.js';
import { agentTools } from '../../src/daemon-mcp/serve-bridge/tools/agent.js';
import {
  createPromptCollector,
  startSessionCleanup,
} from '../../src/daemon-mcp/serve-bridge/sse.js';
import type {
  BridgeState,
  SessionEventStream,
} from '../../src/daemon-mcp/serve-bridge/types.js';

const MINUTE = 60_000;

function setup(client: Partial<DaemonClient> = {}) {
  const stream: SessionEventStream = {
    sessionId: 'session',
    abortCtrl: new AbortController(),
    activeCollector: null,
    lastActivityMs: Date.now(),
  };
  const state: BridgeState = {
    client: client as DaemonClient,
    daemonUrl: 'http://daemon',
    token: undefined,
    defaultSessionId: 'session',
    workspaceCwd: undefined,
    eventStreams: new Map([['session', stream]]),
    allowGlobalScope: false,
  };
  return { stream, state };
}

describe('serve bridge idle cleanup', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips the active stream and cleans up an idle sibling', async () => {
    vi.useFakeTimers();
    const { stream, state } = setup();
    const collector = createPromptCollector();
    stream.activeCollector = collector;
    const idle = setup().stream;
    idle.sessionId = 'idle';
    state.eventStreams.set('idle', idle);
    const stop = startSessionCleanup(state);
    try {
      await vi.advanceTimersByTimeAsync(35 * MINUTE);
      expect(stream.abortCtrl.signal.aborted).toBe(false);
      expect(idle.abortCtrl.signal.aborted).toBe(true);
      expect(state.eventStreams.has('idle')).toBe(false);
      expect(state.defaultSessionId).toBe('session');
      expect(collector.interrupted).toBeUndefined();
      expect(state.eventStreams.get('session')).toBe(stream);
    } finally {
      stop();
    }
  });

  it('still removes an idle stream after the existing TTL', async () => {
    vi.useFakeTimers();
    const { stream, state } = setup();
    const stop = startSessionCleanup(state);
    try {
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      expect(state.eventStreams.get('session')).toBe(stream);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(stream.abortCtrl.signal.aborted).toBe(true);
      expect(state.eventStreams.size).toBe(0);
      expect(state.defaultSessionId).toBeUndefined();
    } finally {
      stop();
    }
  });

  it('starts a fresh idle window when a quiet prompt finishes', async () => {
    vi.useFakeTimers();
    let finish!: (result: PromptResult) => void;
    const response = new Promise<PromptResult>((resolve) => {
      finish = resolve;
    });
    const { stream, state } = setup({ prompt: vi.fn(() => response) });
    const prompt = agentTools(state).find((entry) => entry.name === 'prompt')!;
    const stop = startSessionCleanup(state);
    try {
      const pending = prompt.handler({ prompt: 'slow tool' }, undefined);
      await vi.advanceTimersByTimeAsync(70 * MINUTE);
      expect(state.eventStreams.get('session')).toBe(stream);
      stream.activeCollector!.texts.push('completed-result');
      stream.activeCollector!.resolve();
      finish({ stopReason: 'end_turn' });
      const result = await pending;
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        stop_reason: 'end_turn',
        response: 'completed-result',
      });
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(state.eventStreams.get('session')).toBe(stream);
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      expect(state.eventStreams.size).toBe(0);
    } finally {
      stop();
    }
  });

  it('restarts the idle window after a rejected prompt', async () => {
    vi.useFakeTimers();
    const { stream, state } = setup({
      prompt: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 70 * MINUTE));
        throw new Error('prompt failed');
      }),
    });
    const prompt = agentTools(state).find((entry) => entry.name === 'prompt')!;
    const stop = startSessionCleanup(state);
    try {
      const pending = prompt.handler({ prompt: 'slow tool' }, undefined);
      await vi.advanceTimersByTimeAsync(70 * MINUTE);
      expect((await pending).isError).toBe(true);
      expect(stream.activeCollector).toBeNull();
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      expect(state.eventStreams.get('session')).toBe(stream);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(state.eventStreams.size).toBe(0);
    } finally {
      stop();
    }
  });
});
