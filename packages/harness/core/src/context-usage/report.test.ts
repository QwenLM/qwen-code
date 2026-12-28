/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildContextUsageReport,
  buildContextUsageSummary,
  type ContextUsageReport,
  type ContextWindowBudget,
  type RawContextBuckets,
  type TokenAllocationStrategy,
} from './index.js';

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const bps = (percentage: number) => Math.round(percentage * 100);

function budget(overrides: Partial<ContextWindowBudget> = {}): ContextWindowBudget {
  return {
    model: 'test', sizeTokens: 100, usedTokens: 30,
    autoCompactThresholdTokens: 80, ...overrides,
  };
}

function raw(overrides: Partial<RawContextBuckets> = {}): RawContextBuckets {
  return {
    systemPromptTokens: 0, systemTools: [], mcpTools: [], mcpInstructions: [],
    skills: [], memoryFiles: [], customAgents: [], deferredSystemTools: [], deferredMcpTools: [],
    rawMessagesTokens: 0, ...overrides,
  };
}

function category(report: ContextUsageReport, id: string) {
  const result = report.categories.find((entry) => entry.id === id);
  expect(result).toBeDefined();
  if (!result) throw new Error(`Missing category: ${id}`);
  return result;
}

function checkConservation(report: ContextUsageReport) {
  const used = report.categories.filter((entry) => entry.kind === 'used');
  const remaining = report.categories.filter((entry) => entry.kind === 'free' || entry.kind === 'buffer');
  expect(sum(used.map((entry) => entry.tokens))).toBe(report.window.usedTokens);
  expect(sum(used.map((entry) => bps(entry.percentage)))).toBe(bps(report.window.usedPercentage));
  expect(sum(remaining.map((entry) => entry.tokens))).toBe(report.window.remainingTokens);
  expect(sum(remaining.map((entry) => bps(entry.percentage)))).toBe(bps(report.window.remainingPercentage));
  expect(sum(report.categories.map((entry) => bps(entry.percentage)))).toBe(
    report.window.usedTokens > report.window.sizeTokens ? bps(report.window.usedPercentage) : 10000,
  );
  for (const entry of report.categories) {
    expect(Number.isSafeInteger(entry.tokens)).toBe(true);
    expect(entry.tokens).toBeGreaterThanOrEqual(0);
    expect(entry.percentage).toBeGreaterThanOrEqual(0);
    if (entry.items) {
      expect(sum(entry.items.map((item) => item.tokens))).toBe(entry.tokens);
      expect(sum(entry.items.map((item) => bps(item.percentage)))).toBe(bps(entry.percentage));
      for (const item of entry.items) {
        expect(Number.isSafeInteger(item.tokens)).toBe(true);
        expect(item.tokens).toBeGreaterThanOrEqual(0);
        expect(item.percentage).toBeGreaterThanOrEqual(0);
      }
    }
  }
}

