/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponseUsageMetadata,
  Part,
} from '@google/genai';
import type { Config } from '../config/config.js';
import { DEFAULT_QWEN_MODEL } from './default-qwen-model.js';
import { SchemaValidator } from './schemaValidator.js';
import {
  formatOutputLanguageInstruction,
  readOutputLanguagePreference,
} from './side-query-output-language.js';

export interface SideQueryJsonOptions<TResponse> {
  onRouteResolved?: (model: string, usesMainRoute: boolean) => void;
  onResponse?: (
    model: string,
    usage?: GenerateContentResponseUsageMetadata,
  ) => void;
  contents: Content[];
  schema: Record<string, unknown>;
  abortSignal: AbortSignal;
  /**
   * Override the model used for this query. Defaults to
   * `config.getFastModel?.() ?? config.getModel() ?? DEFAULT_QWEN_MODEL`
   * — side queries run on the fast model when one is configured, including
   * fast models registered under a different authType than the main session.
   * Pass an explicit value to pin a specific model.
   */
  model?: string;
  systemInstruction?: string | Part | Part[] | Content;
  promptId?: string;
  purpose?: string;
  /**
   * Caller-supplied generation config. `thinkingConfig.includeThoughts`
   * defaults to `false` for all side queries; pass
   * `thinkingConfig: { includeThoughts: true }` here if reasoning output is
   * required. Omitting `maxOutputTokens` gets a best-effort budget from
   * `BaseLlmClient` against the target's resolved context window (#13208);
   * when no window is declared or configured and the id is in neither the
   * catalog nor the curated tables, that term falls back to a fabricated
   * 200 000 (`DEFAULT_TOKEN_LIMIT`) and does not bind. A value supplied here
   * is sent as given, so budget it against the receiving model yourself.
   */
  config?: Omit<
    GenerateContentConfig,
    | 'systemInstruction'
    | 'responseJsonSchema'
    | 'responseMimeType'
    | 'tools'
    | 'abortSignal'
  >;
  /**
   * Cap the retry loop. Best-effort cosmetic queries (e.g. session title)
   * pass `1` to avoid burning attempts on failures the user will never see.
   */
  maxAttempts?: number;
  boundedRetries?: boolean;
  /**
   * Skip appending the user's `output-language.md` rule. Defaults to false so
   * new user-visible side queries honor the preference automatically.
   */
  skipOutputLanguagePreference?: boolean;
  validate?: (response: TResponse) => string | null;
}

export interface SideQueryTextOptions {
  contents: Content[];
  /**
   * Marker that disambiguates this overload from the JSON-mode options.
   * Callers never set this — the type forces TS to pick the JSON overload
   * when an actual schema is present.
   */
  schema?: never;
  abortSignal: AbortSignal;
  /**
   * Override the model used for this query. Defaults to
   * `config.getFastModel?.() ?? config.getModel() ?? DEFAULT_QWEN_MODEL`
   * — side queries run on the fast model when one is configured, including
   * fast models registered under a different authType than the main session.
   * Pass an explicit value to pin a specific model.
   */
  model?: string;
  systemInstruction?: string | Part | Part[] | Content;
  promptId?: string;
  purpose?: string;
  /**
   * Caller-supplied generation config. `thinkingConfig.includeThoughts`
   * defaults to `false` for all side queries; pass
   * `thinkingConfig: { includeThoughts: true }` here if reasoning output is
   * required. Omitting `maxOutputTokens` gets a best-effort budget from
   * `BaseLlmClient` against the target's resolved context window (#13208);
   * when no window is declared or configured and the id is in neither the
   * catalog nor the curated tables, that term falls back to a fabricated
   * 200 000 (`DEFAULT_TOKEN_LIMIT`) and does not bind. A value supplied here
   * is sent as given, so budget it against the receiving model yourself.
   */
  config?: Omit<
    GenerateContentConfig,
    'systemInstruction' | 'tools' | 'abortSignal'
  >;
  /**
   * Cap the retry loop. Best-effort cosmetic queries pass `1` to avoid
   * burning attempts on failures the user will never see.
   */
  maxAttempts?: number;
  boundedRetries?: boolean;
  /**
   * Skip appending the user's `output-language.md` rule. Defaults to false so
   * new user-visible side queries honor the preference automatically.
   */
  skipOutputLanguagePreference?: boolean;
  /**
   * Opt in to stream the response so a slow inference keeps its HTTP connection
   * alive against gateways that would time out the non-streaming request (e.g.
   * chat compression behind a BFF); see {@link GenerateTextOptions.stream} for
   * the full rationale. Defaults to `false`.
   */
  stream?: boolean;
  /** See {@link GenerateTextOptions.promptCacheSystemOnly}. */
  promptCacheSystemOnly?: boolean;
  validate?: (text: string) => string | null;
  /**
   * Fail (throw) instead of silently falling back to the main generator when a
   * distinct generator for `model` can't be created. See
   * {@link GenerateTextOptions.failClosed} — the vision bridge sets this so a
   * missing cross-provider credential never sends image payloads to the
   * text-only primary.
   */
  failClosed?: boolean;
}

