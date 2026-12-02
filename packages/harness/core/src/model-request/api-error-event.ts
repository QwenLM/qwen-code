/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, GenerateContentConfig } from '@google/genai';
import type { LlmRole } from './llm-role.js';
import { BRAND_EVENT_PREFIX } from '../config/brand.js';

export const EVENT_API_ERROR = `${BRAND_EVENT_PREFIX}api_error` as const;

export class ApiErrorEvent {
  'event.name': 'api_error';
  'event.timestamp': string;
  model: string;
  prompt: GenAIPromptDetails;
  error: string;
  error_type?: string;
  status_code?: number | string;
  duration_ms: number;
  auth_type?: string;
  role?: LlmRole;

  constructor(
    model: string,
    error: string,
    duration_ms: number,
    prompt_details: GenAIPromptDetails,
    auth_type?: string,
    error_type?: string,
    status_code?: number | string,
    role?: LlmRole,
  ) {
    this['event.name'] = 'api_error';
    this['event.timestamp'] = new Date().toISOString();
    this.model = model;
    this.error = error;
    this.error_type = error_type;
    this.status_code = status_code;
    this.duration_ms = duration_ms;
    this.prompt = sanitizeGenAIPromptDetails(prompt_details);
    this.auth_type = auth_type;
    this.role = role;
  }
}

export interface ServerDetails {
  address: string;
  port: number;
}

export interface GenAIPromptDetails {
  prompt_id: string;
  contents?: Content[];
  generate_content_config?: GenerateContentConfig;
  server?: ServerDetails;
}

function sanitizeGenAIPromptDetails(
  prompt: GenAIPromptDetails,
): GenAIPromptDetails {
  return {
    prompt_id: prompt.prompt_id,
    generate_content_config: sanitizeGenerateContentConfig(
      prompt.generate_content_config,
    ),
    server: prompt.server,
  };
}

function sanitizeGenerateContentConfig(
  config?: GenerateContentConfig,
): GenerateContentConfig | undefined {
  if (!config) {
    return undefined;
  }
  return {
    temperature: config.temperature,
    topP: config.topP,
    topK: config.topK,
    candidateCount: config.candidateCount,
    seed: config.seed,
    frequencyPenalty: config.frequencyPenalty,
    presencePenalty: config.presencePenalty,
    maxOutputTokens: config.maxOutputTokens,
    responseMimeType: config.responseMimeType,
  };
}
