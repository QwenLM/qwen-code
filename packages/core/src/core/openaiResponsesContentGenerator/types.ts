/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReasoningEffort } from '../reasoning-effort.js';

// ── Request types ──────────────────────────────────────────────────────

export type ResponsesApiVerbosity = 'low' | 'medium' | 'high';
// The Responses API reasoning.effort enum (none, minimal, low, medium, high,
// xhigh, max) is a superset of the unified ReasoningEffort ladder.
export type ResponsesApiReasoningEffort = ReasoningEffort | 'none' | 'minimal';
export type ResponsesApiReasoningSummary = 'auto' | 'concise' | 'detailed';
export type ResponsesApiServiceTier =
  | 'auto'
  | 'default'
  | 'flex'
  | 'priority'
  | string;

export interface ResponsesApiTextControls {
  format?: ResponsesApiTextFormat;
  verbosity?: ResponsesApiVerbosity;
}

export interface ResponsesApiTextFormat {
  type: 'text' | 'json_schema';
  strict?: boolean;
  schema?: Record<string, unknown>;
  name?: string;
}

export interface ResponsesApiReasoning {
  effort?: ResponsesApiReasoningEffort;
  summary?: ResponsesApiReasoningSummary;
}

export interface ResponsesApiToolFunction {
  type: 'function';
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  strict?: boolean;
}

export interface ResponsesApiToolCustom {
  type: 'custom';
  name: string;
  description?: string;
  format: { type: 'text' };
}

export type ResponsesApiTool =
  | ResponsesApiToolFunction
  | ResponsesApiToolCustom;

export type ResponsesApiTruncation =
  | 'auto'
  | 'disabled'
  | { type: 'auto' | 'disabled' };

export interface ResponsesApiRequest {
  model: string;
  input: ResponsesApiInputItem[];
  instructions?: string;
  tools?: ResponsesApiTool[];
  tool_choice?: string;
  parallel_tool_calls?: boolean;
  truncation?: ResponsesApiTruncation;
  previous_response_id?: string;
  prompt_cache_key?: string;
  prompt_cache_options?: {
    mode?: 'implicit' | 'explicit';
    ttl?: '30m' | '12h';
  };
  reasoning?: ResponsesApiReasoning;
  text?: ResponsesApiTextControls;
  service_tier?: ResponsesApiServiceTier;
  include?: string[];
  store?: boolean;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  max_output_tokens?: number;
  metadata?: Record<string, string>;
}

// ── Input item types (what we send) ────────────────────────────────────

export type ResponsesApiInputItem =
  | ResponsesApiMessageItem
  | ResponsesApiFunctionCallItem
  | ResponsesApiFunctionCallOutputItem
  | ResponsesApiCustomToolCallItem
  | ResponsesApiCustomToolCallOutputItem
  | ResponsesApiItemReference
  | ResponsesApiReasoningItem;

export type ResponsesApiReasoningStatus =
  | 'completed'
  | 'in_progress'
  | 'incomplete';

export interface ResponsesApiReasoningContent {
  type: 'reasoning_text';
  text: string;
}

export interface ResponsesApiEncryptedReasoningItem {
  type: 'reasoning';
  id: string;
  status?: ResponsesApiReasoningStatus;
  encrypted_content: string;
  summary: Array<{ type: string; text: string }>;
  content?: never;
}

export interface ResponsesApiPlaintextReasoningItem {
  type: 'reasoning';
  id: string;
  status?: ResponsesApiReasoningStatus;
  summary?: Array<{ type: string; text: string }>;
  content: ResponsesApiReasoningContent[];
  encrypted_content?: never;
}

export type ResponsesApiReasoningItem =
  | ResponsesApiEncryptedReasoningItem
  | ResponsesApiPlaintextReasoningItem;

export interface ResponsesApiMessageItem {
  type: 'message';
  role: 'user' | 'assistant' | 'system' | 'developer';
  content: string | ResponsesApiContentPart[];
  phase?: 'commentary' | 'final_answer';
}

export type ResponsesApiContentPart =
  | ResponsesApiTextPart
  | ResponsesApiImagePart
  | ResponsesApiAudioPart
  | ResponsesApiVideoPart;

