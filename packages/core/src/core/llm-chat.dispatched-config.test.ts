/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { modelChunk } from '../test-utils/model-fixtures.js';
import { FirstTurnYieldGate } from '../utils/first-turn-yield-gate.js';
import { LlmChat } from './llm-chat.js';
import { markRequestDispatched } from './loggingContentGenerator/request-dispatch.js';

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

describe('LlmChat fast-start dispatch & flush barrier', () => {
  const gates: FirstTurnYieldGate[] = [];
  afterEach(() => {
    for (const g of gates.splice(0)) g.dispose();
    vi.restoreAllMocks();
  });

  it('avoids pre-fetch structuredClone, releases FirstTurnYieldGate at t4, and flushes deferred recording before first chunk', async () => {
    const gate = new FirstTurnYieldGate();
    gates.push(gate);
    gate.arm();
    const events: string[] = [];
    let deferredWrite = true;
    const flush = vi.fn(async () => {
      events.push('flush');
      deferredWrite = false;
    });
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');

    const generateContentStream = vi.fn(async () => {
      // Pre-fetch dispatch must not deep-clone dispatchedConfig (which holds tools).
      const clonedDispatchedConfig = cloneSpy.mock.calls.some(
        ([arg]) => typeof arg === 'object' && arg !== null && 'tools' in arg,
      );
      expect(clonedDispatchedConfig).toBe(false);
      expect(gate.getState()).toBe('armed');
      markRequestDispatched();
      expect(gate.getState()).toBe('released');
      events.push('dispatched');
      return (async function* () {
        yield modelChunk([{ text: 'hello' }], 'STOP');
      })();
    });

    const recordingService = {
      hasDeferredInitialWrite: () => deferredWrite,
      flush,
      recordAssistantTurn: () => {
        events.push('recordAssistantTurn');
      },
      recordThought: () => {},
    };
    const config = {
      getSessionId: () => 'llm-chat-fast-start',
      getTelemetryLogPromptsEnabled: () => false,
      getUsageStatisticsEnabled: () => false,
      getDebugMode: () => false,
      getContentGeneratorConfig: () => ({
        authType: 'gemini',
        model: 'test-model',
      }),
      getModel: () => 'test-model',
      getModelRouteIdentity: () => 'test-model@test',
      setModel: () => {},
      getProjectRoot: () => '/tmp/llm-chat-fast-start',
      getTargetDir: () => '/tmp/llm-chat-fast-start',
      getCliVersion: () => '1.0.0',
      storage: { getProjectTempDir: () => '/tmp/llm-chat-fast-start' },
      getToolRegistry: () => ({ getTool: () => undefined }),
      getContentGenerator: () => ({ generateContentStream }),
      getEffectiveInputModalities: () => ({ image: true }),
      getBaseLlmClient: () => undefined,
      getModelFallbacks: () => [],
      getChatCompression: () => undefined,
      getClearContextOnIdle: () => ({
        toolResultsThresholdMinutes: 30,
        toolResultsNumToKeep: 1,
      }),
      getAutoCompactThreshold: () => undefined,
      getHookSystem: () => undefined,
      getDebugLogger: () => ({
        debug: () => {},
        warn: () => {},
        info: () => {},
      }),
      getApprovalMode: () => 'default',
      takePendingManualPlanExitNotice: () => undefined,
      restorePendingManualPlanExitNotice: () => {},
      getFileReadCache: () => ({
        clear: () => {},
        markAllReadsEvictedFromHistory: () => {},
      }),
      getRestoreAskUserQuestion: () => false,
      getFirstTurnYieldGate: () => gate,
      getChatRecordingService: () => recordingService,
    } as unknown as Config;

    const chat = new LlmChat(
      config,
      {
        systemInstruction: 'sys',
        tools: [{ functionDeclarations: [{ name: 't1' }] }],
      },
      [],
      recordingService as never,
    );
    cloneSpy.mockClear();
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'hi' },
      'prompt-1',
    );
    for await (const ev of stream) {
      if (ev.type === 'chunk') events.push('chunk');
    }

    expect(flush).toHaveBeenCalledOnce();
    expect(events.indexOf('dispatched')).toBeLessThan(events.indexOf('flush'));
    expect(events.indexOf('flush')).toBeLessThan(events.indexOf('chunk'));

    // Public reader still returns an isolated clone of dispatchedConfig.
    cloneSpy.mockClear();
    const snap = chat.getDispatchedGenerationConfig();
    expect(snap?.systemInstruction).toBe('sys');
    expect(
      cloneSpy.mock.calls.some(
        ([arg]) => typeof arg === 'object' && arg !== null && 'tools' in arg,
      ),
    ).toBe(true);
  });
});
