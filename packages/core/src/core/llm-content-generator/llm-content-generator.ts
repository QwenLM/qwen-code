/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  EmbedContentParameters,
  EmbedContentResponse,
  GenerateContentParameters,
  GenerateContentResponse,
  GenerateContentConfig,
  ThinkingLevel,
  Content,
  FunctionResponsePart,
  Part,
  HttpOptions,
} from '@google/genai';
import { GoogleGenAI } from '@google/genai';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../contentGenerator.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import {
  reportLlmChunk,
  reportLlmRequest,
  reportLlmResponse,
  type GenAiAttemptHandle,
} from '../../telemetry/gen-ai-request.js';
import type { Config } from '../../config/config.js';
import {
  getEffectiveReasoning,
  resolveReasoningForModel,
} from '../reasoning-overrides.js';
import { supportsGeminiXhigh } from '../gemini-reasoning.js';
import { buildSessionIdHeaders } from '../outbound-session-id.js';
import {
  expandDynamicHeaders,
  hasDynamicPlaceholder,
  warnIfDynamicHeadersDisabled,
} from '../outbound-dynamic-headers.js';
import { isResponsesReasoningSignature } from '../../utils/thoughtUtils.js';
import { retryContext } from '../../utils/retryContext.js';
import { markRequestDispatched } from '../loggingContentGenerator/request-dispatch.js';

const debugLogger = createDebugLogger('GEMINI');

type GeminiStreamPart = { responseInternal: Response };

type GeminiApiClient = {
  apiCall?(url: string, init: RequestInit): Promise<Response>;
  processStreamResponse?(response: Response): AsyncGenerator<GeminiStreamPart>;
  includeExtraHttpOptionsToRequestInit(
    init: RequestInit,
    options: HttpOptions,
    url: string,
    signal?: AbortSignal,
  ): Promise<RequestInit>;
};

function isThirdPartyGeminiBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname !== 'generativelanguage.googleapis.com';
  } catch {
    return true;
  }
}

