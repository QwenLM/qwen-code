/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it, vi } from 'vitest';
import { deriveConfig, type Config } from '../config/config.js';
import { runWithChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { subagentIdentityContext } from '../utils/subagentNameContext.js';
import { setGenAiUsageProvenance } from './gen-ai-usage.js';
import { logContentRetry, logToolCall } from './loggers.js';
import { ContentRetryEvent, type ToolCallEvent } from './types.js';
import { UsageHistory, usageHistory } from './usage-history.js';

it('isolates owners even for identical session ids and snapshots by value', () => {
  const a = { getSessionId: () => 's' };
  const b = { getSessionId: () => 's' };
  const h = new UsageHistory(a, 's');
  new UsageHistory(b, 's');
  expect(usageHistory(a, 'else')).toBeUndefined();
  expect(usageHistory(a)).toBe(h);
  h.beginTurn('t', 'p');
  h.request(5, 4, 't', false);
  const before = h.snapshot();
  h.request(10, 30, 't', true);
  expect(before.usageHistory.turns[0].requests).toBe(1);
  expect(before.usageHistory.minutes[0].requests).toBe(1);
  expect(before.executionSpans).toHaveLength(1);
  expect('contextAt' in before.usageHistory.minutes[0]).toBe(false);
  expect(usageHistory(b)?.snapshot().executionSpans).toEqual([]);
  const next = new UsageHistory(a, 'next');
  expect(usageHistory(a, 's')).toBeUndefined();
  expect(usageHistory(a, 'next')).toBe(next);
  expect(next.snapshot().usageHistory.turns).toEqual([]);
});

it('pins nested subagent views to their original session history', () => {
  let session = 's';
  const config = {
    getSessionId: () => session,
    getChatRecordingService: () => undefined,
    getUsageStatisticsEnabled: () => false,
  } as Config;
  const history = new UsageHistory(config, session);
  const child = deriveConfig(deriveConfig(config));
  expect(usageHistory(child)).toBe(history);
  const event: ToolCallEvent = {
    'event.name': 'tool_call',
    'event.timestamp': new Date(325).toISOString(),
    function_name: 'test',
    function_args: {},
    tool_type: 'native',
    prompt_id: 's#a#0',
    started_at_ms: 300,
    duration_ms: 25,
    status: 'success',
    success: true,
  };
  subagentIdentityContext.run({ type: 'Explore', id: 'a' }, () => {
    logToolCall(child, { ...event, prompt_id: 'side-query:internal' });
    runWithChatRecordingSuppressed(() => logToolCall(child, event));
    logToolCall(child, event);
    usageHistory(child)?.request(301, 2, 's#a#0', false);
    history.span('wait', 302, 310);
  });
  expect(history.snapshot().executionSpans).toMatchObject([
    { kind: 'tool', agentId: 'a' },
    { kind: 'model', agentId: 'a' },
    { kind: 'wait', agentId: 'a' },
  ]);
  session = 'next';
  const next = new UsageHistory(config, session);
  expect(usageHistory(child)).toBeUndefined();
  logToolCall(child, event);
  expect(next.snapshot().executionSpans).toEqual([]);
  expect(usageHistory(deriveConfig(config))).toBe(next);
});

it('weights cache by reported input only and keeps latest observed context despite late arrivals', () => {
  const h = new UsageHistory({}, 's');
  const unknown = { promptTokenCount: 200, cachedContentTokenCount: 0 };
  setGenAiUsageProvenance(unknown, { cachedInputTokensReported: false });
  h.request(60000, 10, 'x', false, unknown);
  h.request(60000, 9, 'x', false, {
    promptTokenCount: 100,
    cachedContentTokenCount: 90,
  });
  h.request(59999, 1, 'x', false, {
    promptTokenCount: 50,
    cachedContentTokenCount: 0,
  });
  h.request(180000, 1, 'x', true);
  expect(h.snapshot().usageHistory.minutes).toMatchObject([
    {
      startMs: 60000,
      requests: 3,
      cacheInput: 150,
      cached: 90,
      contextTokens: 200,
      durationMs: 20,
    },
    { startMs: 180000, errors: 1, cacheInput: 0 },
  ]);
});

it('keeps minute totals after raw span eviction and reports both limits', () => {
  const h = new UsageHistory({}, 's');
  for (let i = 1; i <= 121; i++) h.request(i * 60000, 1, 't', false);
  for (let i = 0; i < 201; i++) h.request(121 * 60000, 10, 't', false);
  for (let i = 0; i < 51; i++) h.beginTurn(String(i));
  const {
    usageHistory: u,
    executionSpans: s,
    executionSpansTruncated,
  } = h.snapshot();
  expect(u.minutes).toHaveLength(120);
  expect(u.minutes[0].startMs).toBe(120000);
  expect(u.minutes.at(-1)?.requests).toBe(202);
  expect(u.truncated).toBe(true);
  expect(u.turns).toHaveLength(50);
  expect(u.turns[0].turnId).toBe('1');
  expect(s).toHaveLength(200);
  expect(new Set(s.map((x) => x.id)).size).toBe(200);
  expect(executionSpansTruncated).toBe(true);
});

it('preserves overlaps and counts only exact turn matches', () => {
  const h = new UsageHistory({}, 's');
  h.beginTurn('t', 'p');
  h.span('tool', 2, 10, 't');
  h.span('agent', 3, 9, undefined, 'a');
  h.span('wait', 4, 5);
  h.span('wait', 8, 7);
  h.request(5, 3, 't', false);
  h.request(9, 4, 't', true);
  h.request(1, 50, 'private', false);
  for (const event of ['compression', 'modelChange', 'retry'] as const)
    h.mark(event);
  const stats = h.snapshot();
  expect(stats.executionSpans.slice(0, 3)).toMatchObject([
    { kind: 'tool', startMs: 2, endMs: 10, turnId: 't' },
    { kind: 'agent', agentId: 'a' },
    { kind: 'wait', startMs: 4, endMs: 5 },
  ]);
  expect(stats.executionSpans).toHaveLength(6);
  expect(stats.executionSpansTruncated).toBe(false);
  expect(stats.usageHistory.truncated).toBe(false);
  expect(stats.usageHistory.turns).toMatchObject([
    { requests: 2, errors: 1, tools: 1, slowestMs: 4, daemonPromptId: 'p' },
  ]);
  expect(JSON.stringify(stats)).not.toContain('private');
  expect(
    stats.usageHistory.minutes.reduce(
      (n, m) => n + m.retry + m.modelChange + m.compression,
      0,
    ),
  ).toBe(3);
});

it('beginWait captures entry-time agent and history, recording on finish', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const config = { getSessionId: () => 's' } as Config;
  const h = new UsageHistory(config, 's');
  let finish!: () => void;
  subagentIdentityContext.run({ type: 'Explore', id: 'a' }, () => {
    finish = h.beginWait();
  });
  // A new history replaces the registry entry and the ambient agent changes
  // after entry; the captured callback must still attribute to the entry-time
  // history instance and agent.
  new UsageHistory(config, 's');
  vi.setSystemTime(1500);
  subagentIdentityContext.run({ type: 'Explore', id: 'b' }, () => finish());
  expect(h.snapshot().executionSpans).toMatchObject([
    { kind: 'wait', startMs: 1000, endMs: 1500, agentId: 'a' },
  ]);
  const finishExplicit = h.beginWait('explicit');
  vi.setSystemTime(1600);
  finishExplicit();
  expect(h.snapshot().executionSpans.at(-1)).toMatchObject({
    kind: 'wait',
    startMs: 1500,
    endMs: 1600,
    agentId: 'explicit',
  });
  vi.useRealTimers();
});

it('logContentRetry excludes internal prompts from UsageHistory', () => {
  const config = {
    getSessionId: () => 's',
    getChatRecordingService: () => undefined,
    getUsageStatisticsEnabled: () => false,
  } as Config;
  const h = new UsageHistory(config, 's');
  logContentRetry(
    config,
    new ContentRetryEvent(1, 'EmptyStreamError', 100, 'm', 'forked_query'),
  );
  expect(h.snapshot().usageHistory.minutes).toEqual([]);
  logContentRetry(
    config,
    new ContentRetryEvent(1, 'EmptyStreamError', 100, 'm', 'user-turn-1'),
  );
  expect(h.snapshot().usageHistory.minutes[0]?.retry).toBe(1);
});
