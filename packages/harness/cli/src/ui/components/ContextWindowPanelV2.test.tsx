/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContextUsageReport } from '@qwen-code/core';
import {
  cleanup,
  renderWithProviders,
  type RenderWithProvidersInstance,
} from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js';
import {
  ContextWindowPanelV2,
  type ContextWindowSessionStats,
} from './ContextWindowPanelV2.js';

afterEach(cleanup);

const report: ContextUsageReport = {
  model: 'fixture-model',
  window: {
    sizeTokens: 128_000,
    usedTokens: 25_001,
    usedPercentage: 19.53,
    remainingTokens: 102_999,
    remainingPercentage: 80.47,
    freeTokens: 90_199,
    freePercentage: 70.47,
  },
  autoCompact: {
    thresholdTokens: 115_200,
    thresholdPercentage: 90,
    bufferTokens: 12_800,
    bufferPercentage: 10,
  },
  categories: [
    { id: 'system_prompt', displayName: 'System prompt', kind: 'used', tokens: 1_111, percentage: 0.868 },
    {
      id: 'system_tools', displayName: 'System tools', kind: 'used', tokens: 3_333, percentage: 2.604,
      items: [
        { label: 'Read tool', tokens: 2_001, percentage: 1.5633 },
        { label: 'Write tool', tokens: 1_332, percentage: 1.0406 },
      ],
    },
    { id: 'messages', displayName: 'Messages', kind: 'used', tokens: 20_557, percentage: 16.0602, items: [] },
    { id: 'free_space', displayName: 'Free space', kind: 'free', tokens: 90_199, percentage: 70.4679 },
    { id: 'auto_compact', displayName: 'Auto-compact buffer', kind: 'buffer', tokens: 12_800, percentage: 10 },
  ],
};

async function renderPanel(
  value = report,
  { columns = 80, rows = 24 } = {},
  expandTree = false,
  sessionStats?: ContextWindowSessionStats,
) {
  const onClose = vi.fn();
  const result = await renderWithProviders(
    <TerminalSizeContext.Provider value={{ columns, rows }}>
      <ContextWindowPanelV2
        report={value}
        expandTree={expandTree}
        sessionStats={sessionStats}
        onClose={onClose}
      />
    </TerminalSizeContext.Provider>,
    { width: columns },
  );
  await result.settleLayout();
  return { ...result, onClose };
}

async function press(result: RenderWithProvidersInstance, key: string) {
  act(() => result.stdin.write(key));
  await result.waitUntilReady();
}

function freezeReport(value: ContextUsageReport): ContextUsageReport {
  for (const category of value.categories) {
    category.items?.forEach(Object.freeze);
    if (category.items) Object.freeze(category.items);
    Object.freeze(category);
  }
  Object.freeze(value.categories);
  Object.freeze(value.window);
  Object.freeze(value.autoCompact);
  return Object.freeze(value);
}