export interface SideQueryTextResult {
  text: string;
  usage: GenerateContentResponseUsageMetadata | undefined;
}

export type SideQueryOptions<TResponse> = SideQueryJsonOptions<TResponse>;

function buildDefaultPromptId(purpose?: string): string {
  return purpose ? `side-query:${purpose}` : 'side-query';
}

function resolveDefaultModel(config: Config, override?: string): string {
  return (
    override ??
    config.getFastModel?.() ??
    config.getModel() ??
    DEFAULT_QWEN_MODEL
  );
}

function applyThinkingDefault(
  callerConfig: GenerateContentConfig | undefined,
): GenerateContentConfig {
  const thinkingOverride = callerConfig?.thinkingConfig;
  return {
    ...(callerConfig ?? {}),
    thinkingConfig: thinkingOverride
      ? { includeThoughts: false, ...thinkingOverride }
      : { includeThoughts: false },
  };
}

function appendSystemInstruction(
  systemInstruction: string | Part | Part[] | Content | undefined,
  outputLanguageInstruction: string | undefined,
): string | Part | Part[] | Content | undefined {
  if (!outputLanguageInstruction) return systemInstruction;
  if (systemInstruction === undefined) return outputLanguageInstruction;
  if (typeof systemInstruction === 'string') {
    return `${systemInstruction}\n\n${outputLanguageInstruction}`;
  }
  if (Array.isArray(systemInstruction)) {
    return [...systemInstruction, { text: outputLanguageInstruction }];
  }
  if (
    typeof systemInstruction === 'object' &&
    'parts' in systemInstruction &&
    Array.isArray(systemInstruction.parts)
  ) {
    return {
      ...systemInstruction,
      parts: [...systemInstruction.parts, { text: outputLanguageInstruction }],
    };
  }
  return [systemInstruction as Part, { text: outputLanguageInstruction }];
}

function isJsonOptions<TResponse>(
  options: SideQueryTextOptions | SideQueryJsonOptions<TResponse>,
): options is SideQueryJsonOptions<TResponse> {
  return (
    (options as SideQueryJsonOptions<TResponse>).schema !== undefined &&
    (options as SideQueryJsonOptions<TResponse>).schema !== null
  );
}

export async function runSideQuery(
  config: Config,
  options: SideQueryTextOptions,
): Promise<SideQueryTextResult>;
export async function runSideQuery<TResponse>(
  config: Config,
  options: SideQueryJsonOptions<TResponse>,
): Promise<TResponse>;
export async function runSideQuery<TResponse>(
  config: Config,
  options: SideQueryTextOptions | SideQueryJsonOptions<TResponse>,
): Promise<SideQueryTextResult | TResponse> {
  const model = resolveDefaultModel(config, options.model);
  const promptId = options.promptId ?? buildDefaultPromptId(options.purpose);
  const requestConfig = applyThinkingDefault(options.config);
  const outputLanguagePreference = options.skipOutputLanguagePreference
    ? undefined
    : await readOutputLanguagePreference(config.getOutputLanguageFilePath?.());
  const systemInstruction = appendSystemInstruction(
    options.systemInstruction,
    formatOutputLanguageInstruction(outputLanguagePreference),
  );

  if (isJsonOptions(options)) {
    const response = (await config.getBaseLlmClient().generateJson({
      contents: options.contents,
      schema: options.schema,
      ...(options.onRouteResolved && {
        onRouteResolved: options.onRouteResolved,
      }),
      ...(options.onResponse && { onResponse: options.onResponse }),
      abortSignal: options.abortSignal,
      model,
      systemInstruction,
      promptId,
      config: requestConfig,
      ...(options.boundedRetries !== undefined && {
        boundedRetries: options.boundedRetries,
      }),
      ...(options.maxAttempts !== undefined && {
        maxAttempts: options.maxAttempts,
      }),
    })) as TResponse;

    const schemaError = SchemaValidator.validate(options.schema, response);
    if (schemaError) {
      throw new Error(`Invalid side query response: ${schemaError}`);
    }

    const customError = options.validate?.(response);
    if (customError) {
      throw new Error(customError);
    }

    return response;
  }

  const result = await config.getBaseLlmClient().generateText({
    contents: options.contents,
    model,
    systemInstruction,
    abortSignal: options.abortSignal,
    promptId,
    config: requestConfig,
    ...(options.boundedRetries !== undefined && {
      boundedRetries: options.boundedRetries,
    }),
    ...(options.maxAttempts !== undefined && {
      maxAttempts: options.maxAttempts,
    }),
    ...(options.stream !== undefined && { stream: options.stream }),
    ...(options.promptCacheSystemOnly && { promptCacheSystemOnly: true }),
    ...(options.failClosed !== undefined && { failClosed: options.failClosed }),
  });

  const customError = options.validate?.(result.text);
  if (customError) {
    throw new Error(customError);
  }

  return result;
}