describe('buildContextUsageReport', () => {
  it('rounds the static budget before allocating four fractional leaves', () => {
    const report = buildContextUsageReport(budget({ usedTokens: 3 }), raw({
      systemTools: ['a', 'b', 'c', 'd'].map((name) => ({ name, label: name, rawTokens: 0.5 })),
      rawMessagesTokens: 0.25,
    }));
    expect(category(report, 'system_tools').tokens).toBe(2);
    expect(category(report, 'system_tools').items?.map((item) => item.tokens)).toEqual([1, 1, 0, 0]);
    expect(category(report, 'messages').tokens).toBe(1);
    checkConservation(report);
  });

  it.each([
    { systemPromptTokens: 2, rawMessagesTokens: 2, usedTokens: 3, expected: [2, 1] },
    { systemPromptTokens: 20, rawMessagesTokens: 10, usedTokens: 3, expected: [2, 1] },
    { systemPromptTokens: 20, rawMessagesTokens: 0, usedTokens: 3, expected: [3, 0] },
    { systemPromptTokens: 0, rawMessagesTokens: 0, usedTokens: 3, expected: [0, 3] },
  ])('allocates once when E or S exceeds T, or assigns residuals: %j', (test) => {
    const report = buildContextUsageReport(budget({ usedTokens: test.usedTokens }), raw(test));
    expect([category(report, 'system_prompt').tokens, category(report, 'messages').tokens]).toEqual(test.expected);
    checkConservation(report);
  });

  it('allocates T across static leaves when rawMessagesTokens is zero and static weight is positive', () => {
    const empty = buildContextUsageReport(budget({ usedTokens: 3 }), raw({ systemPromptTokens: 0.5 }));
    const withMessages = buildContextUsageReport(budget({ usedTokens: 3 }), raw({ systemPromptTokens: 0.5, rawMessagesTokens: 0.25 }));
    expect(category(empty, 'system_prompt').tokens).toBe(3);
    expect(category(empty, 'messages').tokens).toBe(0);
    expect(category(withMessages, 'system_prompt').tokens).toBe(1);
    expect(category(withMessages, 'messages').tokens).toBe(2);
    checkConservation(empty);
    checkConservation(withMessages);
  });

  it('zeros every used item for T=0', () => {
    const report = buildContextUsageReport(budget({ usedTokens: 0 }), raw({
      systemPromptTokens: 5, rawMessagesTokens: 20,
      skills: [{ name: 'review', label: 'review', role: 'loaded', rawTokens: 0.5 }],
    }));
    expect(report.window.usedPercentage).toBe(0);
    expect(report.categories.filter((entry) => entry.kind === 'used').every((entry) => entry.tokens === 0)).toBe(true);
    checkConservation(report);
  });

  it('allocates header bps before categories and items instead of independently rounding', () => {
    const report = buildContextUsageReport(budget({ sizeTokens: 6, usedTokens: 2, autoCompactThresholdTokens: 5 }), raw({
      systemTools: [
        { name: 'a', label: 'a', rawTokens: 0.5 },
        { name: 'b', label: 'b', rawTokens: 0.5 },
      ],
      rawMessagesTokens: 1,
    }));
    expect(report.window.usedPercentage).toBe(33.33);
    expect(category(report, 'system_tools').percentage).toBe(16.67);
    expect(category(report, 'messages').percentage).toBe(16.66);
    expect(category(report, 'system_tools').items?.map((item) => item.percentage)).toEqual([16.67, 0]);
    expect(report.window.remainingPercentage).toBe(66.67);
    expect(report.window.freePercentage).toBe(50);
    expect(report.autoCompact.bufferPercentage).toBe(16.67);
    checkConservation(report);
  });

  it.each([
    { usedTokens: 30, autoCompactThresholdTokens: 80, remaining: 70, free: 50, buffer: 20 },
    { usedTokens: 90, autoCompactThresholdTokens: 80, remaining: 10, free: 0, buffer: 10 },
    { usedTokens: 30, autoCompactThresholdTokens: 110, remaining: 70, free: 70, buffer: 0 },
    { usedTokens: 100, autoCompactThresholdTokens: 80, remaining: 0, free: 0, buffer: 0 },
    { usedTokens: 120, autoCompactThresholdTokens: 80, remaining: 0, free: 0, buffer: 0 },
  ])('shares summary/full window budgets: %j', (test) => {
    const input = budget(test);
    const report = buildContextUsageReport(input, raw({ systemPromptTokens: 2, rawMessagesTokens: 1 }));
    const { categories: _categories, ...summary } = report;
    expect(summary).toEqual(buildContextUsageSummary(input));
    expect(summary.window).toMatchObject({
      remainingTokens: test.remaining, freeTokens: test.free,
    });
    expect(summary.window).not.toHaveProperty('totalSource');
    expect(summary.autoCompact).toMatchObject({ bufferTokens: test.buffer, thresholdTokens: test.autoCompactThresholdTokens });
    expect(summary.window.usedPercentage).toBe(test.usedTokens);
    checkConservation(report);
  });

  it('omits the auto-compact category when the buffer is zero', () => {
    const noBuffer = buildContextUsageReport(budget({ autoCompactThresholdTokens: 100 }), raw({ systemPromptTokens: 2 }));
    expect(noBuffer.categories.some((entry) => entry.id === 'auto_compact')).toBe(false);
    expect(category(noBuffer, 'free_space').tokens).toBe(noBuffer.window.remainingTokens);
    const withBuffer = buildContextUsageReport(budget(), raw({ systemPromptTokens: 2 }));
    expect(category(withBuffer, 'auto_compact').tokens).toBeGreaterThan(0);
    checkConservation(noBuffer);
    checkConservation(withBuffer);
  });

  it('keeps deferred reference volumes separate and metadata intact', () => {
    const input = raw({
      systemPromptTokens: 2,
      mcpTools: [{ name: 'mcp__s__read', label: 'read', serverKey: 's', serverName: '服务', rawTokens: 2 }],
      memoryFiles: [{ label: 'SDK memory', fileType: 'sdk_memory', scope: 'sdk', rawTokens: 1 }],
      skills: [{ label: 'review', name: 'review', role: 'loaded', rawTokens: 1 }],
    });
    const without = buildContextUsageReport(budget(), input);
    const report = buildContextUsageReport(budget(), { ...input, deferredMcpTools: [
      { name: 'mcp__s__large', label: 'large', serverKey: 's', serverName: '服务', isMcpGetCalled: true, rawTokens: 10000.25 },
      { name: 'mcp__s__small', label: 'small', serverKey: 's', serverName: '服务', isMcpGetCalled: false, rawTokens: 7.75 },
    ] });
    expect(report.categories.filter((entry) => entry.kind !== 'deferred')).toEqual(without.categories);
    const deferred = category(report, 'mcp_tools_deferred');
    expect(deferred).toMatchObject({ tokens: 0, percentage: 0, referenceTokens: 10008 });
    expect(deferred.items?.map((item) => [item.tokens, item.percentage])).toEqual([[0, 0], [0, 0]]);
    expect(category(report, 'mcp_tools').items?.[0]).toMatchObject({ serverKey: 's', serverName: '服务' });
    expect(category(report, 'memory_files').items?.[0]).not.toHaveProperty('path');
    expect(category(report, 'skills').items?.[0]).not.toHaveProperty('source');
    checkConservation(report);
  });

  it('keeps built-in and MCP references out of every used budget', () => {
    const data = raw({ systemPromptTokens: 2, rawMessagesTokens: 4 });
    const baseline = buildContextUsageReport(budget(), data);
    expect(baseline.categories.some((entry) => entry.kind === 'deferred')).toBe(false);
    const deferredSystemTools = [
      { name: 'NotebookEdit', label: 'NotebookEdit', rawTokens: 10000.25 },
      { name: 'CronCreate', label: 'CronCreate', rawTokens: 7.75 },
    ];
    const report = buildContextUsageReport(budget(), {
      ...data, deferredSystemTools,
      deferredMcpTools: [{ name: 'mcp__s__read', label: 'read', serverKey: 's', serverName: 'Server', isMcpGetCalled: false, rawTokens: 20000 }],
    });
    expect(report.categories.filter((entry) => entry.kind !== 'deferred')).toEqual(baseline.categories);
    expect(report.window).toEqual(baseline.window);
    expect(report.autoCompact).toEqual(baseline.autoCompact);
    const deferred = category(report, 'system_tools_deferred');
    expect(deferred).toMatchObject({ kind: 'deferred', tokens: 0, percentage: 0, referenceTokens: 10008 });
    expect(deferred.items).toEqual([
      { name: 'CronCreate', label: 'CronCreate', tokens: 0, percentage: 0, referenceTokens: 8 },
      { name: 'NotebookEdit', label: 'NotebookEdit', tokens: 0, percentage: 0, referenceTokens: 10000 },
    ]);
    const reversed = buildContextUsageReport(budget(), { ...data, deferredSystemTools: [...deferredSystemTools].reverse() });
    expect(category(reversed, 'system_tools_deferred')).toEqual(deferred);
    checkConservation(report);
  });

  it('uses stable metadata ordering without changing inputs', () => {
    const tools = ['c', 'a', 'b'].map((name) => ({ name, label: name, rawTokens: 0.5 }));
    const input = raw({ systemTools: tools });
    const before = structuredClone(input);
    const report = buildContextUsageReport(budget({ usedTokens: 1 }), input);
    expect(report).toEqual(buildContextUsageReport(budget({ usedTokens: 1 }), { ...input, systemTools: [...tools].reverse() }));
    expect(input).toEqual(before);
  });

  it.each([NaN, Infinity, -1])('rejects invalid weights: %s', (weight) => {
    expect(() => buildContextUsageReport(budget(), raw({ systemPromptTokens: weight }))).toThrow('weights');
    expect(() => buildContextUsageReport(budget(), raw({ rawMessagesTokens: weight }))).toThrow('weights');
  });

  it.each([0, -1, 1.5, Infinity])('rejects invalid window sizes: %s', (sizeTokens) => {
    expect(() => buildContextUsageSummary(budget({ sizeTokens }))).toThrow();
  });

  it('conserves integer tokens and hierarchical bps for 1000 deterministic cases', () => {
    let state = 0x5eed;
    const next = (max: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % max;
    };
    for (let iteration = 0; iteration < 1000; iteration++) {
      const inputBudget = budget({
        sizeTokens: next(10000) + 1, usedTokens: next(15000),
        autoCompactThresholdTokens: next(12000),
      });
      const hasMessages = next(5) !== 0;
      const input = raw({
        systemPromptTokens: next(2000) / 4,
        systemTools: Array.from({ length: next(8) }, (_, i) => ({ name: `tool-${i}`, label: `tool-${i}`, rawTokens: next(4000) / 4 })),
        skills: Array.from({ length: next(4) }, (_, i) => ({ name: `skill-${i}`, label: `skill-${i}`, role: 'loaded', rawTokens: next(2000) / 4 })),
        rawMessagesTokens: hasMessages ? next(10000) / 4 : 0,
      });
      const report = buildContextUsageReport(inputBudget, input);
      const { categories: _categories, ...summary } = report;
      expect(summary).toEqual(buildContextUsageSummary(inputBudget));
      checkConservation(report);
    }
  });

  it('allows swapping the E-vs-T token allocation policy without rewriting bps conservation', () => {
    const allToMessages: TokenAllocationStrategy = ({ usedTokens, staticWeights }) => ({
      leafTokens: staticWeights.map(() => 0),
      messageTokens: usedTokens,
    });
    const report = buildContextUsageReport(
      budget({ usedTokens: 40 }),
      raw({ systemPromptTokens: 25, rawMessagesTokens: 15 }),
      allToMessages,
    );
    expect(category(report, 'system_prompt').tokens).toBe(0);
    expect(category(report, 'messages').tokens).toBe(40);
    checkConservation(report);
  });
});
