import type { GenerateContentConfig } from '@google/genai';
import type OpenAI from 'openai';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import type { OpenAIResponseParsingOptions } from '../responseParsingOptions.js';

export type OpenAIRequestContextOverrides = {
  splitToolMedia?: boolean;
  toolResultContentFormat?: ContentGeneratorConfig['toolResultContentFormat'];
  useAudioDataUri?: boolean;
  cumulativeStreamingDeltas?: boolean;
};

// Extended types to support cache_control for DashScope
export interface ChatCompletionContentPartTextWithCache
  extends OpenAI.Chat.ChatCompletionContentPartText {
  cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
}

export type ChatCompletionContentPartWithCache =
  | ChatCompletionContentPartTextWithCache
  | OpenAI.Chat.ChatCompletionContentPartImage
  | OpenAI.Chat.ChatCompletionContentPartRefusal;

export interface OpenAICompatibleProvider {
  buildHeaders(): Record<string, string | undefined>;
  buildClient(): OpenAI;
  buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
    reattachBlockCount?: number,
    promptCacheSystemOnly?: boolean,
  ): OpenAI.Chat.ChatCompletionCreateParams;
  getDefaultGenerationConfig(): GenerateContentConfig;
  getResponseParsingOptions?(model?: string): OpenAIResponseParsingOptions;
  getRequestContextOverrides?(): OpenAIRequestContextOverrides;
}

export type DashScopeRequestMetadata = {
  metadata: {
    sessionId?: string;
    promptId: string;
    channel?: string;
  };
};
