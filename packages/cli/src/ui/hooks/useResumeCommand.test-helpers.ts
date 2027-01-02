/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import type { SwapSlotClient } from '../../test-utils/mock-swap-slot-client.js';
import type { LoadedSettings } from '../../config/settings.js';

export const mockSettings = {
  merged: {
    ui: {
      history: {
        collapseOnResume: false,
      },
    },
  },
} as unknown as LoadedSettings;

/** Minimal Config mock shaped like the other failure tests in this file. */
export function makeSwapSlotConfig(llmClient: SwapSlotClient) {
  let currentSessionId = 'old-session-id';
  return {
    getSessionId: () => currentSessionId,
    getTargetDir: () => '/tmp',
    getLlmClient: () => llmClient,
    startNewSession: vi.fn((sessionId: string) => {
      currentSessionId = sessionId;
    }),
    dropSessionWatchTasks: vi.fn(),
    getGoalRuntimeReady: vi.fn().mockResolvedValue({}),
    getBackgroundTaskRegistry: () => ({
      hasRunningTasks: vi.fn().mockReturnValue(false),
      reset: vi.fn(),
    }),
    getBackgroundShellRegistry: () => ({
      getAll: vi.fn().mockReturnValue([]),
      hasRunningEntries: vi.fn().mockReturnValue(false),
      reset: vi.fn(),
    }),
    getMonitorRegistry: () => ({
      getRunning: vi.fn().mockReturnValue([]),
      reset: vi.fn(),
    }),
    getWorkflowRunRegistry: () => ({
      hasRunningEntries: vi.fn().mockReturnValue(false),
      list: vi.fn().mockReturnValue([]),
      listStartingRunIds: vi.fn().mockReturnValue([]),
      reset: vi.fn(),
      abortAll: vi.fn(),
    }),
    loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
    getChatRecordingService: () => ({ rebuildTurnBoundaries: vi.fn() }),
    getDebugLogger: () => ({
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    }),
  } as unknown as import('@qwen-code/qwen-code-core').Config;
}