export interface ResponsesApiTextPart {
  type: 'input_text';
  text: string;
  prompt_cache_breakpoint?: { mode: 'explicit'; ttl?: '30m' | '12h' };
}

export interface ResponsesApiImagePart {
  type: 'input_image';
  image_url: string;
  detail?: 'auto' | 'low' | 'high';
}

export type ResponsesApiAudioPart = {
  type: 'input_audio';
  format: string;
} & ({ data: string; audio_url?: never } | { audio_url: string; data?: never });

export interface ResponsesApiVideoPart {
  type: 'input_video';
  video_url: string;
}

export interface ResponsesApiFunctionCallItem {
  type: 'function_call';
  call_id: string;
  name: string;
  arguments: string;
}

export interface ResponsesApiFunctionCallOutputItem {
  type: 'function_call_output';
  call_id: string;
  output: string | ResponsesApiContentPart[];
}

export interface ResponsesApiCustomToolCallItem {
  type: 'custom_tool_call';
  call_id: string;
  name: string;
  input: string;
}

export interface ResponsesApiCustomToolCallOutputItem {
  type: 'custom_tool_call_output';
  call_id: string;
  output: string;
}

export interface ResponsesApiItemReference {
  type: 'item_reference';
  item_id: string;
}

// ── Output item types (what we receive) ────────────────────────────────

export interface ResponsesApiOutputMessage {
  type: 'message';
  id: string;
  role: 'assistant';
  content: ResponsesApiOutputContentPart[];
  phase?: 'commentary' | 'final_answer';
}

export interface ResponsesApiOutputTextPart {
  type: 'output_text';
  text: string;
}

export interface ResponsesApiOutputRefusalPart {
  type: 'refusal';
  refusal: string;
}

export type ResponsesApiOutputContentPart =
  | ResponsesApiOutputTextPart
  | ResponsesApiOutputRefusalPart;

export interface ResponsesApiOutputFunctionCall {
  type: 'function_call';
  id: string;
  call_id: string;
  name: string;
  arguments: string;
}

export interface ResponsesApiOutputReasoningSummary {
  type: 'reasoning';
  id: string;
  status?: ResponsesApiReasoningStatus;
  summary?: ResponsesApiReasoningSummaryContent[];
  content?: ResponsesApiReasoningContent[];
  encrypted_content?: string;
}

export interface ResponsesApiReasoningSummaryContent {
  type: 'summary_text';
  text: string;
}

export type ResponsesApiOutputItem =
  | ResponsesApiOutputMessage
  | ResponsesApiOutputFunctionCall
  | (ResponsesApiCustomToolCallItem & { id: string })
  | ResponsesApiOutputReasoningSummary;

// ── Response envelope ──────────────────────────────────────────────────

export interface ResponsesApiUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_tokens_details?: {
    cached_tokens?: number;
  };
  output_tokens_details?: {
    reasoning_tokens?: number;
  };
}

export interface ResponsesApiResponse {
  id: string;
  object: 'response';
  status: 'completed' | 'failed' | 'incomplete' | 'in_progress';
  output: ResponsesApiOutputItem[];
  usage?: ResponsesApiUsage;
  model?: string;
  error?: {
    code: string;
    message: string;
  };
}

// ── SSE event types ────────────────────────────────────────────────────

export type ResponsesSSEEventType =
  | 'response.created'
  | 'response.in_progress'
  | 'response.output_item.added'
  | 'response.output_item.done'
  | 'response.content_part.added'
  | 'response.content_part.done'
  | 'response.output_text.delta'
  | 'response.output_text.done'
  | 'response.refusal.delta'
  | 'response.refusal.done'
  | 'response.function_call_arguments.delta'
  | 'response.function_call_arguments.done'
  | 'response.custom_tool_call_input.delta'
  | 'response.custom_tool_call_input.done'
  | 'response.reasoning_text.delta'
  | 'response.reasoning_text.done'
  | 'response.reasoning_summary_part.added'
  | 'response.reasoning_summary_part.done'
  | 'response.reasoning_summary_text.delta'
  | 'response.reasoning_summary_text.done'
  | 'response.completed'
  | 'response.failed'
  | 'response.incomplete'
  | 'error';

export interface ResponsesSSEEvent {
  event: ResponsesSSEEventType;
  data: Record<string, unknown>;
}
