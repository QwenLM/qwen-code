/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  LlmContentGenerator,
  normalizeGeminiBaseUrl,
} from './llm-content-generator.js';
import { AuthType } from '../../utils/auth-type.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../contentGenerator.js';
import type { Config } from '../../config/config.js';
import { InstallationManager } from '../../config/installationManager.js';

export {
  LlmContentGenerator,
  normalizeGeminiBaseUrl,
} from './llm-content-generator.js';

/**
 * Create the Google GenAI-backed LLM content generator.
 */
export function createLlmContentGenerator(
  config: ContentGeneratorConfig,
  gcConfig: Config,
): ContentGenerator {
  const version = process.env['CLI_VERSION'] || process.version;
  const userAgent =
    config.userAgent ||
    `QwenCode/${version} (${process.platform}; ${process.arch})`;
  const baseHeaders: Record<string, string> = {
    'User-Agent': userAgent,
  };

  let headers: Record<string, string> = { ...baseHeaders };
  if (gcConfig?.getUsageStatisticsEnabled()) {
    const installationManager = new InstallationManager();
    const installationId = installationManager.getInstallationId();
    headers = {
      ...headers,
      'x-gemini-api-privileged-user-id': `${installationId}`,
    };
  }
  const useVertex = config.authType === AuthType.USE_VERTEX_AI;
  // Ambient SDK settings and the parent's mode cannot select the protocol
  // of an isolated route. Other callers keep their existing overrides.
  const vertexai = config.isolatedRoute
    ? useVertex
    : (config.vertexai ?? (useVertex || undefined));
  const httpOptions = config.baseUrl
    ? {
        headers,
        baseUrl: normalizeGeminiBaseUrl(config.baseUrl, Boolean(vertexai)),
      }
    : { headers };

  const llmContentGenerator = new LlmContentGenerator(
    {
      apiKey: config.apiKey === '' ? undefined : config.apiKey,
      vertexai,
      httpOptions,
    },
    config,
    gcConfig,
  );

  return llmContentGenerator;
}
