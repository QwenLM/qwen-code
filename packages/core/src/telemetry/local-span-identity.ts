/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface LocalLlmSpanIdentity {
  readonly sessionId?: string;
  readonly executionId?: string;
  readonly promptId?: string;
  readonly model?: string;
  readonly responseModel?: string;
  readonly interrupted?: boolean;
  readonly subagentName?: string;
  readonly source?: string;
  readonly cancelled?: boolean;
  readonly failureReason?: string;
  readonly errorType?: string;
}

const identityBySpan = new WeakMap<object, LocalLlmSpanIdentity>();

export function registerLocalLlmSpanIdentity(
  span: object,
  identity: LocalLlmSpanIdentity,
): void {
  identityBySpan.set(span, identity);
}

export function mergeLocalLlmSpanIdentity(
  span: object,
  patch: LocalLlmSpanIdentity,
): void {
  const existing = identityBySpan.get(span);
  const next: Record<string, unknown> = {};
  if (existing) {
    for (const [key, value] of Object.entries(existing)) {
      if (value !== undefined) next[key] = value;
    }
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) next[key] = value;
  }
  identityBySpan.set(span, next as LocalLlmSpanIdentity);
}

export function getLocalLlmSpanIdentity(
  span: object,
): LocalLlmSpanIdentity | undefined {
  return identityBySpan.get(span);
}
