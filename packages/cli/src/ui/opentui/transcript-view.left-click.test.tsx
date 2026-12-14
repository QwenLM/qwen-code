/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';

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
        if (source['onMouseUp'] !== undefined) {
          dom['onMouseUp'] = source['onMouseUp'];
        }
        if (source['ref'] !== undefined) {
          dom['ref'] = source['ref'];
        }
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

  function createFakeRenderer() {
    const handlers = new Map<string, Set<() => void>>();
    const listeners = (event: string): Set<() => void> => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      return set;
    };
    return {
      on: (event: string, fn: () => void) => void listeners(event).add(fn),
      off: (event: string, fn: () => void) => void listeners(event).delete(fn),
      requestRender: vi.fn(),
      emit: (event: string) => {
        for (const fn of [...listeners(event)]) fn();
      },
    };
  }

  return { buildJsxRuntime, renderer: createFakeRenderer() };
});

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react', () => ({ useRenderer: () => mocks.renderer }));

import { OpenTuiTranscriptView } from './transcript-view.js';
import type { LiveThinkingItem, LiveToolItem } from './live-session-model.js';

const toolItem = (overrides: Partial<LiveToolItem> = {}): LiveToolItem => ({
  kind: 'tool',
  id: 't1',
  tool: 'run_shell_command',
  title: 'run_shell_command',
  output: '',
  done: false,
  ...overrides,
});

describe('OpenTuiTranscriptView click buttons', () => {
  it('expands a thought or tool card on left-click only, not on the right-click that pastes', () => {
    const thought: LiveThinkingItem[] = [
      {
        kind: 'thinking',
        id: 'th1',
        text: 'BODY',
        done: true,
        durationMs: 12_000,
      },
    ];
    const view = render(<OpenTuiTranscriptView items={thought} />);
    const head = () => view.getByText(/Thought for 12s/);
    fireEvent.mouseUp(head(), { button: 2 });
    expect(view.container.querySelector('markdown')).toBeNull();
    fireEvent.mouseUp(head(), { button: 0 });
    expect(view.container.querySelector('markdown')).not.toBeNull();
    view.unmount();

    const tool = render(
      <OpenTuiTranscriptView
        items={[toolItem({ description: 'echo HI', done: true })]}
        showToolCallDetails={false}
      />,
    );
    const toolHead = () => tool.getByText(/click to expand/);
    fireEvent.mouseUp(toolHead(), { button: 2 });
    expect(tool.container.textContent).toContain('click to expand');
    fireEvent.mouseUp(toolHead(), { button: 0 });
    expect(tool.container.textContent).not.toContain('click to expand');
  });
});
