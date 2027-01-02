/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi } from 'vitest';
import { render, act } from '@testing-library/react';

vi.mock('@opentui/core', () => {
  class Renderable {
    id = '';
    visible = true;
    isDestroyed = false;
    children: Renderable[] = [];
    getChildren() {
      return this.children;
    }
    findDescendantById(id: string): Renderable | undefined {
      for (const child of this.children) {
        if (child.id === id) return child;
        const found = child.findDescendantById(id);
        if (found) return found;
      }
      return undefined;
    }
  }
  class TextBufferRenderable extends Renderable {
    plainText = '';
  }
  class MarkdownRenderable extends Renderable {
    content = '';
  }
  class EditBufferRenderable extends TextBufferRenderable {}
  class TextareaRenderable extends EditBufferRenderable {}
  class SelectRenderable extends Renderable {}
  class TextTableRenderable extends Renderable {}
  return {
    SyntaxStyle: { fromStyles: () => ({}) },
    MouseButton: { LEFT: 0 },
    Renderable,
    TextBufferRenderable,
    MarkdownRenderable,
    EditBufferRenderable,
    TextareaRenderable,
    SelectRenderable,
    TextTableRenderable,
  };
});

const mocks = vi.hoisted(() => {
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text' || type === 'span') {
        const dom: Record<string, unknown> = key === undefined ? {} : { key };
        const source = (config ?? {}) as Record<string, unknown>;
        for (const name of ['fg', 'bg', 'borderColor', 'attributes']) {
          if (source[name] !== undefined) dom[`data-${name}`] = source[name];
        }
        if (source['ref'] !== undefined) dom['ref'] = source['ref'];
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          dom,
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }

  const renderer = {
    on: vi.fn(),
    off: vi.fn(),
    requestRender: vi.fn(),
  };
  return { buildJsxRuntime, renderer };
});

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react', () => ({ useRenderer: () => mocks.renderer }));

import { OpenTuiTranscriptView } from './transcript-view.js';
import type { LiveToolItem } from './live-session-model.js';
import { C } from './theme.js';
import { ToolCallStatus, type HistoryItem } from '../types.js';

const toolItem = (overrides: Partial<LiveToolItem> = {}): LiveToolItem => ({
  kind: 'tool',
  id: 't1',
  tool: 'run_shell_command',
  title: 'run_shell_command',
  output: '',
  done: false,
  ...overrides,
});