describe('ContextWindowPanelV2', () => {
  it('shows absolute usage and two decimal places without a totalSource badge', async () => {
    const result = await renderPanel({
      ...report,
      window: { ...report.window, usedPercentage: 19.5 },
    });
    const frame = result.lastFrame();
    expect(frame).toContain('Model: fixture-model');
    expect(frame).toContain('128K context');
    expect(frame).toContain('Used: 25001 / 128000 tokens');
    expect(frame).toContain('19.50%');
    expect(frame).not.toContain('Source:');
    expect(frame).toContain('1111 tokens · 0.87%');
    expect(frame).toContain('3333 tokens · 2.60%');
    expect(frame).toContain('20557 tokens · 16.06%');
  });

  it('renders V1-style session stats at the bottom when supplied', async () => {
    const result = await renderPanel(report, { columns: 80, rows: 24 }, false, {
      messageCount: 12,
      promptCount: 4,
      toolCalls: { total: 5, succeeded: 4, failed: 1 },
      linesChanged: { added: 20, removed: 3 },
    });
    const frame = result.lastFrame();
    expect(frame).toContain('Session stats');
    expect(frame).toContain('Messages: 12 · Prompts: 4');
    expect(frame).toContain('Tool calls: 5 (4 ok / 1 fail)');
    expect(frame).toContain('Lines changed: +20 / -3');
  });

  it('renders a V1-style coloured legend with item counts, not a drill-down list', async () => {
    const result = await renderPanel();
    const frame = result.lastFrame();
    expect(frame).toContain('⊙');
    expect(frame).toContain('System tools');
    expect(frame).toContain('· 2 items');
    expect(frame).toContain('Usage by category');
    // Default legend hides item detail; no drill-down arrow.
    expect(frame).not.toContain('Read tool');
    expect(frame).not.toContain('›');
  });

  it('formats supplied over-100 values without capping or recalculating', async () => {
    const result = await renderPanel({
      ...report,
      window: { ...report.window, usedTokens: 129_581, usedPercentage: 101.235 },
      categories: [{ ...report.categories[0], tokens: 129_581, percentage: 101.235 }],
    });
    expect(result.lastFrame()).toContain('Used: 129581 / 128000 tokens');
    expect(result.lastFrame()).toContain('101.23%');
    expect(result.lastFrame()).toContain('129581 tokens · 101.23%');
    expect(result.lastFrame()).toContain('▓'.repeat(36));
  });

  it('expandTree flattens nested items with metadata under each category', async () => {
    const memoryItems = [
      { label: 'Injected memory', fileType: 'sdk_memory', scope: 'sdk', tokens: 200, percentage: 0.156 },
      { label: 'MEMORY.md', path: '/home/u/.qoder/memory/MEMORY.md', fileType: 'auto_memory', scope: 'user', tokens: 100, percentage: 0.078 },
      { label: 'Project rules', path: '/workspace/project/AGENTS.md', fileType: 'instruction', scope: 'project', tokens: 100, percentage: 0.078 },
    ];
    const skillItems = [
      { label: 'review', name: 'review', role: 'catalog', source: 'project', tokens: 50, percentage: 0.04 },
      { label: 'review', name: 'review', role: 'loaded', source: 'project', tokens: 350, percentage: 0.27 },
    ];
    const deferredItems = [{
      label: 'Deferred search', name: 'search', serverName: 'Search server', serverKey: 'search-server',
      tokens: 0, percentage: 0, referenceTokens: 456_789, isMcpGetCalled: false,
    }];
    const value: ContextUsageReport = {
      ...report,
      categories: [
        { id: 'skills', displayName: 'Skills', kind: 'used', tokens: 400, percentage: 0.31, items: skillItems },
        { id: 'memory_files', displayName: 'Memory files', kind: 'used', tokens: 400, percentage: 0.312, items: memoryItems },
        { id: 'mcp_tools_deferred', displayName: 'Deferred MCP tools', kind: 'deferred', tokens: 0, percentage: 0, referenceTokens: 456_789, items: deferredItems },
      ],
    };
    const collapsed = await renderPanel(value, { columns: 100, rows: 24 }, false);
    expect(collapsed.lastFrame()).toContain('ref 456789 tokens (not used)');
    const result = await renderPanel(value, { columns: 100, rows: 34 }, true);
    const frame = result.lastFrame();
    expect(frame).toContain('Usage by category (expanded)');
    expect(frame).toContain('catalog · project');
    expect(frame).toContain('loaded · project');
    expect(frame).toContain('└ Injected memory');
    expect(frame).toContain('SDK memory');
    expect(frame).toContain('user auto memory');
    expect(frame).toContain('└ Project rules');
    expect(frame).toContain('project rules');
    expect(frame).toContain('…/project/AGENTS.md');
    expect(frame).toContain('└ Deferred search');
    expect(frame).toContain('schema not loaded');
    expect(frame).toContain('Search server');
    expect(frame).toContain('Reference: 456789 tokens (not used)');
    expect(frame).not.toContain('undefined');
    expect(frame).not.toContain('Path:');
  });

  it('does not mutate frozen report data', async () => {
    const memoryItems = [{ label: 'Project rules', path: '/workspace/project/AGENTS.md', fileType: 'instruction', scope: 'project', tokens: 100, percentage: 0.078 }];
    const input = freezeReport({
      ...report,
      categories: [{
        id: 'memory_files', displayName: 'Memory', kind: 'used', tokens: 100, percentage: 0.078,
        items: memoryItems,
      }],
    });
    const before = JSON.stringify(input);
    const result = await renderPanel(input, {}, true);
    await press(result, '\x1b[B');
    await press(result, '\x1b');
    expect(JSON.stringify(input)).toBe(before);
  });

  it('Enter is consumed without drilling; Esc closes', async () => {
    const result = await renderPanel();
    await press(result, '\r');
    expect(result.lastFrame()).toContain('Usage by category');
    expect(result.lastFrame()).not.toContain('Read tool');
    expect(result.onClose).not.toHaveBeenCalled();
    await press(result, '\x1b');
    await waitFor(() => expect(result.onClose).toHaveBeenCalledTimes(1));
  });

  it('handles an empty report without letting Enter close anything', async () => {
    const result = await renderPanel({ ...report, categories: [] });
    expect(result.lastFrame()).toContain('No categories.');
    await press(result, '\r');
    expect(result.onClose).not.toHaveBeenCalled();
    await press(result, '\x1b');
    await waitFor(() => expect(result.onClose).toHaveBeenCalledTimes(1));
  });

  it.each([80, 32])('scrolls the expanded tree within a %s-column terminal', async (columns) => {
    const categories = Array.from({ length: 20 }, (_, index) => ({
      id: `category-${index}`,
      displayName: `Category ${index}`,
      kind: 'used' as const,
      tokens: index,
      percentage: index / 10,
      items: Array.from({ length: 10 }, (_, itemIndex) => ({
        label: `E${index}-${itemIndex}`,
        tokens: itemIndex,
        percentage: itemIndex / 100,
      })),
    }));
    const result = await renderPanel({ ...report, categories }, { columns, rows: 16 }, true);
    const assertFits = () => {
      const frame = result.lastFrame();
      expect(frame).toContain('Context');
      expect(frame.trimEnd().split('\n').length).toBeLessThanOrEqual(16);
      for (const line of frame.split('\n')) {
        expect(line.length).toBeLessThanOrEqual(columns);
      }
    };
    assertFits();
    expect(result.lastFrame()).toContain('Category 0');
    await press(result, '\x1b[F'); // End
    expect(result.lastFrame()).toContain('E19-9');
    assertFits();
    await press(result, '\x1b[H'); // Home
    expect(result.lastFrame()).toContain('Category 0');
    assertFits();
    await press(result, '\x1b');
    await waitFor(() => expect(result.onClose).toHaveBeenCalledTimes(1));
  });

  it('lets Ink truncate long wide-character labels in a narrow terminal', async () => {
    const result = await renderPanel({
      ...report,
      model: 'very-long-model-name-with-extra-details',
      categories: [{
        id: 'long', displayName: '超长分类名称以及更多说明超长分类名称以及更多说明', kind: 'used', tokens: 1_234, percentage: 1.2345,
        items: [{ label: '超长项目名称以及更多说明超长项目名称以及更多说明', tokens: 1_234, percentage: 1.2345 }],
      }],
    }, { columns: 32, rows: 16 }, true);
    expect(result.lastFrame()).toContain('1234');
    expect(result.lastFrame()).toContain('Esc close');
    expect(result.lastFrame()).not.toContain('undefined');
    expect(result.lastFrame().trimEnd().split('\n').length).toBeLessThanOrEqual(16);
  });
});