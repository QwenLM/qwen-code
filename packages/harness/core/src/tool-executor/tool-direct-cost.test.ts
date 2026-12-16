/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { collectToolDirectCost, recordToolDirectCost, startToolDirectRequest, recordToolPostHookText } from './tool-direct-cost.js';

describe('single-invocation direct model cost', () => {
  it('isolates hook text and ignores a delayed request in its original async context', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let late!: Promise<void>;
    const result = await collectToolDirectCost('WebFetch', async () => {
      recordToolPostHookText('abc');
      await collectToolDirectCost('Read', async () => recordToolPostHookText('nested'));
      startToolDirectRequest('late');
      late = gate.then(() => recordToolDirectCost({ requestId: 'late', model: 'x', usage: { billable: true, credits: 100 } }));
    });
    release(); await late;
    expect(result.observation['cost_context']).toMatchObject({ post_hook_chars: 3 });
    expect(result.observation['tool_cost']).toMatchObject({ pending_requests: 1, complete: false });
    expect(result.observation['tool_cost']).not.toHaveProperty('credits');
  });
  it('uses billable as the authoritative billing gate', async () => {
    const free = await collectToolDirectCost('WebFetch', async () => {
      recordToolDirectCost({ model: 'x', usage: { billable: false, credits: 9 } });
      recordToolDirectCost({ model: 'x', usage: { billable: false } });
    });
    expect(free.observation['tool_cost']).toMatchObject({ complete: true, credits: 0, credit_requests: 2 });
    const unknown = await collectToolDirectCost('WebFetch', async () => recordToolDirectCost({ model: 'x', usage: { credits: 9 } }));
    expect(unknown.observation['tool_cost']).toMatchObject({ complete: false });
    expect(unknown.observation['tool_cost']).not.toHaveProperty('credits');
  });
  it('keeps an unfinished internal request unknown on a tool deadline', async () => {
    const result = await collectToolDirectCost('WebFetch', async () => startToolDirectRequest('pending'));
    expect(result.observation['tool_cost']).toMatchObject({ complete: false, pending_requests: 1 });
    expect(result.observation['tool_cost']).not.toHaveProperty('credits');
  });
  it('isolates concurrent tools, deduplicates attempts and preserves missing credits', async () => {
    const [a, b] = await Promise.all([
      collectToolDirectCost('WebFetch', async () => {
        const event = { requestId: 'a', retryCount: 0, model: 'resolved', provider: 'qwen-provider', usage: { billable: true, credits: 2, inputTokens: 10, outputTokens: 3 } };
        recordToolDirectCost(event);
        await Promise.resolve();
        recordToolDirectCost(event);
        recordToolDirectCost({ ...event, retryCount: 1, usage: undefined });
        return 'a';
      }),
      collectToolDirectCost('Read', async () => {
        await Promise.resolve();
        recordToolDirectCost({ requestId: 'b', model: 'other', usage: { billable: false, credits: 0, inputTokens: 0, outputTokens: 0 } });
        return 'b';
      }),
    ]);
    expect(a.observation['tool_cost']).toMatchObject({ requests: 2, credit_requests: 1, observed_credits: 2, complete: false });
    expect(a.observation['tool_cost']).not.toHaveProperty('credits');
    expect(a.observation['cost_model']).toMatchObject({ stage: 'secondary_summary', input_tokens: 10, output_tokens: 3, model: 'resolved' });
    expect(b.observation['tool_cost']).toMatchObject({ requests: 1, credits: 0, complete: true });
  });
  it('does not charge nested tools or later events to the parent', async () => {
    let late: () => void = () => {};
    const parent = await collectToolDirectCost('Agent', async () => {
      await collectToolDirectCost('WebFetch', async () => recordToolDirectCost({ requestId: 'child', model: 'x', usage: { credits: 9 } }));
      late = () => recordToolDirectCost({ requestId: 'late', model: 'x', usage: { credits: 8 } });
      return 1;
    });
    late();
    expect(parent.observation['tool_cost']).toMatchObject({ requests: 0, credits: 0 });
  });
  it('does not treat invalid usage as a measured free request', async () => {
    const result = await collectToolDirectCost('WebFetch', async () => {
      recordToolDirectCost({ model: 'x', usage: { credits: NaN, inputTokens: -1 } });
    });
    expect(result.observation['tool_cost']).toMatchObject({ requests: 1, credit_requests: 0, complete: false });
    expect(result.observation['cost_model']).not.toHaveProperty('input_tokens');
  });
});