describe('OpenTuiTranscriptView autoApproval', () => {
  it('keeps the full approval label for a one-call compact group', () => {
    const group: HistoryItem = {
      type: 'tool_group',
      id: 1,
      tools: [
        {
          name: 'ReadFile',
          callId: 't1',
          description: 'file.txt',
          status: ToolCallStatus.Success,
          resultDisplay: '',
          confirmationDetails: undefined,
        },
      ],
    };
    const item = toolItem({
      tool: 'ReadFile',
      title: 'ReadFile',
      done: true,
      autoApproval: {
        id: 'review-1',
        source: 'classifier',
        result: 'approved',
        stages: [],
      },
    });
    const view = render(
      <OpenTuiTranscriptView
        items={[{ ...item, canonicalHistoryItem: group }]}
        availableWidth={120}
      />,
    );
    expect(view.container.textContent).toContain(
      'Auto · approved · classifier',
    );
    expect(view.container.textContent).not.toContain('Auto · 1/1');
    view.unmount();
  });

  it('summarizes only compact rows and keeps individual details on expansion', () => {
    const names = ['ReadFile', 'ReadFile', 'ReadFile', 'Shell'];
    const group: HistoryItem = {
      type: 'tool_group',
      id: 1,
      tools: names.map((name, i) => ({
        name,
        callId: `t${i}`,
        description: `file${i}`,
        status: ToolCallStatus.Success,
        resultDisplay: '',
        confirmationDetails: undefined,
      })),
    };
    const items = group.tools.map(({ name, callId }, i) => ({
      ...toolItem({
        id: callId,
        tool: name,
        title: name,
        done: true,
        autoApproval:
          i === 1
            ? undefined
            : {
                id: callId,
                source: 'classifier',
                stages: [],
                result: i === 2 ? 'fallback' : 'approved',
              },
      }),
      canonicalHistoryItem: group,
    }));
    const view = render(<OpenTuiTranscriptView items={items} />);
    expect(view.container.textContent).toContain(
      'Auto · 2/3 · 1 fallback · 1 approved',
    );
    expect(view.container.textContent?.match(/classifier/g)).toHaveLength(1);
    view.rerender(<OpenTuiTranscriptView items={items} thoughtsExpanded />);
    expect(
      view.container.textContent?.match(/Auto · approved · classifier/g),
    ).toHaveLength(2);
    expect(view.container.textContent).toContain(
      'Auto · fallback · classifier',
    );
    view.unmount();
  });

  it('reveals a compact group reviewing summary after the delay', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const group: HistoryItem = {
        type: 'tool_group',
        id: 1,
        tools: ['ReadFile', 'ReadFile'].map((name, i) => ({
          name,
          callId: `t${i}`,
          description: `file${i}`,
          status: ToolCallStatus.Success,
          resultDisplay: '',
          confirmationDetails: undefined,
        })),
      };
      const items = group.tools.map(({ name, callId }) => ({
        ...toolItem({ id: callId, tool: name, title: name, done: true }),
        canonicalHistoryItem: group,
        autoApproval: {
          id: `${callId}-review`,
          source: 'classifier' as const,
          result: 'reviewing' as const,
          stages: [
            {
              stage: 'fast' as const,
              model: 'fast-model',
              status: 'running' as const,
              startedAt: 10_000,
            },
          ],
        },
      }));
      const view = render(
        <OpenTuiTranscriptView items={items} availableWidth={100} />,
      );
      expect(view.container.textContent).not.toContain('Auto ·');
      act(() => vi.advanceTimersByTime(499));
      expect(view.container.textContent).not.toContain('Auto ·');
      act(() => vi.advanceTimersByTime(1));
      expect(view.container.textContent).toContain('Auto · 2/2 · 2 reviewing');
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps a future-dated reviewing reveal wait at 500ms', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const item = toolItem({
        autoApproval: {
          id: 'skewed-review',
          source: 'classifier',
          result: 'reviewing',
          stages: [
            {
              stage: 'fast',
              model: 'fast-model',
              status: 'running',
              startedAt: 70_000,
            },
          ],
        },
      });
      const view = render(
        <OpenTuiTranscriptView items={[item]} availableWidth={60} />,
      );
      expect(view.container.textContent).not.toContain('Auto · reviewing');
      act(() => vi.advanceTimersByTime(499));
      expect(view.container.textContent).not.toContain('Auto · reviewing');
      act(() => vi.advanceTimersByTime(1));
      expect(view.container.textContent).toContain('Auto · reviewing · fast');
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows delayed Auto review status and terminal metadata within a narrow width', () => {
    vi.useFakeTimers();
    const now = Date.now();
    const item = toolItem({
      autoApproval: {
        id: 'review-1',
        source: 'classifier',
        result: 'reviewing',
        stages: [
          {
            stage: 'fast',
            model: 'fast-model',
            status: 'running',
            startedAt: now,
          },
        ],
      },
    });
    const view = render(
      <OpenTuiTranscriptView items={[item]} availableWidth={40} />,
    );
    expect(view.container.textContent).not.toContain('Auto · reviewing');
    act(() => vi.advanceTimersByTime(500));
    expect(view.container.textContent).toContain('Auto · reviewing · fast');
    view.rerender(
      <OpenTuiTranscriptView
        items={[
          toolItem({
            done: true,
            autoApproval: {
              ...item.autoApproval!,
              result: 'approved',
              durationMs: 750,
              stages: [
                {
                  ...item.autoApproval!.stages[0],
                  status: 'completed',
                  durationMs: 300,
                  inputTokens: 0,
                },
              ],
            },
          }),
        ]}
        availableWidth={100}
      />,
    );
    expect(view.container.textContent).toContain('Auto · approved');
    expect(view.container.textContent).toContain('fast-model · input 0');
    view.unmount();
    vi.useRealTimers();
  });

  it('matches Ink visible and hidden rows for trailing-newline Auto output', () => {
    const output = `${Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join('\n')}\n`;
    const group: HistoryItem = {
      type: 'tool_group',
      id: 1,
      tools: [
        {
          name: 'run_shell_command',
          callId: 't1',
          description: 'run',
          status: ToolCallStatus.Success,
          resultDisplay: output,
          confirmationDetails: undefined,
        },
      ],
    };
    const item = toolItem({
      output,
      done: true,
      autoApproval: {
        id: 'review-newline',
        source: 'classifier',
        result: 'approved',
        stages: [],
      },
    });
    const view = render(
      <OpenTuiTranscriptView
        items={[{ ...item, canonicalHistoryItem: group }]}
        availableWidth={80}
        availableTerminalHeight={24}
      />,
    );
    const text = view.container.textContent ?? '';
    expect(text).not.toContain('lines hidden');
    expect(text).toContain('line-1');
    expect(text).toContain('line-100');
    const outputSpans = Array.from(
      view.container.querySelectorAll('span'),
    ).filter((span) => /^line-\d+$/.test(span.textContent ?? ''));
    expect(outputSpans).toHaveLength(100);
    view.unmount();
  });

  it('renders dim Auto summaries with the secondary palette color', () => {
    const group: HistoryItem = {
      type: 'tool_group',
      id: 1,
      tools: ['ReadFile', 'ReadFile'].map((name, i) => ({
        name,
        callId: `t${i}`,
        description: `file${i}`,
        status: ToolCallStatus.Success,
        resultDisplay: '',
        confirmationDetails: undefined,
      })),
    };
    const items = group.tools.map(({ name, callId }, i) => ({
      ...toolItem({
        id: callId,
        tool: name,
        title: name,
        done: true,
        ...(i === 0
          ? {
              autoApproval: {
                id: 'review-1',
                source: 'classifier' as const,
                result: 'approved' as const,
                stages: [],
              },
            }
          : {}),
      }),
      canonicalHistoryItem: group,
    }));
    const view = render(
      <OpenTuiTranscriptView items={items} availableWidth={120} />,
    );
    const summaryLine = Array.from(
      view.container.querySelectorAll('span'),
    ).find((span) => span.textContent?.startsWith('Auto · 1/2'));
    expect(summaryLine).toBeDefined();
    expect(summaryLine?.getAttribute('data-fg')).toBe(C.secondary);
    view.unmount();
  });

  it('uses the secondary palette color for a dim Auto row on a single card', () => {
    const group: HistoryItem = {
      type: 'tool_group',
      id: 1,
      tools: [
        {
          name: 'run_shell_command',
          callId: 't1',
          description: 'run',
          status: ToolCallStatus.Success,
          resultDisplay: '',
          confirmationDetails: undefined,
        },
      ],
    };
    const item = toolItem({
      output: '',
      done: true,
      autoApproval: {
        id: 'review-dim',
        source: 'policy',
        result: 'future' as never,
        stages: [],
      },
    });
    const view = render(
      <OpenTuiTranscriptView
        items={[{ ...item, canonicalHistoryItem: group }]}
        availableWidth={120}
      />,
    );
    const autoLine = Array.from(view.container.querySelectorAll('span')).find(
      (span) => span.textContent?.startsWith('Auto · '),
    );
    expect(autoLine).toBeDefined();
    expect(autoLine?.getAttribute('data-fg')).toBe(C.secondary);
    view.unmount();
  });
});
