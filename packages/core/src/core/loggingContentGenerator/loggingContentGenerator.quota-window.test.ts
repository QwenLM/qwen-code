/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import type { Config } from '../../config/config.js';
import type { ContentGenerator } from '../contentGenerator.js';
import { AuthType } from '../contentGenerator.js';
import { LoggingContentGenerator } from './index.js';
import * as usageErrorLedger from '../../services/usage-error-ledger.js';
import { collect, userText } from '../../test-utils/model-fixtures.js';

const quotaMocks = vi.hoisted(() => ({
  recordQuotaWindowSignalsFromErrorBestEffort: vi.fn(),
}));

vi.mock('../../services/quota-window-tracker.js', () => ({
  recordQuotaWindowSignalsFromErrorBestEffort:
    quotaMocks.recordQuotaWindowSignalsFromErrorBestEffort,
}));

function makeConfig(): Config {
  const configContent = {
    authType: 'openai',
    enableOpenAILogging: false,
    sessionId: 'quota-test-session',
  };
  return {
    getContentGeneratorConfig: () => configContent,
    getAuthType: () => configContent.authType,
    getWorkingDir: () => process.cwd(),
    getTelemetryIncludeSensitiveSpanAttributes: () => false,
    getTelemetryLogPromptsEnabled: () => false,
    getTelemetrySensitiveSpanAttributeMaxLength: () => 1024,
    getChatRecordingService: () => undefined,
    notifyRequestLifecycle: vi.fn(),
    getSessionId: () => configContent.sessionId,
    getTelemetryUserId: () => undefined,
    getUserMemory: () => '',
    getAutoMemoryPrompt: () => '',
    getAutoCompactThreshold: () => undefined,
    getToolRegistry: () => ({ getTool: () => undefined }),
    getSkillManager: () => null,
    getUsageStatisticsEnabled: () => true,
    getTelemetryEnabled: () => false,
    getDebugMode: () => false,
  } as unknown as Config;
}

const request = {
  model: 'gpt-4',
  contents: [userText('hello')],
} as unknown as GenerateContentParameters;

function makeRateLimitError(): Error {
  return Object.assign(new Error('rate limit exceeded'), {
    status: 429,
    headers: { 'retry-after': '30' },
  });
}

describe('LoggingContentGenerator quota window recording', () => {
  beforeEach(() => {
    quotaMocks.recordQuotaWindowSignalsFromErrorBestEffort.mockClear();
    vi.spyOn(
      usageErrorLedger,
      'recordApiErrorFromEventBestEffort',
    ).mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('records quota window signals when generateContent fails with 429', async () => {
    const error = makeRateLimitError();
    const config = makeConfig();
    const wrapped = {
      generateContent: vi.fn(async () => {
        throw error;
      }),
      generateContentStream: vi.fn(),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;
    const generator = new LoggingContentGenerator(wrapped, config, {
      model: 'gpt-4',
      authType: AuthType.USE_OPENAI,
    });

    await expect(generator.generateContent(request, 'prompt-1')).rejects.toBe(
      error,
    );
    expect(
      quotaMocks.recordQuotaWindowSignalsFromErrorBestEffort,
    ).toHaveBeenCalledTimes(1);
    expect(
      quotaMocks.recordQuotaWindowSignalsFromErrorBestEffort,
    ).toHaveBeenCalledWith(config, error, {
      provider: 'openai',
      model: 'gpt-4',
      failureReason: 'rate_limited',
    });
  });

  it('records quota window signals when generateContentStream fails with 429', async () => {
    const error = makeRateLimitError();
    const config = makeConfig();
    const wrapped = {
      generateContent: vi.fn(),
      generateContentStream: vi.fn(async () => {
        throw error;
      }),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;
    const generator = new LoggingContentGenerator(wrapped, config, {
      model: 'gpt-4',
      authType: AuthType.USE_OPENAI,
    });

    await expect(
      (async () =>
        collect(await generator.generateContentStream(request, 'prompt-2')))(),
    ).rejects.toBe(error);
    expect(
      quotaMocks.recordQuotaWindowSignalsFromErrorBestEffort,
    ).toHaveBeenCalledTimes(1);
    expect(
      quotaMocks.recordQuotaWindowSignalsFromErrorBestEffort,
    ).toHaveBeenCalledWith(config, error, {
      provider: 'openai',
      model: 'gpt-4',
      failureReason: 'rate_limited',
    });
  });
});
