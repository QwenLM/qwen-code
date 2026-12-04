/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ObservationNamespaces } from './tool-observation-runtime.js';

/**
 * Facts `recordToolDirectCost` folds into the current tool scope. The
 * commercial model-request reporters now live in the product package, so only
 * the columns consumed here are declared.
 */
export interface ToolDirectCostFacts {
  model: string;
  provider?: string;
  requestId?: string;
  clientRequestId?: string;
  serverRequestId?: string;
  retryCount?: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    credits?: number;
    billable?: boolean;
  };
}

type Collector = { tool: string; closed: boolean; seen: Set<string>; pending: Set<string>; requests: number;
  creditRequests: number; inputRequests: number; outputRequests: number;
  credits: number; input: number; output: number; postHookChars: number; model?: string; provider?: string };
const storage = new AsyncLocalStorage<Collector>();
export function recordToolPostHookText(text: string): void {
  const c = storage.getStore();
  if (c && !c.closed) c.postHookChars += text.length;
}
export function startToolDirectRequest(id: string): void {
  const c = storage.getStore();
  if (c && !c.closed) c.pending.add(id);
}
const measured = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const identity = (old: string | undefined, next: string | undefined) =>
  !next ? old : !old ? next : old === next ? old : 'multiple';

/** Local attribution only. No prompts, results, paths or request IDs are serialized. */
export function recordToolDirectCost(event: ToolDirectCostFacts): void {
  const c = storage.getStore();
  if (!c || c.closed) return;
  const id = event.clientRequestId || event.requestId || event.serverRequestId;
  const key = id ? `${id}:${event.retryCount ?? 0}` : undefined;
  if (key && c.seen.has(key)) return;
  if (key) c.seen.add(key);
  if (id) c.pending.delete(id);
  c.requests++;
  c.model = identity(c.model, event.model);
  c.provider = identity(c.provider, event.provider);
  // Match the session billing contract: billable is authoritative, not Credits alone.
  if (event.usage?.billable === false) { c.creditRequests++; }
  else if (event.usage?.billable === true && measured(event.usage.credits)) {
    c.credits += event.usage.credits; c.creditRequests++;
  }
  if (measured(event.usage?.inputTokens)) { c.input += event.usage.inputTokens; c.inputRequests++; }
  if (measured(event.usage?.outputTokens)) { c.output += event.usage.outputTokens; c.outputRequests++; }
}

/** Nested tools own their requests; later/background work cannot mutate a finished snapshot. */
export async function collectToolDirectCost<T>(tool: string, operation: () => Promise<T>): Promise<{ value: T; observation: ObservationNamespaces }> {
  const c: Collector = { tool, closed: false, seen: new Set(), pending: new Set(), requests: 0, creditRequests: 0,
    inputRequests: 0, outputRequests: 0, credits: 0, input: 0, output: 0, postHookChars: 0 };
  try {
    const value = await storage.run(c, operation);
    const complete = c.requests === c.creditRequests && c.pending.size === 0;
    const cost = { scope: 'internal_model_requests', requests: c.requests, credit_requests: c.creditRequests,
      pending_requests: c.pending.size,
      complete, ...(c.creditRequests > 0 && { observed_credits: c.credits }),
      ...(complete && { credits: c.credits }) };
    return { value, observation: { cost_context: { post_hook_chars: c.postHookChars }, tool_cost: cost, cost_model: {
      ...cost, stage: tool.toLowerCase() === 'webfetch' ? 'secondary_summary' : 'internal_model',
      model: c.model, provider: c.provider,
      input_requests: c.inputRequests, output_requests: c.outputRequests,
      ...(c.inputRequests > 0 && { input_tokens: c.input }),
      ...(c.outputRequests > 0 && { output_tokens: c.output }),
    } } };
  } finally { c.closed = true; }
}