function withoutDoneSentinel(
  stream: AsyncGenerator<GeminiStreamPart, void, unknown>,
  response: Response,
): AsyncGenerator<GeminiStreamPart, void, unknown> {
  const iterator = stream[Symbol.asyncIterator]();
  return {
    async next() {
      const result = await iterator.next();
      if (result.done) return result;
      const payload = await result.value.responseInternal.clone().text();
      if (payload.trim() !== '[DONE]') return result;
      await iterator.return?.();
      try {
        await response.body?.cancel();
      } catch {
        // A reset after a complete sentinel does not invalidate the response.
      }
      return { done: true, value: undefined };
    },
    async return() {
      if (iterator.return) return iterator.return();
      return { done: true, value: undefined };
    },
    async throw(error?: unknown) {
      if (iterator.throw) return iterator.throw(error);
      await iterator.return?.();
      throw error;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

function installIsolatedTransport(
  client: GoogleGenAI,
  options: { apiKey?: string },
): boolean {
  // @google/genai 2.6 has no public fetch hook. Both model request paths use
  // this instance's final HTTP call after the SDK has built the URL and auth.
  const { apiClient } = client as unknown as {
    apiClient?: GeminiApiClient;
  };
  if (typeof apiClient?.apiCall !== 'function') return false;
  const destinations = new WeakMap<Response, string>();
  // apiCall shallow-copies RequestInit but preserves the Headers instance.
  const explicitNativeHeaderRequests = new WeakSet<Headers>();
  if (typeof apiClient.includeExtraHttpOptionsToRequestInit === 'function') {
    const includeExtraHttpOptionsToRequestInit =
      apiClient.includeExtraHttpOptionsToRequestInit.bind(apiClient);
    apiClient.includeExtraHttpOptionsToRequestInit = async (
      init,
      options,
      url,
      signal,
    ) => {
      // The SDK only observes abort events after it starts building the request.
      signal?.throwIfAborted();
      const hasExplicitNativeHeader = Object.keys(options.headers ?? {}).some(
        (name) => name.toLowerCase() === 'x-goog-api-key',
      );
      const request = await includeExtraHttpOptionsToRequestInit(
        init,
        options,
        url,
        signal,
      );
      if (hasExplicitNativeHeader && request.headers) {
        explicitNativeHeaderRequests.add(request.headers as Headers);
      }
      return request;
    };
  }
  const apiCall = apiClient.apiCall.bind(apiClient);
  apiClient.apiCall = async (url, init) => {
    if (options.apiKey && !client.vertexai && isThirdPartyGeminiBaseUrl(url)) {
      const headers = new Headers(init.headers);
      if (
        !headers.has('authorization') &&
        !explicitNativeHeaderRequests.has(init.headers as Headers)
      ) {
        headers.set('Authorization', `Bearer ${options.apiKey}`);
        init = { ...init, headers };
      }
    }
    const response = await (retryContext.getStore()?.singleAttempt
      ? fetch(url, { ...init, redirect: 'error' })
      : apiCall(url, init));
    destinations.set(response, url);
    return response;
  };
  if (typeof apiClient.processStreamResponse === 'function') {
    const processStreamResponse =
      apiClient.processStreamResponse.bind(apiClient);
    apiClient.processStreamResponse = (response) => {
      const stream = processStreamResponse(response);
      const destination = destinations.get(response) ?? response.url;
      return !client.vertexai && isThirdPartyGeminiBaseUrl(destination)
        ? withoutDoneSentinel(stream, response)
        : stream;
    };
  }
  return true;
}

function observeLlmStream(
  stream: AsyncIterable<GenerateContentResponse>,
  telemetryAttempt: GenAiAttemptHandle | undefined,
): AsyncGenerator<GenerateContentResponse> {
  const iterator = stream[Symbol.asyncIterator]();
  return {
    async next() {
      const result = await iterator.next();
      if (!result.done) reportLlmChunk(telemetryAttempt, result.value);
      return result;
    },
    async return(value?: GenerateContentResponse) {
      if (iterator.return) return iterator.return(value);
      return { done: true, value };
    },
    async throw(error?: unknown) {
      if (iterator.throw) return iterator.throw(error);
      await iterator.return?.();
      throw error;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

/**
 * A wrapper for GoogleGenAI that implements the ContentGenerator interface.
 */
export class LlmContentGenerator implements ContentGenerator {
  private readonly googleGenAI: GoogleGenAI;
  private readonly hasIsolatedTransport: boolean;
  private readonly clientBaseUrl?: string;
  private readonly contentGeneratorConfig?: ContentGeneratorConfig;
  private readonly cliConfig?: Config;
  // Latch so the effort-clamp warning fires once per generator lifetime
  // instead of on every request that needs the downgrade.
  private effortClampWarned = false;

  constructor(
    options: {
      apiKey?: string;
      vertexai?: boolean;
      httpOptions?: HttpOptions;
    },
    contentGeneratorConfig?: ContentGeneratorConfig,
    cliConfig?: Config,
  ) {
    // Only placeholder-free entries may be baked into the client: a
    // placeholder value put here would be frozen at whatever the session
    // was when the client was built, and overriding it later would rely
    // on the SDK letting request-level headers win over client-level
    // ones. `buildHttpOptions` supplies the placeholder-bearing entries
    // per request instead, so the literal never reaches the client.
    const allCustomHeaders = contentGeneratorConfig?.customHeaders;
    if (cliConfig) warnIfDynamicHeadersDisabled(allCustomHeaders, cliConfig);
    const staticEntries = Object.entries(allCustomHeaders ?? {}).filter(
      ([, value]) => typeof value !== 'string' || !hasDynamicPlaceholder(value),
    );
    const customHeaders =
      staticEntries.length > 0 ? Object.fromEntries(staticEntries) : undefined;
    const finalOptions = customHeaders
      ? (() => {
          const baseHttpOptions = options.httpOptions;
          const baseHeaders = baseHttpOptions?.headers ?? {};

          return {
            ...options,
            httpOptions: {
              ...(baseHttpOptions ?? {}),
              headers: {
                ...baseHeaders,
                ...customHeaders,
              },
            },
          };
        })()
      : options;

    const configuredBaseUrl = finalOptions.httpOptions?.baseUrl;
    this.googleGenAI = new GoogleGenAI(finalOptions);
    this.clientBaseUrl = finalOptions.httpOptions?.baseUrl;
    // The SDK writes any ambient base URL override back into its options.
    if (
      contentGeneratorConfig?.isolatedRoute &&
      !configuredBaseUrl &&
      this.clientBaseUrl
    ) {
      throw new Error('Configure baseUrl explicitly for this Google model.');
    }
    this.hasIsolatedTransport = installIsolatedTransport(this.googleGenAI, {
      apiKey: finalOptions.apiKey,
    });
    this.contentGeneratorConfig = contentGeneratorConfig;
    this.cliConfig = cliConfig;
  }

  private get models(): GoogleGenAI['models'] {
    if (retryContext.getStore()?.singleAttempt && !this.hasIsolatedTransport) {
      throw new Error(
        'Google GenAI transport does not support isolated requests.',
      );
    }
    return this.googleGenAI.models;
  }

  private buildHttpOptions(httpOptions?: HttpOptions): HttpOptions | undefined {
    if (!this.cliConfig) return httpOptions;

    // The placeholder-bearing entries were deliberately kept out of the
    // client options (see the constructor), so this is the only place
    // they are supplied — resolved fresh for each request.
    const dynamicHeaders = expandDynamicHeaders(
      this.contentGeneratorConfig?.customHeaders,
      this.cliConfig,
    );
    const destination = httpOptions?.baseUrl ?? this.clientBaseUrl;
    const sessionHeaders = destination
      ? buildSessionIdHeaders(this.cliConfig, destination)
      : {};
    if (
      Object.keys(sessionHeaders).length === 0 &&
      Object.keys(dynamicHeaders).length === 0
    ) {
      return httpOptions;
    }
    return {
      ...httpOptions,
      headers: {
        ...httpOptions?.headers,
        ...dynamicHeaders,
        ...sessionHeaders,
      },
    };
  }

  private buildGenerateContentConfig(
    request: GenerateContentParameters,
  ): GenerateContentConfig {
    const configSamplingParams = this.contentGeneratorConfig?.samplingParams;
    const requestConfig = request.config || {};
    const httpOptions = this.buildHttpOptions(requestConfig.httpOptions);

    // Helper function to get parameter value with priority: config > request > default
    const getParameterValue = <T>(
      configValue: T | undefined,
      requestKey: keyof GenerateContentConfig,
      defaultValue?: T,
    ): T | undefined => {
      const requestValue = requestConfig[requestKey] as T | undefined;

      if (configValue !== undefined) return configValue;
      if (requestValue !== undefined) return requestValue;
      return defaultValue;
    };

    return {
      ...requestConfig,
      ...(httpOptions ? { httpOptions } : {}),
      ...(configSamplingParams?.temperature !== undefined
        ? { temperature: configSamplingParams.temperature }
        : {}),
      topP: getParameterValue<number>(
        configSamplingParams?.top_p,
        'topP',
        0.95,
      ),
      topK: getParameterValue<number>(configSamplingParams?.top_k, 'topK', 64),
      maxOutputTokens:
        configSamplingParams?.max_tokens !== undefined &&
        requestConfig.maxOutputTokens !== undefined
          ? Math.min(
              configSamplingParams.max_tokens,
              requestConfig.maxOutputTokens,
            )
          : (configSamplingParams?.max_tokens ?? requestConfig.maxOutputTokens),
      presencePenalty: getParameterValue<number>(
        configSamplingParams?.presence_penalty,
        'presencePenalty',
      ),
      frequencyPenalty: getParameterValue<number>(
        configSamplingParams?.frequency_penalty,
        'frequencyPenalty',
      ),
      seed: getParameterValue<number>(
        typeof configSamplingParams?.['seed'] === 'number'
          ? configSamplingParams['seed']
          : undefined,
        'seed',
      ),
      thinkingConfig: getParameterValue(
        this.buildThinkingConfig(request.model, requestConfig.thinkingConfig),
        'thinkingConfig',
        {
          includeThoughts: true,
          thinkingLevel: 'THINKING_LEVEL_UNSPECIFIED' as ThinkingLevel,
        },
      ),
    };
  }

  private buildThinkingConfig(
    model?: string,
    requestThinking?: GenerateContentConfig['thinkingConfig'],
  ): GenerateContentConfig['thinkingConfig'] {
    const generation = this.contentGeneratorConfig;
    const resolved =
      generation && this.cliConfig
        ? resolveReasoningForModel(this.cliConfig, generation, model)
        : undefined;
    if (
      requestThinking?.includeThoughts === false &&
      (resolved || retryContext.getStore()?.singleAttempt)
    ) {
      return requestThinking;
    }
    const reasoning = generation
      ? getEffectiveReasoning(generation, resolved)
      : undefined;

    if (reasoning === false) {
      return { includeThoughts: false };
    }

    if (reasoning) {
      // Gemini's thinkingLevel ladder is MINIMAL / LOW / MEDIUM / HIGH, plus
      // XHIGH for models that support it (Gemini 4 Neon / Hydrogen, or routes
      // explicitly declaring xhigh). Unsupported stronger tiers clamp to the
      // model's ceiling; an unset effort stays UNSPECIFIED so the model picks
      // its own default.
      const allowsXhigh = resolved
        ? !resolved.toggleOnly && resolved.efforts.includes('xhigh')
        : supportsGeminiXhigh(model || generation?.model);
      let thinkingLevel: ThinkingLevel;
      switch (reasoning.effort) {
        case 'low':
          thinkingLevel = 'LOW' as ThinkingLevel;
          break;
        case 'medium':
          thinkingLevel = 'MEDIUM' as ThinkingLevel;
          break;
        case 'high':
          thinkingLevel = 'HIGH' as ThinkingLevel;
          break;
        case 'xhigh':
          if (allowsXhigh) {
            thinkingLevel = 'XHIGH' as ThinkingLevel;
          } else {
            if (!this.effortClampWarned) {
              debugLogger.warn(
                `reasoning.effort='xhigh' is not supported by Gemini; clamping to 'HIGH'.`,
              );
              this.effortClampWarned = true;
            }
            thinkingLevel = 'HIGH' as ThinkingLevel;
          }
          break;
        case 'max': {
          const fallback = allowsXhigh ? 'XHIGH' : 'HIGH';
          if (!this.effortClampWarned) {
            debugLogger.warn(
              `reasoning.effort='max' is not supported by Gemini; clamping to '${fallback}'.`,
            );
            this.effortClampWarned = true;
          }
          thinkingLevel = fallback as ThinkingLevel;
          break;
        }
        case undefined:
          // No effort set — let the model pick its own default.
          thinkingLevel = 'THINKING_LEVEL_UNSPECIFIED' as ThinkingLevel;
          break;
        default: {
          // Exhaustiveness guard: every ReasoningEffort tier (and undefined) is
          // handled above, so this is unreachable. Adding a new tier without a
          // matching case makes this a TypeScript compile error rather than a
          // silent fall-through to UNSPECIFIED. (A `default` is required here by
          // the eslint default-case rule.)
          const _exhaustive: never = reasoning.effort;
          void _exhaustive;
          thinkingLevel = 'THINKING_LEVEL_UNSPECIFIED' as ThinkingLevel;
          break;
        }
      }

      return {
        includeThoughts: true,
        thinkingLevel,
      };
    }

    return undefined;
  }

  async generateContent(
    request: GenerateContentParameters,
    _userPromptId: string,
  ): Promise<GenerateContentResponse> {
    const finalRequest = {
      ...request,
      contents: this.stripUnsupportedFields(request.contents),
      config: this.buildGenerateContentConfig(request),
    };
    const telemetryAttempt = reportLlmRequest(finalRequest);
    const response = await this.models.generateContent(finalRequest);
    reportLlmResponse(telemetryAttempt, response);
    return response;
  }

  async generateContentStream(
    request: GenerateContentParameters,
    _userPromptId: string,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    const finalRequest = {
      ...request,
      contents: this.stripUnsupportedFields(request.contents),
      config: this.buildGenerateContentConfig(request),
    };
    const telemetryAttempt = reportLlmRequest(finalRequest);
    markRequestDispatched();
    const stream = await this.models.generateContentStream(finalRequest);
    return observeLlmStream(stream, telemetryAttempt);
  }

  /**
   * Strip fields not supported by Gemini API (e.g., displayName in inlineData/fileData)
   */
  private stripUnsupportedFields(
    contents: GenerateContentParameters['contents'],
  ): GenerateContentParameters['contents'] {
    if (!contents) return contents;

    if (typeof contents === 'string') return contents;

    if (Array.isArray(contents)) {
      return contents.map((content) =>
        this.stripContentFields(content),
      ) as GenerateContentParameters['contents'];
    }

    return this.stripContentFields(
      contents,
    ) as GenerateContentParameters['contents'];
  }

  private stripContentFields(
    content: Content | Part | string,
  ): Content | Part | string {
    if (typeof content === 'string') {
      return content;
    }

    // Handle Part directly (for arrays of parts)
    if (!('role' in content) && !('parts' in content)) {
      return this.stripPartFields(content as Part);
    }

    // Handle Content object
    const contentObj = content as Content;
    if (!contentObj.parts) return contentObj;

    return {
      ...contentObj,
      parts: contentObj.parts.map((part) => this.stripPartFields(part)),
    };
  }

  private stripPartFields(part: Part): Part {
    if (typeof part === 'string') {
      return part;
    }

    const result = { ...part };

    // `partMetadata` is client-side bookkeeping only (the reattach boundary
    // from issue #11627), never part of the wire payload. The Gemini Developer
    // API route (`partToMldev`) copies it through, but the Vertex AI route
    // (`partToVertex`) rejects it unconditionally when building the request,
    // so drop it before the SDK sees it.
    delete result.partMetadata;

    // Strip displayName from inlineData
    if (result.inlineData) {
      const { displayName: _, ...inlineDataWithoutDisplayName } =
        result.inlineData as { displayName?: string; [key: string]: unknown };
      result.inlineData = inlineDataWithoutDisplayName as Part['inlineData'];
    }

    // Strip displayName from fileData
    if (result.fileData) {
      const { displayName: _, ...fileDataWithoutDisplayName } =
        result.fileData as { displayName?: string; [key: string]: unknown };
      result.fileData = fileDataWithoutDisplayName as Part['fileData'];
    }

    // `thoughtSignature` carries no origin marker, so a Responses-API
    // reasoning replay payload (`{"id":…,"encrypted_content":…}`) reaches the
    // Gemini wire unchanged after a provider switch. It is not a Gemini-native
    // signature, so drop it — wire-only, since `result` is a copy and the
    // caller's history keeps the payload for a later switch back. `thought`
    // and `text` are untouched, so the visible reasoning summary survives.
    // https://github.com/QwenLM/qwen-code/issues/9453
    if (isResponsesReasoningSignature(result.thoughtSignature)) {
      delete result.thoughtSignature;
    }

    // Gemini's FunctionResponsePart schema only permits `inlineData` and
    // `fileData` (oneof data, without displayName or unknown fields) — never
    // `text`. Convert unsupported audio/video to notes and move all text
    // entries (including compaction placeholders / disclosures) into
    // `functionResponse.response` so no invalid field reaches the wire in
    // `function_response.parts`.
    if (result.functionResponse?.parts) {
      const retainedParts: FunctionResponsePart[] = [];
      const extractedTexts: string[] = [];

      for (const nestedPart of result.functionResponse.parts as ReadonlyArray<
        Part | string
      >) {
        if (typeof nestedPart === 'string') {
          if (nestedPart.length > 0) extractedTexts.push(nestedPart);
          continue;
        }
        const converted = this.convertUnsupportedMediaToText(nestedPart);
        if (typeof converted.text === 'string' && converted.text.length > 0) {
          extractedTexts.push(converted.text);
        }
        if (converted.inlineData) {
          const { mimeType, data } = converted.inlineData;
          retainedParts.push({
            inlineData: {
              ...(mimeType !== undefined ? { mimeType } : {}),
              ...(data !== undefined ? { data } : {}),
            },
          });
        }
        if (converted.fileData) {
          const { fileUri, mimeType } = converted.fileData;
          retainedParts.push({
            fileData: {
              ...(fileUri !== undefined ? { fileUri } : {}),
              ...(mimeType !== undefined ? { mimeType } : {}),
            },
          });
        }
      }

      const { parts: _unusedParts, ...restFunctionResponse } =
        result.functionResponse;
      const nextFunctionResponse = {
        ...restFunctionResponse,
        ...(retainedParts.length > 0 ? { parts: retainedParts } : {}),
      };

      if (extractedTexts.length > 0) {
        const joinedText = extractedTexts.join('\n');
        const existingResponse = nextFunctionResponse.response ?? {};
        if (typeof existingResponse['output'] === 'string') {
          nextFunctionResponse.response = {
            ...existingResponse,
            output: existingResponse['output']
              ? `${existingResponse['output']}\n${joinedText}`
              : joinedText,
          };
        } else if (existingResponse['output'] === undefined) {
          nextFunctionResponse.response = {
            ...existingResponse,
            output: joinedText,
          };
        } else {
          let noteKey = 'notes';
          while (
            existingResponse[noteKey] !== undefined &&
            typeof existingResponse[noteKey] !== 'string'
          ) {
            noteKey = `_${noteKey}`;
          }
          const existingNote = existingResponse[noteKey];
          nextFunctionResponse.response = {
            ...existingResponse,
            [noteKey]:
              typeof existingNote === 'string' && existingNote
                ? `${existingNote}\n${joinedText}`
                : joinedText,
          };
        }
      }

      result.functionResponse = nextFunctionResponse;
    }

    return result;
  }

  /**
   * Convert unsupported media types (audio, video) to explanatory text for Gemini API
   */
  private convertUnsupportedMediaToText(part: Part): Part {
    if (typeof part === 'string') return part;

    const inlineMimeType = (part.inlineData?.mimeType || '').trim();
    const fileMimeType = (part.fileData?.mimeType || '').trim();
    const normalizedInlineMime = inlineMimeType.toLowerCase();
    const normalizedFileMime = fileMimeType.toLowerCase();

    if (
      normalizedInlineMime.startsWith('audio/') ||
      normalizedInlineMime.startsWith('video/')
    ) {
      const displayName = (part.inlineData as { displayName?: string })
        ?.displayName;
      const displayNameText = displayName ? ` (${displayName})` : '';
      return {
        text: `Unsupported media type for Gemini: ${inlineMimeType}${displayNameText}.`,
      };
    }

    if (
      normalizedFileMime.startsWith('audio/') ||
      normalizedFileMime.startsWith('video/')
    ) {
      const displayName = (part.fileData as { displayName?: string })
        ?.displayName;
      const displayNameText = displayName ? ` (${displayName})` : '';
      return {
        text: `Unsupported media type for Gemini: ${fileMimeType}${displayNameText}.`,
      };
    }

    return part;
  }

  async embedContent(
    request: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    const httpOptions = this.buildHttpOptions(request.config?.httpOptions);
    return this.models.embedContent({
      ...request,
      ...(httpOptions ? { config: { ...request.config, httpOptions } } : {}),
    });
  }
}
