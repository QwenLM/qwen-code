/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import type { Content } from '@google/genai';
import type { AuthType, ContentGenerator } from './contentGenerator.js';
import type { Config } from '../config/config.js';
import { content, userText } from '../test-utils/model-fixtures.js';

export const WINDOW = 65_536;

export function makeSignedAnthropicHistory(
  turns: number,
  signatureCharsPerTurn: number,
): Content[] {
  const history: Content[] = [];
  for (let i = 0; i < turns; i++) {
    history.push(userText(`turn ${i}`));
    history.push(
      content(
        'model',
        {
          text: '',
          thought: true,
          thoughtSignature: `gAAAAAB${'x'.repeat(signatureCharsPerTurn)}`,
        },
        { text: `reply ${i}` },
      ),
    );
  }
  return history;
}

export function makeSignedResponsesHistory(
  turns: number,
  encryptedCharsPerTurn: number,
): Content[] {
  const history: Content[] = [];
  for (let i = 0; i < turns; i++) {
    history.push(userText(`turn ${i}`));
    history.push(
      content(
        'model',
        {
          text: '',
          thought: true,
          thoughtSignature: JSON.stringify({
            id: `rs_${i}`,
            encrypted_content: `gAAAAAB${'x'.repeat(encryptedCharsPerTurn)}`,
          }),
        },
        { text: `reply ${i}` },
      ),
    );
  }
  return history;
}

export function makeChatConfig(opts: {
  model: string;
  authType: AuthType;
  baseUrl?: string;
  contextWindowSize?: number;
  generateContentStream: ContentGenerator['generateContentStream'];
  generateText?: ReturnType<typeof vi.fn>;
}): {
  config: Config;
  generateText: ReturnType<typeof vi.fn>;
  setRoute: (route: {
    model: string;
    authType: AuthType;
    baseUrl?: string;
  }) => void;
} {
  let current = {
    model: opts.model,
    authType: opts.authType,
    baseUrl: opts.baseUrl ?? 'https://proxy.example.org',
    contextWindowSize: opts.contextWindowSize ?? WINDOW,
  };
  const generateText =
    opts.generateText ??
    vi.fn(async () => ({
      text: '<state_snapshot><overall_goal>summary</overall_goal></state_snapshot>',
      usage: { promptTokenCount: 1_000, candidatesTokenCount: 200 },
    }));

  const config = {
    getSessionId: () => 'thought-signature-budget-session',
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getDebugLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }),
    getContentGeneratorConfig: () => ({ ...current }),
    getModel: () => current.model,
    getCurrentAuthType: () => current.authType,
    getModelRouteIdentity: () =>
      `${current.authType}:${current.model}:${current.baseUrl}`,
    getModelFallbacks: () => [],
    isModelAvailabilityTrackingEnabled: () => false,
    getChatCompression: () => undefined,
    getAutoCompactThreshold: () => undefined,
    getAllConfiguredModels: () => [],
    getApprovalMode: () => 'default',
    getTargetDir: () => '/tmp/test-workspace',
    getProjectRoot: () => '/tmp/test-workspace',
    getCliVersion: () => '0.0.0-test',
    storage: { getProjectTempDir: () => '/tmp' },
    getContentGenerator: () =>
      ({
        generateContentStream: opts.generateContentStream,
      }) as unknown as ContentGenerator,
    getBaseLlmClient: () => ({ generateText }),
    getEffectiveInputModalities: () => ({ image: true }),
    getHookSystem: () => ({
      firePreCompactEvent: vi.fn().mockResolvedValue(undefined),
      firePostCompactEvent: vi.fn().mockResolvedValue(undefined),
    }),
    getToolRegistry: () => ({
      getTool: () => undefined,
      getAllToolNames: () => [],
    }),
    getClearContextOnIdle: () => ({
      toolResultsThresholdMinutes: 30,
      toolResultsNumToKeep: 1,
    }),
    getFileReadCache: () => ({
      clear: vi.fn(),
      markAllReadsEvictedFromHistory: vi.fn(),
    }),
    getRestoreAskUserQuestion: () => false,
    getExecutionEnvironment: () => ({ invalidateReadCache: vi.fn() }),
    getTruncateToolOutputThreshold: () => 1_000_000,
    getTruncateToolOutputLines: () => 1_000,
    getOutputFormat: () => 'text',
  } as unknown as Config;

  return {
    config,
    generateText,
    setRoute: (route) => {
      current = {
        ...current,
        ...route,
      };
    },
  };
}
