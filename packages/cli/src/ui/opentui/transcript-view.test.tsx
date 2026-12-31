/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Mount coverage for the transcript view's review-round behaviors: an
 * awaiting-approval card keeps its (capped) description — the confirmation
 * dialog does not carry the payload for every type, so an MCP call stays
 * approvable with its arguments on screen — the `!` shell row carries ink's
 * `$ ` prefix, and `ui.showToolCallArgs` adds ink's inline arguments row
 * under the card header.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import { AgentStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';

// theme.ts builds a SyntaxStyle at module scope, which needs the OpenTUI
// native FFI — unavailable in the test runtime. Stub the graphics surface.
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
  /** How many opentui elements the JSX runtime has been asked for. A frame that
   *  measures nothing new must leave this alone — a re-render is the observable
   *  cost of a spurious one. */
  let rendered = 0;
  // The components carry the @opentui/react JSX import source; map its
  // primitive elements to DOM nodes so @testing-library/react can mount them.
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      rendered++;
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text' || type === 'span') {
        // jsdom drops unknown props, so the colour-bearing opentui attributes
        // are surfaced as data-* for assertions to pin.
        const dom: Record<string, unknown> = key === undefined ? {} : { key };
        const source = (config ?? {}) as Record<string, unknown>;
        for (const name of ['fg', 'bg', 'borderColor', 'attributes']) {
          if (source[name] !== undefined) dom[`data-${name}`] = source[name];
        }
        if (
          typeof source['id'] === 'string' &&
          source['id'].startsWith('screen-reader-')
        )
          dom['data-id'] = source['id'];
        if (source['flexDirection'] !== undefined) {
          dom['data-direction'] = source['flexDirection'];
        }
        for (const name of ['width', 'height']) {
          if (source[name] !== undefined) {
            dom[`data-${name}`] = String(source[name]);
          }
        }
        if (source['ref'] !== undefined) {
          // The transcript's windowing hangs off the root element it is handed
          // here, so the ref has to survive the mapping to a DOM node.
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

  /** Stand-in for the OpenTUI renderer: a bare event target, so a test can fire
   *  the `frame` event the windowing measures and samples on. */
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
      count: (event: string) => listeners(event).size,
    };
  }

  const renderer = createFakeRenderer();
  return {
    buildJsxRuntime,
    renderer,
    renders: () => rendered,
    countRender: () => void rendered++,
    resetRenders: () => void (rendered = 0),
  };
});

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// Without a scroll host the transcript falls back to a bottom-anchored window
// sized from `availableTerminalHeight`, which is what the mount tests assert on.
// `OpenTuiTranscriptView scroll host` below installs one.
vi.mock('@opentui/react', () => ({ useRenderer: () => mocks.renderer }));

import {
  OpenTuiTranscriptView,
  type TranscriptViewProps,
} from './transcript-view.js';
import * as modRowHooks from '../hooks/use-mod-row.js';
import * as interactiveModSession from '../../services/interactive-mod-session.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ModAssistantMessageProps } from '@qwen-code/qwen-code-core/mods/render-tree.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import { C } from './theme.js';
import {
  foldLiveEvent,
  snapshotCanonicalHistory,
} from './live-session-model.js';
import {
  projectHistoryToStreamEvents,
  projectItemToStreamEvent,
} from './item-projection.js';
import { ToolCallStatus, type HistoryItem } from '../types.js';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import { MAX_MOUNTED_ITEMS } from './transcript-window.js';
import { wrappedRows } from './dialogs-core.js';
import { EventEmitter } from 'node:events';
import {
  Renderable,
  TextBufferRenderable,
  MarkdownRenderable,
} from '@opentui/core';
import { ScreenReaderPresentation } from './screen-reader-presentation.js';
import { ScreenReaderOutputWriter } from './a11y-screen-reader.js';
import type {
  LiveAssistantItem,
  LiveHistoryItem,
  LiveThinkingItem,
  LiveToolItem,
} from './live-session-model.js';

const toolItem = (overrides: Partial<LiveToolItem> = {}): LiveToolItem => ({
  kind: 'tool',
  id: 't1',
  tool: 'run_shell_command',
  title: 'run_shell_command',
  output: '',
  done: false,
  ...overrides,
});

describe('OpenTuiTranscriptView', () => {
  it('shows the exact executing shell focus hint and removes it from completed or unrelated cards', () => {
    const view = render(
      <OpenTuiTranscriptView items={[toolItem()]} activeShellCallId="t1" />,
    );
    expect(view.container.textContent).toContain('(ctrl+f to focus)');
    expect(view.container.textContent).not.toContain('(Focused)');
    view.rerender(
      <OpenTuiTranscriptView
        items={[toolItem()]}
        activeShellCallId="t1"
        focusedShellCallId="t1"
      />,
    );
    expect(view.container.textContent).toContain('(Focused)');
    expect(view.container.textContent).not.toContain('(ctrl+f to focus)');
    view.rerender(
      <OpenTuiTranscriptView
        items={[toolItem({ done: true })]}
        activeShellCallId="t1"
        focusedShellCallId="t1"
      />,
    );
    expect(view.container.textContent).not.toContain('(Focused)');
    view.rerender(
      <OpenTuiTranscriptView
        items={[toolItem()]}
        activeShellCallId="other"
        focusedShellCallId="other"
      />,
    );
    expect(view.container.textContent).not.toContain('(Focused)');
    expect(view.container.textContent).not.toContain('(ctrl+f to focus)');
    view.unmount();
  });

  it('keeps replayed batches with the same wire call ID in distinct height slots', () => {
    const group = (id: number, result: string): HistoryItem => ({
      id,
      type: 'tool_group',
      batchId: `batch-${id}`,
      tools: [
        {
          callId: 'same-wire',
          name: 'run_shell_command',
          description: 'owned command',
          status: ToolCallStatus.Success,
          resultDisplay: result,
          confirmationDetails: undefined,
        },
      ],
    });
    const history = [
      group(1, 'first replay result'),
      group(2, 'second replay result'),
    ];
    const items = projectHistoryToStreamEvents(history, {}).reduce<
      readonly LiveHistoryItem[]
    >(foldLiveEvent, []);
    const cards = items.filter((item) => item.kind === 'tool');
    expect(cards).toHaveLength(2);
    expect(new Set(cards.map((item) => item.renderId)).size).toBe(2);
    expect(cards.every((item) => item.renderId !== undefined)).toBe(true);
    expect(snapshotCanonicalHistory(items)).toEqual(history);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const view = render(<OpenTuiTranscriptView items={items} />);
      expect(view.container.textContent).toContain('first replay result');
      expect(view.container.textContent).toContain('second replay result');
      expect(
        errors.mock.calls.filter((args) =>
          args.some(
            (value) => typeof value === 'string' && /same key/i.test(value),
          ),
        ),
      ).toEqual([]);
      view.unmount();
    } finally {
      errors.mockRestore();
    }
  });
  it('keeps separate mounted tool cards when batches reuse a provider call ID', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const view = render(
        <OpenTuiTranscriptView
          items={[
            toolItem({ done: true, success: true, output: 'earlier result' }),
            toolItem({
              renderId: 'next-batch',
              confirm: 'pending',
              description: 'next approval',
            }),
          ]}
          awaitingCallId="t1"
        />,
      );
      expect(view.container.textContent).toContain('earlier result');
      expect(view.container.textContent).toContain('next approval');
      expect(
        errors.mock.calls.filter((args) =>
          args.some(
            (value) => typeof value === 'string' && /same key/i.test(value),
          ),
        ),
      ).toEqual([]);
      view.unmount();
    } finally {
      errors.mockRestore();
    }
  });
  it('matches Ink retry wording while the countdown advances', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    let view: ReturnType<typeof render> | undefined;
    try {
      const retry: LiveHistoryItem = {
        kind: 'retry',
        id: 'retry-wording',
        attempt: 1,
        maxRetries: 10,
        delayMs: 5_000,
        startedAt: Date.now(),
      };
      view = render(<OpenTuiTranscriptView items={[retry]} />);
      expect(view.container.textContent).toContain(
        'Rate limit exceeded. Please wait and try again.',
      );
      expect(view.container.textContent).toContain(
        '↻ Retrying in 5 seconds… (attempt 1/10)',
      );
      act(() => vi.advanceTimersByTime(1_000));
      expect(view.container.textContent).toContain(
        '↻ Retrying in 4 seconds… (attempt 1/10)',
      );
      expect(view.container.textContent).not.toContain('Retrying in 5');
      view.rerender(
        <OpenTuiTranscriptView
          items={[
            {
              ...retry,
              attempt: 2,
              maxRetries: 3,
              message: 'PROVIDER RETRY REASON',
            },
          ]}
        />,
      );
      expect(view.container.textContent).toContain('PROVIDER RETRY REASON');
      expect(view.container.textContent).not.toContain(
        'Rate limit exceeded. Please wait and try again.',
      );
      expect(view.container.textContent).toContain(
        '↻ Retrying in 4 seconds… (attempt 2/3)',
      );
    } finally {
      view?.unmount();
      vi.useRealTimers();
    }
  });

  it('shows allowlisted apiErrorDetail on a compaction failure row', () => {
    const item: LiveHistoryItem = {
      kind: 'compaction',
      id: 'cmp-detail',
      compression: {
        isPending: false,
        originalTokenCount: 100,
        newTokenCount: 100,
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
        apiErrorDetail: 'HTTP 429 (rate-limit)',
      },
    };
    const view = render(<OpenTuiTranscriptView items={[item]} />);
    expect(view.container.textContent).toContain('HTTP 429 (rate-limit)');
    view.unmount();
  });

  it('filters restored suppression only at display time, including full-detail mode', () => {
    const hidden: LiveHistoryItem = {
      kind: 'user',
      id: 'hidden',
      text: 'HIDDEN TURN',
      display: { suppressOnRestore: true },
    };
    const summary: LiveHistoryItem = {
      kind: 'info',
      id: 'summary',
      text: 'COLLAPSED SUMMARY',
      display: { kind: 'collapse-summary' },
    };
    const view = render(<OpenTuiTranscriptView items={[hidden, summary]} />);
    expect(view.container.textContent).not.toContain('HIDDEN TURN');
    expect(view.container.textContent).toContain('COLLAPSED SUMMARY');
    view.rerender(
      <OpenTuiTranscriptView items={[hidden, summary]} thoughtsExpanded />,
    );
    expect(view.container.textContent).not.toContain('HIDDEN TURN');
    view.rerender(
      <OpenTuiTranscriptView items={[{ ...hidden, display: undefined }]} />,
    );
    expect(view.container.textContent).toContain('HIDDEN TURN');
    expect(view.container.textContent).not.toContain('COLLAPSED SUMMARY');
  });

  it('uses resumed read detail only in full-detail mode and sanitizes raw controls', () => {
    const item = toolItem({
      tool: 'read_file',
      done: true,
      output: 'summary only',
      detailedDisplay: 'FULL\u001b[31m CONTENT\u0007',
    });
    const view = render(
      <OpenTuiTranscriptView items={[item]} thoughtsExpanded={false} />,
    );
    expect(view.container.textContent).toContain('summary only');
    expect(view.container.textContent).not.toContain('FULL');
    view.rerender(<OpenTuiTranscriptView items={[item]} thoughtsExpanded />);
    expect(view.container.textContent).toContain('FULL\\u001b[31m CONTENT');
    expect(view.container.textContent).not.toContain('summary only');
    expect(view.container.textContent).not.toContain('\u001b');
    expect(view.container.textContent).not.toContain('\u0007');
  });

  it('keeps a pending MCP-shaped card description visible (R1-10)', () => {
    // An MCP confirmation dialog shows only the server and tool names — no
    // args — so the card is the only surface that carries the arguments.
    const { container } = render(
      <OpenTuiTranscriptView
        awaitingCallId="t1"
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description: '{"path":"/x","content":"SECRET_PAYLOAD"}',
            confirm: 'pending',
          }),
        ]}
      />,
    );
    expect(container.textContent).toContain('SECRET_PAYLOAD');
    expect(container.textContent).toContain('←');
  });

  it('keeps a long pending payload approvable and caps it once settled (R5-9)', () => {
    // The settled 5-row cap would hide exactly the tail of the payload the
    // user is being asked to approve, so a pending card budgets its own
    // (bounded) rows; the cap applies again once the call settles. Two
    // separate renders: siblings in one render would share the container and
    // defeat the absent assertion. Rendered at an 80-row viewport — the
    // pending budget shrinks with the terminal, and at the 24-row default it
    // degenerates to the settled cap.
    const description =
      '{"path":"/x","content":"' + 'x'.repeat(600) + 'TAIL_MARKER"}';
    const pending = render(
      <OpenTuiTranscriptView
        availableTerminalHeight={80}
        awaitingCallId="t1"
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description,
            confirm: 'pending',
          }),
        ]}
      />,
    );
    expect(pending.container.textContent).toContain('TAIL_MARKER');
    expect(pending.container.textContent).toContain('←');
    pending.unmount();

    const settled = render(
      <OpenTuiTranscriptView
        availableTerminalHeight={80}
        awaitingCallId="t1"
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description,
            confirm: 'approved',
          }),
        ]}
      />,
    );
    expect(settled.container.textContent).not.toContain('TAIL_MARKER');
    expect(settled.container.textContent).not.toContain('←');
    expect(settled.container.textContent).toContain('... last');
  });

  it('caps a huge pending payload so the dialog below fits the viewport', () => {
    // The confirmation dialog renders in flow beneath the transcript on a
    // fixed alt-screen viewport: a pending card left at the ink-parity
    // history cap (320 rows at h=80) pushed the dialog's hidden-lines label
    // and ctrl-s hint off screen (mem0 e2e regression). The pending budget
    // must engage and summarize the payload's tail.
    const description =
      '{"path":"/x","content":"' + 'y'.repeat(4000) + 'PAYLOAD_TAIL"}';
    const { container } = render(
      <OpenTuiTranscriptView
        availableTerminalHeight={80}
        awaitingCallId="t1"
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description,
            confirm: 'pending',
          }),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('... last');
    expect(text).not.toContain('PAYLOAD_TAIL');
    expect(text).toContain('←');
  });

  it('yields pending rows for expandable confirmations and keeps full budget for mcp (mem0 e2e)', () => {
    // At 110 cols (108 content, nameCols=20) and h=80, ~4k chars wraps to 38
    // rows (> CONFIRMATION_MAX_BODY_ROWS). Expandable `info` yields to 16 rows
    // (1600 cols: HEAD_MARKER visible, MID_MARKER hidden; 1-row reserve drift
    // exposes MID_MARKER at 1708). Non-expandable `mcp` keeps 37 rows (3868).
    const description =
      '{"content":"' +
      'a'.repeat(1450) +
      'HEAD_MARKER' +
      'b'.repeat(147) +
      'MID_MARKER' +
      'c'.repeat(1870) +
      'DEEP_MARKER' +
      'd'.repeat(500) +
      '"}';
    const renderPending = (confirmType: 'info' | 'mcp') => {
      const view = render(
        <OpenTuiTranscriptView
          availableWidth={110}
          availableTerminalHeight={80}
          awaitingCallId="t1"
          items={[
            toolItem({
              tool: 'mcp__fs__write_file',
              description,
              confirm: 'pending',
              confirmType,
            }),
          ]}
        />,
      );
      const text = view.container.textContent ?? '';
      view.unmount();
      return text;
    };
    const infoText = renderPending('info');
    expect(infoText).toContain('←');
    expect(infoText).toContain('... last');
    expect(infoText).toContain('HEAD_MARKER');
    expect(infoText).not.toContain('MID_MARKER');

    const mcpText = renderPending('mcp');
    expect(mcpText).toContain('←');
    expect(mcpText).toContain('... last');
    expect(mcpText).toContain('HEAD_MARKER');
    expect(mcpText).toContain('MID_MARKER');
    expect(mcpText).toContain('DEEP_MARKER');
  });

  it('folds newlines in a live description before the cap measures it (R6-2)', () => {
    // A live shell command can carry embedded newlines: each renders a
    // physical row while costing zero columns in capToolCardDescription's
    // math, so a many-line command slipped under the 5-row budget and the
    // card flooded the column. The cap must measure the same folded text
    // the render prints.
    const multiLine = Array.from(
      { length: 10 },
      (_, i) => `cmd-${i}-aaaaaaaaaaaaaaaa`,
    ).join('\n');
    const { container } = render(
      <OpenTuiTranscriptView
        items={[toolItem({ description: multiLine, confirm: 'approved' })]}
      />,
    );
    expect(container.textContent).not.toContain('\n');
    expect(container.textContent).toContain('cmd-0-aaaaaaaaaaaaaaaa');
  });

  it('shows the description once approval resolves or the call is done', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={[
          toolItem({ description: 'echo visible now', confirm: 'approved' }),
          toolItem({
            description: 'done shows too',
            confirm: 'pending',
            done: true,
          }),
        ]}
      />,
    );
    expect(container.textContent).toContain('echo visible now');
    expect(container.textContent).toContain('done shows too');
  });

  describe("ink's inline arguments row (ui.showToolCallArgs)", () => {
    const argsItem = (overrides: Partial<LiveToolItem> = {}) =>
      toolItem({
        tool: 'write_file',
        title: 'write_file',
        args: '{"file_path":"/x","content":"ARGS_ROW_MARKER"}',
        confirm: 'approved',
        done: true,
        ...overrides,
      });

    it('stays off unless the setting is enabled', () => {
      const { container } = render(
        <OpenTuiTranscriptView items={[argsItem()]} />,
      );
      // ink reads the same setting; off is the schema default, so the header
      // alone carries the call (the file path is ink's description).
      expect(container.textContent).not.toContain('ARGS_ROW_MARKER');
    });

    it('draws the raw JSON on its own line under the header', () => {
      const { container } = render(
        <OpenTuiTranscriptView
          items={[argsItem({ description: 'HEADER_ROW_MARKER' })]}
          showToolCallArgs
        />,
      );
      const text = container.textContent ?? '';
      expect(text).toContain('{"file_path":"/x","content":"ARGS_ROW_MARKER"}');
      // The row follows the header it belongs to, not the card body. The header
      // is named by its own marker: the tool name this fixture passes is mapped
      // to a display name before it is drawn, so ordering against it would
      // compare two absent strings.
      expect(text.indexOf('ARGS_ROW_MARKER')).toBeGreaterThan(
        text.indexOf('HEADER_ROW_MARKER'),
      );
    });

    it('skips the row when the header already prints the args (MCP dedup)', () => {
      const json = '{"path":"/x","content":"SECRET_PAYLOAD"}';
      const payloadRows = (text: string) =>
        text.match(/SECRET_PAYLOAD/g)?.length ?? 0;
      const deduped = render(
        <OpenTuiTranscriptView
          items={[
            argsItem({
              tool: 'mcp__fs__write_file',
              description: json,
              args: json,
            }),
          ]}
          showToolCallArgs
        />,
      );
      // MCP tools describe themselves as their own arguments, so both surfaces
      // would print the same payload.
      expect(payloadRows(deduped.container.textContent ?? '')).toBe(1);
      deduped.unmount();

      // Positive control: a header that carries the payload without *being* it
      // keeps both lines, so the one above is the dedup dropping the row — not
      // the row failing to render at all.
      const other = render(
        <OpenTuiTranscriptView
          items={[
            argsItem({
              tool: 'mcp__fs__write_file',
              description: `write_file ${json}`,
              args: json,
            }),
          ]}
          showToolCallArgs
        />,
      );
      expect(payloadRows(other.container.textContent ?? '')).toBe(2);
    });

    it('caps the row at two wrapped rows and names ctrl+o as the valve', () => {
      // ink bounds the row against the header's inner width (80 columns minus
      // the status glyph), so a WriteFile `content` arg cannot bury the
      // conversation; the marker advertises what ctrl+O reveals.
      const json = '{"file_path":"/x","content":"' + 'z'.repeat(400) + 'TAIL"}';
      const { container } = render(
        <OpenTuiTranscriptView
          items={[argsItem({ args: json })]}
          showToolCallArgs
        />,
      );
      const text = container.textContent ?? '';
      expect(text).toContain('… +');
      expect(text).toContain('chars (ctrl+o)');
      expect(text).not.toContain('TAIL');
    });

    it("uncaps the row on ink's ctrl+O full-detail flag", () => {
      const json = '{"file_path":"/x","content":"' + 'z'.repeat(400) + 'TAIL"}';
      const { container } = render(
        <OpenTuiTranscriptView
          items={[argsItem({ args: json })]}
          showToolCallArgs
          thoughtsExpanded
        />,
      );
      const text = container.textContent ?? '';
      expect(text).toContain('TAIL');
      expect(text).not.toContain('ctrl+o)');
    });
  });

  it("marks only the first awaiting call with ink's ← indicator", () => {
    // ink's TrailingIndicator sits on `toolAwaitingApproval`, the first call in
    // confirming status — opentui renders only that card's dialog, so arrows on
    // every pending row would point at calls with nothing on screen to answer.
    const { container } = render(
      <OpenTuiTranscriptView
        awaitingCallId="t1"
        items={[
          toolItem({ description: 'echo one', confirm: 'pending' }),
          toolItem({
            id: 't2',
            description: 'echo two',
            confirm: 'pending',
          }),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text.split('←')).toHaveLength(2);
    expect(text.indexOf('←')).toBeLessThan(text.indexOf('echo two'));
  });

  it('marks the awaiting call the queue names, not the first pending row', () => {
    // A PreToolUse `ask` hook re-arms a call that already left the queue: it is
    // appended behind the call still waiting, while its own card goes back to
    // pending where it sits in the transcript. The dialog on screen is the
    // queue's head, so that is the card carrying the arrow.
    const { container } = render(
      <OpenTuiTranscriptView
        awaitingCallId="t2"
        items={[
          toolItem({ description: 'echo one', confirm: 'pending' }),
          toolItem({
            id: 't2',
            description: 'echo two',
            confirm: 'pending',
          }),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text.split('←')).toHaveLength(2);
    expect(text.indexOf('←')).toBeGreaterThan(text.indexOf('echo two'));
  });

  it('draws no arrow on a card whose call has finished', () => {
    // The marker needs the card to be a pending, unfinished tool row, not only
    // the one the queue names: a call that has already run draws no arrow even
    // while its card still reads pending. Every other case here leaves `done`
    // at the helper's false, so this is that term's only witness.
    const { container } = render(
      <OpenTuiTranscriptView
        awaitingCallId="t1"
        items={[
          toolItem({
            description: 'echo done',
            confirm: 'pending',
            done: true,
          }),
        ]}
      />,
    );
    expect(container.textContent).not.toContain('←');
    expect(container.textContent).toContain('echo done');
  });

  it('bolds only the tool name, leaving the status glyph at ink’s weight', () => {
    const { container } = render(
      <OpenTuiTranscriptView items={[toolItem({ tool: 'custom-tool' })]} />,
    );
    const name = [...container.querySelectorAll('span')]
      .filter((row) => (row.textContent ?? '').includes('custom-tool'))
      .pop();
    expect(name).toBeDefined();
    const glyph = name
      ?.closest('div[data-direction="row"]')
      ?.querySelector('div > span');
    expect(glyph?.textContent?.trim()).not.toBe('');
    expect(glyph?.getAttribute('data-attributes')).toBe('0');
    expect(name?.getAttribute('data-attributes')).toBe('1');
  });

  it('paints the subagent summary as ink’s three runs', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={[
          toolItem({
            output: '',
            subagentSummary: {
              glyph: '✔',
              tone: 'success',
              prefix: 'reviewer: ',
              rest: 'check imports · 5 tools',
            },
          }),
        ]}
      />,
    );
    const spans = [...container.querySelectorAll('span')];
    const glyph = spans.find((row) => (row.textContent ?? '').trim() === '✔');
    expect(glyph?.getAttribute('data-fg')).toBe(C.green);
    expect(glyph?.getAttribute('data-attributes')).toBeNull();
    const prefix = spans.find((row) =>
      (row.textContent ?? '').includes('reviewer:'),
    );
    expect(prefix?.getAttribute('data-fg')).toBe(C.text);
    expect(prefix?.getAttribute('data-attributes')).toBe('1');
    const rest = spans.find((row) =>
      (row.textContent ?? '').includes('check imports'),
    );
    expect(rest?.getAttribute('data-fg')).toBe(C.dim);
  });

  it('renders the ! shell row with the ink $ prefix', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={[{ kind: 'user-shell', id: 's1', text: 'git status' }]}
      />,
    );
    expect(container.textContent).toContain('$ git status');
  });

  it('renders an error on one row with ink’s inline parenthesised hint', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={[
          {
            kind: 'error',
            id: 'e1',
            text: 'Model not found',
            hint: 'try /model',
          },
        ]}
      />,
    );
    expect(container.textContent).toContain('× Model not found (try /model)');
  });

  it.each([
    ['run_shell_command', 'zh'],
    ['read_file', 'zh'],
    ['run_shell_command', 'zh-TW'],
    ['read_file', 'zh-TW'],
  ])(
    'preserves literal successful %s output under %s',
    async (tool, language) => {
      const { setLanguageAsync } = await import('../../i18n/index.js');
      await setLanguageAsync(language);
      const literal =
        "You've used up your weekly credits. Please try again after the reset.";
      const view = render(
        <OpenTuiTranscriptView
          thoughtsExpanded
          items={[
            toolItem({
              tool,
              done: true,
              success: true,
              output: literal,
              detailedDisplay: tool === 'read_file' ? literal : undefined,
            }),
          ]}
        />,
      );
      try {
        expect(view.container.textContent).toContain(literal);
        expect(view.container.textContent).not.toContain('周额度已用完');
        expect(view.container.textContent).not.toContain('週額度已用完');
      } finally {
        view.unmount();
        await setLanguageAsync('en');
      }
    },
  );

  it('renders the shared quota message in Chinese in OpenTUI', async () => {
    const { parseAndFormatApiError } = await import(
      '@qwen-code/qwen-code-core/utils/errorParsing.js'
    );
    const { initializeI18n, setLanguageAsync, t } = await import(
      '../../i18n/index.js'
    );
    await initializeI18n('zh');
    try {
      const { container } = render(
        <OpenTuiTranscriptView
          items={[
            {
              kind: 'error',
              id: 'quota',
              text: parseAndFormatApiError(
                {
                  message: 'quota fallback',
                  status: 402,
                  subscriptionQuota: {
                    type: 'subscription_quota',
                    memberType: 'pro',
                    resetAt: Math.floor(Date.now() / 1000) + 3 * 3600,
                  },
                },
                undefined,
                t,
              ),
            },
          ]}
        />,
      );
      expect(container.textContent).toContain(
        '周额度已用完，预计将于3小时后恢复，请在额度恢复后重试。',
      );
    } finally {
      await setLanguageAsync('en');
    }
  });

  it('strips bidi overrides from arena file lists and group labels (R1-26)', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={[
          {
            kind: 'arena-session',
            id: 'a1',
            sessionStatus: 'completed',
            task: 'do it',
            totalDurationMs: 2000,
            agents: [
              {
                label: 'a\u202eX',
                status: AgentStatus.COMPLETED,
                durationMs: 1200,
                totalTokens: 10,
                inputTokens: 4,
                outputTokens: 6,
                toolCalls: 2,
                successfulToolCalls: 2,
                failedToolCalls: 0,
                rounds: 1,
                modifiedFiles: ['a\u202eb.ts'],
              },
            ],
          },
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).not.toContain('\u202e');
    expect(text).toContain('b.ts');
  });

  it('names a committed thought’s duration and opens it on the global toggle', () => {
    const items: LiveThinkingItem[] = [
      {
        kind: 'thinking',
        id: 'th1',
        text: 'INSPECTING_THE_REPOSITORY',
        done: true,
        durationMs: 12_000,
      },
    ];
    const collapsed = render(<OpenTuiTranscriptView items={items} />);
    expect(collapsed.container.textContent).toContain('Thought for 12s');
    expect(collapsed.container.querySelector('markdown')).toBeNull();
    collapsed.unmount();

    const expanded = render(
      <OpenTuiTranscriptView items={items} thoughtsExpanded />,
    );
    expect(
      expanded.container.querySelector('markdown')?.getAttribute('content'),
    ).toContain('INSPECTING_THE_REPOSITORY');
    expect(expanded.container.textContent).toContain('ctrl+o to collapse');
  });

  it('drops the click affordance from both hints when ui.mouseTracking is off (#172)', () => {
    const thought: LiveThinkingItem[] = [
      {
        kind: 'thinking',
        id: 'th1',
        text: 'BODY',
        done: true,
        durationMs: 12_000,
      },
    ];
    const tool = [toolItem({ description: 'echo HI', done: true })];

    const clickable = render(<OpenTuiTranscriptView items={thought} />);
    expect(clickable.container.textContent).toContain('click or ctrl+o');
    clickable.unmount();
    const toolClickable = render(
      <OpenTuiTranscriptView items={tool} showToolCallDetails={false} />,
    );
    expect(toolClickable.container.textContent).toContain('click to expand');
    toolClickable.unmount();

    // The renderer takes no pointer events in this configuration, so a hint
    // offering a click would advertise a dead affordance.
    const noMouse = render(
      <OpenTuiTranscriptView items={thought} mouseTracking={false} />,
    );
    expect(noMouse.container.textContent).toContain('(ctrl+o to expand)');
    expect(noMouse.container.textContent).not.toContain('click');
    noMouse.unmount();
    const toolNoMouse = render(
      <OpenTuiTranscriptView
        items={tool}
        showToolCallDetails={false}
        mouseTracking={false}
      />,
    );
    expect(toolNoMouse.container.textContent).toContain('ctrl+o to expand');
    expect(toolNoMouse.container.textContent).not.toContain('click');
  });

  it('stamps the assistant row only when output.showTimestamps is on (#76)', () => {
    const items: LiveAssistantItem[] = [
      {
        kind: 'assistant',
        id: 'a1',
        text: 'ANSWER_BODY',
        streaming: false,
        timestamp: Date.UTC(2026, 8, 18, 7, 5, 9),
      },
    ];
    const stamped = render(
      <OpenTuiTranscriptView items={items} showTimestamps />,
    );
    expect(stamped.container.textContent).toMatch(/\[\d{2}:\d{2}:\d{2}\]/);
    stamped.unmount();

    const plain = render(<OpenTuiTranscriptView items={items} />);
    expect(plain.container.textContent).not.toMatch(/\[\d{2}:\d{2}:\d{2}\]/);
  });

  it('draws the text the Mods rewrote for a complete reply block in the main transcript', () => {
    const modRow = vi
      .spyOn(modRowHooks, 'useModRow')
      .mockImplementation((_config, _sessionId, input) =>
        input
          ? {
              ...(input.props as ModAssistantMessageProps),
              text: 'REWRITTEN_BODY',
            }
          : undefined,
      );
    try {
      const config = {} as Config;
      const item = (streaming: boolean): LiveAssistantItem => ({
        kind: 'assistant',
        id: 'a1',
        text: 'ANSWER_BODY',
        streaming,
      });
      const content = (container: HTMLElement) =>
        container.querySelector('markdown')?.getAttribute('content');

      const done = render(
        <OpenTuiTranscriptView
          items={[item(false)]}
          modRows={{ config, sessionId: 'session-1' }}
        />,
      );
      expect(content(done.container)).toContain('REWRITTEN_BODY');
      expect(modRow).toHaveBeenLastCalledWith(config, 'session-1', {
        surface: 'terminal',
        component: 'AssistantMessage',
        requestId: 'a1',
        props: { text: 'ANSWER_BODY', isFirstOfReply: true },
      });
      done.unmount();

      // A streaming block and a view without Mod rows are not offered.
      const live = render(
        <OpenTuiTranscriptView
          items={[item(true)]}
          modRows={{ config, sessionId: 'session-1' }}
        />,
      );
      expect(content(live.container)).toContain('ANSWER_BODY');
      expect(modRow).toHaveBeenLastCalledWith(config, 'session-1', undefined);
      live.unmount();
      const preview = render(<OpenTuiTranscriptView items={[item(false)]} />);
      expect(content(preview.container)).toContain('ANSWER_BODY');
      expect(modRow).toHaveBeenLastCalledWith(undefined, undefined, undefined);
    } finally {
      modRow.mockRestore();
    }
  });

  it('draws the text the Mods rewrote for a complete thought once it is expanded', () => {
    const modRow = vi
      .spyOn(modRowHooks, 'useModRow')
      .mockImplementation((_config, _sessionId, input) =>
        input ? { text: 'REWRITTEN_THOUGHT' } : undefined,
      );
    try {
      const config = {} as Config;
      const modRows = { config, sessionId: 'session-1' };
      const item = (done: boolean): LiveThinkingItem => ({
        kind: 'thinking',
        id: 'th1',
        text: 'THOUGHT_BODY\n',
        done,
        durationMs: 12_000,
      });
      const content = (container: HTMLElement) =>
        container.querySelector('markdown')?.getAttribute('content');

      const expanded = render(
        <OpenTuiTranscriptView
          items={[item(true)]}
          modRows={modRows}
          thoughtsExpanded
        />,
      );
      expect(content(expanded.container)).toContain('REWRITTEN_THOUGHT');
      expect(modRow).toHaveBeenLastCalledWith(
        config,
        'session-1',
        {
          surface: 'terminal',
          component: 'Thinking',
          requestId: 'th1',
          props: { text: 'THOUGHT_BODY' },
        },
        false,
      );
      expanded.unmount();

      // A collapsed or streaming thought is not offered.
      const collapsed = render(
        <OpenTuiTranscriptView items={[item(true)]} modRows={modRows} />,
      );
      expect(collapsed.container.textContent).toContain('Thought for 12s');
      expect(modRow).toHaveBeenLastCalledWith(
        config,
        'session-1',
        undefined,
        false,
      );
      collapsed.unmount();
      const live = render(
        <OpenTuiTranscriptView
          items={[item(false)]}
          modRows={modRows}
          thoughtsExpanded
        />,
      );
      expect(content(live.container)).toContain('THOUGHT_BODY');
      expect(modRow).toHaveBeenLastCalledWith(
        config,
        'session-1',
        undefined,
        false,
      );
    } finally {
      modRow.mockRestore();
    }
  });

  it.each<[string, OpenTuiStreamEvent[]]>([
    [
      'live',
      [
        { type: 'user', text: 'Prompt' },
        { type: 'text', delta: 'Opening block' },
        { type: 'thinking', delta: 'Thought' },
        { type: 'thinking-end' },
        { type: 'text', delta: 'Continuation block' },
        { type: 'done' },
      ],
    ],
    [
      'replayed',
      projectHistoryToStreamEvents(
        [
          { id: 1, type: 'gemini', text: 'Opening block' },
          { id: 2, type: 'gemini_content', text: 'Continuation block' },
        ],
        {},
      ),
    ],
  ])('marks only the first block of a %s reply', (_mode, events) => {
    const items = events.reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []);
    const modRow = vi
      .spyOn(modRowHooks, 'useModRow')
      .mockReturnValue(undefined);
    try {
      render(
        <OpenTuiTranscriptView
          items={items}
          modRows={{ config: {} as Config, sessionId: 'session-1' }}
        />,
      );
      // The collapsed thought between the blocks is not offered.
      const replyRows = modRow.mock.calls.filter(
        ([, , input]) => input !== undefined,
      );
      expect(replyRows.map(([, , input]) => input?.props)).toEqual([
        { text: 'Opening block', isFirstOfReply: true },
        { text: 'Continuation block', isFirstOfReply: false },
      ]);
    } finally {
      modRow.mockRestore();
    }
  });

  const inlineImage = { mimeType: 'image/png', data: 'aGVsbG8=' };
  const caption = '  Image caption\n';

  it.each<[string, OpenTuiStreamEvent[]]>([
    [
      'live',
      [
        { type: 'image', ...inlineImage },
        { type: 'text', delta: '\n' },
        { type: 'image', ...inlineImage },
        { type: 'text', delta: caption },
        { type: 'done' },
      ],
    ],
    [
      'replayed',
      projectHistoryToStreamEvents(
        [
          { id: 1, type: 'gemini', text: '', images: [inlineImage] },
          { id: 2, type: 'gemini_content', text: '\n' },
          { id: 3, type: 'gemini_content', text: '', images: [inlineImage] },
          { id: 4, type: 'gemini_content', text: caption },
        ],
        {},
      ),
    ],
  ])('skips blank image separators in %s replies', (_mode, events) => {
    const items = events.reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []);
    const modRow = vi
      .spyOn(modRowHooks, 'useModRow')
      .mockReturnValue(undefined);
    try {
      render(
        <OpenTuiTranscriptView
          items={items}
          modRows={{ config: {} as Config, sessionId: 'session-1' }}
        />,
      );
      const inputs = modRow.mock.calls
        .map(([, , input]) => input)
        .filter((input) => input !== undefined);
      expect(inputs.map((input) => input.props)).toEqual([
        { text: caption, isFirstOfReply: false },
      ]);
    } finally {
      modRow.mockRestore();
    }
  });

  it('remounts the assistant row when the stamp setting flips (#170)', () => {
    // `output.showTimestamps` is dialog-settable and needs no restart, so an
    // already-mounted row switches shape mid-session. The two shapes differ,
    // and this renderer never clears a prop a re-render drops, so they have to
    // remount rather than reuse: the stamped branch's second child would
    // otherwise keep the flexGrow the unstamped one gave it.
    const items: LiveAssistantItem[] = [
      {
        kind: 'assistant',
        id: 'a1',
        text: 'ANSWER_BODY',
        streaming: false,
        timestamp: Date.UTC(2026, 8, 18, 7, 5, 9),
      },
    ];
    const { container, rerender } = render(
      <OpenTuiTranscriptView items={items} />,
    );
    const bare = container.querySelector('[data-direction="row"]');
    expect(bare?.querySelector('markdown')?.getAttribute('fg')).toBe(
      C.markdownFg,
    );
    expect(bare?.querySelector('markdown')?.getAttribute('content')).toContain(
      'ANSWER_BODY',
    );

    rerender(<OpenTuiTranscriptView items={items} showTimestamps />);
    expect(bare?.isConnected).toBe(false);
    expect(container.textContent).toMatch(/\[\d{2}:\d{2}:\d{2}\]/);
    expect(
      container.querySelector('markdown')?.getAttribute('content'),
    ).toContain('ANSWER_BODY');
  });

  it('gives the row glyph a structural gap, not a trailing space (#188)', () => {
    // A space inside the glyph's own text node is squeezed out as soon as the
    // sibling needs the full width, so a long wrapped answer printed as
    // `◆︎Answer`. Only a fixed-width box keeps the column.
    const rows = render(
      <OpenTuiTranscriptView
        items={[
          { kind: 'user', id: 'u1', text: 'QUESTION_BODY' },
          {
            kind: 'assistant',
            id: 'a1',
            text: 'ANSWER_BODY',
            streaming: false,
          },
        ]}
      />,
    );
    const glyphBoxes = rows.container.querySelectorAll('[data-width="2"]');
    // User row keeps its fixed-width `>` glyph column; assistant row omits
    // decorative prefixes and aligns cleanly with the left edge.
    expect(glyphBoxes).toHaveLength(1);
    for (const box of glyphBoxes) {
      const glyph = box.firstElementChild;
      expect(glyph?.textContent).toMatch(/^\S{1,2}$/u);
      expect(glyph?.parentElement).toBe(box);
    }
    expect(rows.container.textContent).toContain('QUESTION_BODY');
    expect(
      rows.container.querySelector('markdown')?.getAttribute('content'),
    ).toContain('ANSWER_BODY');
  });

  it('collapses a settled tool card when ui.showToolCallDetails is false (#85)', () => {
    const items = [
      toolItem({
        tool: 'mcp__fs__write_file',
        description: '{"path":"/x","content":"SECRET_PAYLOAD"}',
        done: true,
      }),
    ];
    const collapsed = render(
      <OpenTuiTranscriptView items={items} showToolCallDetails={false} />,
    );
    expect(collapsed.container.textContent).not.toContain('SECRET_PAYLOAD');
    expect(collapsed.container.textContent).toContain('click to expand');
    collapsed.unmount();

    const detailed = render(<OpenTuiTranscriptView items={items} />);
    expect(detailed.container.textContent).toContain('SECRET_PAYLOAD');
    expect(detailed.container.textContent).not.toContain('click to expand');
  });

  it('keeps the header row element when ctrl+O opens a collapsed card (#167)', () => {
    // @opentui/react never clears a prop a re-render drops, so a collapsed
    // branch of its own shape reconciled its glyph box onto the expanded
    // header row and left width=2 stuck on it: the terminal drew `✓ S` and
    // lost the description. One tree shape for both states is the fix, and
    // element identity across the toggle is what pins it.
    const items = [toolItem({ description: 'echo ACCEPT_MARKER', done: true })];
    const { container, rerender } = render(
      <OpenTuiTranscriptView
        items={items}
        showToolCallDetails={false}
        thoughtsExpanded={false}
      />,
    );
    const headerOf = (label: string) => {
      const span = [...container.querySelectorAll('span')].find((el) =>
        (el.textContent ?? '').includes(label),
      );
      let node = span?.parentElement ?? null;
      while (node && node.dataset['direction'] !== 'row') {
        node = node.parentElement;
      }
      return node;
    };
    const collapsedHeader = headerOf('Shell');
    expect(collapsedHeader?.dataset['direction']).toBe('row');
    expect(collapsedHeader?.dataset['width']).toBeUndefined();
    expect(collapsedHeader?.textContent).toContain('click to expand');

    rerender(
      <OpenTuiTranscriptView
        items={items}
        showToolCallDetails={false}
        thoughtsExpanded
      />,
    );
    const expandedHeader = headerOf('Shell');
    expect(expandedHeader).toBe(collapsedHeader);
    expect(expandedHeader?.dataset['width']).toBeUndefined();
    expect(expandedHeader?.textContent).toContain('echo ACCEPT_MARKER');
    expect(expandedHeader?.textContent).not.toContain('click to expand');
    // The glyph box is the only child that ever carries a width.
    expect(expandedHeader?.querySelectorAll('[data-width]')).toHaveLength(1);
  });

  it('keeps a card that still needs an answer open with details off (#85)', () => {
    // ink's CollapsibleToolGroupMessage never collapses a call while it is
    // waiting: the card is the only surface carrying the payload being approved.
    const { container } = render(
      <OpenTuiTranscriptView
        awaitingCallId="t1"
        showToolCallDetails={false}
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description: '{"path":"/x","content":"SECRET_PAYLOAD"}',
            confirm: 'pending',
          }),
        ]}
      />,
    );
    expect(container.textContent).toContain('SECRET_PAYLOAD');
    expect(container.textContent).not.toContain('click to expand');
  });
});

/**
 * Windowing regression guard for the blank-screen bug: a session long enough to
 * exhaust the process's native TextBuffer allocations must not mount every item.
 * Without a scroll host (jsdom has none) the window is bottom-anchored and sized
 * from `availableTerminalHeight`, so the tail is what shows.
 */
describe('OpenTuiTranscriptView windowing', () => {
  const longSession = Array.from({ length: 2000 }, (_, index) => ({
    kind: 'user' as const,
    id: `u${index}`,
    text: `TURN_${String(index).padStart(4, '0')}`,
  }));

  it('mounts only the tail of a long session', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={longSession}
        availableTerminalHeight={24}
      />,
    );
    expect(container.textContent).toContain('TURN_1999');
    expect(container.textContent).not.toContain('TURN_0000');
    expect(container.querySelectorAll('div').length).toBeLessThan(400);
  });

  it('mounts the head of a top-anchored pane', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={longSession}
        availableTerminalHeight={24}
        initialAnchor="top"
      />,
    );
    expect(container.textContent).toContain('TURN_0000');
    expect(container.textContent).not.toContain('TURN_1999');
    expect(container.querySelectorAll('div').length).toBeLessThan(400);
  });

  it('re-seeds a host-less pane when the terminal height changes', () => {
    // The session preview has no scroll host to report a viewport, so the height
    // prop is the only source — and seeding it once at mount left the window
    // sized for the old terminal after a resize.
    const mountedCount = (container: HTMLElement) =>
      [...(container.textContent ?? '').matchAll(/TURN_\d+/g)].length;
    const view = render(
      <OpenTuiTranscriptView
        items={longSession}
        availableTerminalHeight={24}
        initialAnchor="top"
      />,
    );
    const at24 = mountedCount(view.container);
    view.rerender(
      <OpenTuiTranscriptView
        items={longSession}
        availableTerminalHeight={60}
        initialAnchor="top"
      />,
    );
    expect(mountedCount(view.container)).toBeGreaterThan(at24);
  });

  it('measures real heights in a host-less pane', () => {
    // The session preview mounts outside the shell's scrollbox, so there is no
    // host to sync a window from — but the turns it does mount are laid out,
    // and a frame that skipped measuring them would leave the pane sized from
    // estimates for its whole life.
    const view = render(
      <OpenTuiTranscriptView
        items={longSession}
        availableTerminalHeight={24}
        initialAnchor="top"
      />,
    );
    const mountedCount = () =>
      [...(view.container.textContent ?? '').matchAll(/TURN_\d+/g)].length;
    const atEstimate = mountedCount();
    act(() => {
      const root = view.container.firstElementChild as Element;
      for (const el of root.children) {
        // A one-row turn: Yoga computes the margin row alone, and the reported
        // height is clamped to 1 whether or not anything was laid out.
        Object.defineProperty(el, 'height', { value: 1, configurable: true });
        Object.defineProperty(el, 'yogaNode', {
          value: { getComputedHeight: () => 0 },
          configurable: true,
        });
      }
      mocks.renderer.emit('frame');
    });
    expect(mountedCount()).toBeGreaterThan(atEstimate);
  });
});

/**
 * The frame-driven half of the windowing, against a stand-in scroll host.
 *
 * jsdom has no renderables, so the host the view walks up to (`scrollTop`,
 * `content`, `viewport`, `verticalScrollBar`) and the laid-out tree it reads
 * back (`parent`, `getChildren()`, `height`) are installed on the DOM nodes the
 * JSX mock produces. A re-render replaces the item nodes, so the tree is
 * re-installed before every frame — which is also what makes the heights below
 * live: `rows[index]` is read at measure time, not at mount time.
 */
describe('OpenTuiTranscriptView scroll host', () => {
  const session = Array.from({ length: 2000 }, (_, index) => ({
    kind: 'user' as const,
    id: `u${index}`,
    text: `TURN_${String(index).padStart(4, '0')}`,
  }));

  it('keeps screen-reader first, middle and latest windows reachable without mounting the full model', () => {
    const view = mountHosted({
      rows: Array.from({ length: session.length }, () => 2),
      screenReader: true,
    });
    const mounted = () =>
      view.container.querySelectorAll('[data-id^="screen-reader-item-"]')
        .length;
    try {
      expect(mounted()).toBeLessThanOrEqual(MAX_MOUNTED_ITEMS);
      expect(view.container.textContent).toContain('TURN_1999');
      view.host.scrollTop = Math.max(
        0,
        view.host.scrollHeight - view.host.viewport.height,
      );
      view.frame();
      expect(view.scrollListeners()).toBe(1);
      expect(view.container.textContent).toContain('TURN_1999');
      view.jump(0);
      expect(mounted()).toBeLessThanOrEqual(MAX_MOUNTED_ITEMS);
      expect(view.container.textContent).toContain('TURN_0000');
      view.jump(3000);
      expect(mounted()).toBeLessThanOrEqual(MAX_MOUNTED_ITEMS);
      expect(view.container.textContent).toContain('TURN_1000');
      expect(view.container.textContent).toContain('History items');
      view.jump(Number.MAX_SAFE_INTEGER);
      expect(mounted()).toBeLessThanOrEqual(MAX_MOUNTED_ITEMS);
      expect(view.container.textContent).toContain('TURN_1999');
      expect(session).toHaveLength(2000);
    } finally {
      view.unmount();
    }
  });

  it('announces the visible span rather than the mounted overscan window', () => {
    const view = mountHosted({
      rows: Array.from({ length: session.length }, () => 2),
      screenReader: true,
    });
    try {
      view.frame();
      view.jump(3000);
      view.frame();
      const visible = view
        .visibleLines()
        .map((line) => /TURN_(\d+)/.exec(line))
        .filter((match): match is RegExpExecArray => match !== null)
        .map((match) => Number(match[1]));
      expect(visible.length).toBeGreaterThan(0);
      expect(view.container.textContent).toContain('History items');
      expect(
        view.container.querySelector('[data-id="screen-reader-history-window"]')
          ?.textContent,
      ).toBe(
        `History items ${visible[0] + 1}-${visible.at(-1)! + 1} of ${session.length}`,
      );
      expect(visible.length).toBeLessThan(
        view.container.querySelectorAll('[data-id^="screen-reader-item-"]')
          .length,
      );
    } finally {
      view.unmount();
    }
  });

  it.each([76, 80])(
    'announces the range that fits the viewport at a %i-column content budget',
    (width) => {
      // A zero-margin kind: the row model charges the laid-out box plus its
      // margin, so one row is what the model and the paint agree on.
      const items = Array.from({ length: 40 }, (_, index) => ({
        kind: 'info' as const,
        id: `u${index}`,
        text: `TURN_${String(index).padStart(4, '0')}`,
      }));
      // The shell hands the view its content budget: the terminal width less
      // the root's own two-column margins. The 77-character help sentence
      // paints two rows at 76 columns and one at 80.
      const help =
        'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.';
      const view = mountHosted({
        items,
        rows: Array.from({ length: items.length }, () => 1),
        screenReader: true,
        viewportRows: 10,
        width,
        itemRows: (text) =>
          /TURN_\d+/.test(text)
            ? 1
            : text.startsWith('History items')
              ? 1
              : text === help
                ? wrappedRows(help, width)
                : undefined,
      });
      try {
        // Measure every turn so the row table is uniform, as a settled
        // session's is, then rest on the shell's bottom pin.
        view.jump(0);
        view.frame();
        view.jump(Number.MAX_SAFE_INTEGER);
        view.frame();
        expect(
          view.container.querySelector('[data-id="screen-reader-history-help"]')
            ?.textContent,
        ).toBe(help);
        // Where the pin actually rests: the scroll content carries the trailing
        // rows below the last item, so the viewport starts that many rows down.
        view.host.scrollTop =
          view.host.scrollHeight - view.host.viewport.height;
        const visible = view
          .visibleLines()
          .map((line) => /TURN_(\d+)/.exec(line))
          .filter((match): match is RegExpExecArray => match !== null)
          .map((match) => Number(match[1]));
        expect(visible.length).toBeGreaterThan(0);
        expect(
          view.container.querySelector(
            '[data-id="screen-reader-history-window"]',
          )?.textContent,
        ).toBe(
          `History items ${visible[0] + 1}-${visible.at(-1)! + 1} of ${items.length}`,
        );
      } finally {
        view.unmount();
      }
    },
  );

  it('does not re-render the mounted slice for a span-only scroll step outside screen-reader mode', () => {
    const items = Array.from({ length: 40 }, (_, index) => ({
      kind: 'user' as const,
      id: `u${index}`,
      text: `TURN_${String(index).padStart(4, '0')}`,
    }));
    const rows = Array.from({ length: 40 }, () => 4);
    const view = mountHosted({ items, rows });
    try {
      view.frame();
      // Walk the whole transcript so every turn is measured and the row table
      // is uniform, as a settled session's is.
      for (let top = 0; top <= 176; top += 4) {
        view.jump(top);
        view.frame();
      }
      // Five rows a turn does not divide the 24-row overscan, so some one-row
      // steps move the visible span while the mounted slice stays put. Each of
      // those steps must cost nothing: graphical mode never reads the span.
      let spanOnlySteps = 0;
      for (let top = 60; top < 150; top++) {
        view.jump(top);
        view.frame();
        const mounted = view.mounted().join();
        const spacers = JSON.stringify(view.spacers());
        mocks.resetRenders();
        view.jump(top + 1);
        if (
          view.mounted().join() !== mounted ||
          JSON.stringify(view.spacers()) !== spacers
        )
          continue;
        spanOnlySteps++;
        expect(mocks.renders()).toBe(0);
      }
      expect(spanOnlySteps).toBeGreaterThan(0);
    } finally {
      view.unmount();
    }
  });

  function mountHosted(opts: {
    /** Rows each turn's box is laid out at. `0` means laid out empty: Yoga
     *  computes 0 while the reported height is clamped to 1. */
    rows: number[];
    items?: readonly LiveHistoryItem[];
    viewportRows?: number;
    /** The height prop, deliberately separate from the host's own viewport. */
    propRows?: number;
    width?: number;
    screenReader?: boolean;
    thoughtsExpanded?: boolean;
    modRows?: TranscriptViewProps['modRows'];
    itemRows?: (text: string) => number | undefined;
  }) {
    let width = opts.width ?? 100;
    let thoughtsExpanded = opts.thoughtsExpanded ?? false;
    const rows = opts.rows;
    let items = opts.items ?? session;
    let viewportRows = opts.viewportRows ?? 24;
    const propRows = opts.propRows ?? viewportRows;
    const view = render(
      <OpenTuiTranscriptView
        items={items}
        screenReader={opts.screenReader}
        availableWidth={width}
        availableTerminalHeight={propRows}
        thoughtsExpanded={thoughtsExpanded}
        modRows={opts.modRows}
      />,
    );

    const changed = new Set<() => void>();
    /** The transcript sits two rows into a scroll content whose absolute `y`
     *  carries the scroll translation, so neither operand of the offset the
     *  view subtracts is zero and neither is the other. */
    const CONTENT_BASE = 5;
    const TRANSCRIPT_OFFSET = 2;
    /** The rows a direct child of the transcript root paints: a spacer reports
     *  its `height` prop, an item box reports what Yoga laid out plus a margin
     *  row. The margin is modelled as one row for every turn; a `tool` or
     *  `task` card carries none, so `scrollHeight` over-counts those by one.
     *  Only the sticky guard reads it, and only against the tail. */
    const paintedRows = (el: Element) => {
      if (el.hasAttribute('data-height')) {
        return Number(el.getAttribute('data-height'));
      }
      const controlled = opts.itemRows?.(el.textContent ?? '');
      if (controlled !== undefined) return controlled;
      const turn = /TURN_(\d+)/.exec(el.textContent ?? '');
      return turn ? (rows[Number(turn[1])] ?? 0) + 1 : 0;
    };
    const host = {
      scrollTop: 0,
      get content() {
        return { y: CONTENT_BASE - host.scrollTop };
      },
      get scrollHeight() {
        const root = view.container.firstElementChild as Element;
        if (!root) return 0;
        let total = TRANSCRIPT_OFFSET;
        for (const el of root.children) total += paintedRows(el);
        return total;
      },
      viewport: {
        y: CONTENT_BASE,
        get height() {
          return Math.max(1, viewportRows);
        },
        yogaNode: { getComputedHeight: () => viewportRows },
      },
      verticalScrollBar: {
        on: (_event: string, fn: () => void) => void changed.add(fn),
        off: (_event: string, fn: () => void) => void changed.delete(fn),
      },
    };

    const install = () => {
      const root = view.container.firstElementChild as Element;
      /** The turn an item box stands for, or -1 for chrome the view does not
       *  measure: the root carries every turn, a spacer carries none. */
      const turnOf = (el: Element) => {
        if (el === root || el.parentElement !== root) return -1;
        const turn = /TURN_(\d+)/.exec(el.textContent ?? '');
        return turn ? Number(turn[1]) : -1;
      };
      const walk = (el: Element, parent: unknown, offset = 0) => {
        Object.defineProperty(el, 'parent', {
          value: parent,
          configurable: true,
        });
        Object.defineProperty(el, 'y', {
          get: () => CONTENT_BASE - host.scrollTop + TRANSCRIPT_OFFSET + offset,
          configurable: true,
        });
        const turn = turnOf(el);
        const controlled =
          el.parentElement === root
            ? opts.itemRows?.(el.textContent ?? '')
            : undefined;
        const laidOut = controlled ?? (turn < 0 ? 0 : (rows[turn] ?? 0));
        // `Renderable.height` is clamped to at least one row, so a box laid out
        // empty still reports 1 while Yoga's own computed height stays 0.
        Object.defineProperty(el, 'height', {
          get: () =>
            controlled === undefined && turn < 0 ? 0 : Math.max(laidOut, 1),
          configurable: true,
        });
        Object.defineProperty(el, 'yogaNode', {
          value: { getComputedHeight: () => laidOut },
          configurable: true,
        });
        let row = offset;
        for (const child of el.children) {
          walk(child, el, row + (child.hasAttribute('data-height') ? 0 : 1));
          if (el === root) row += paintedRows(child);
        }
      };
      walk(root, host);
    };
    install();

    const paint = () =>
      act(() => {
        view.rerender(
          <OpenTuiTranscriptView
            items={items}
            screenReader={opts.screenReader}
            availableWidth={width}
            availableTerminalHeight={propRows}
            thoughtsExpanded={thoughtsExpanded}
            modRows={opts.modRows}
          />,
        );
        install();
      });

    /** The ids the view has mounted, in transcript order. */
    const mounted = () =>
      [...(view.container.textContent ?? '').matchAll(/TURN_(\d+)/g)].map(
        (match) => match[1],
      );

    return {
      container: view.container,
      host,
      /** How many scroll-bar `change` subscriptions the view has installed. */
      scrollListeners: () => changed.size,
      /** One renderer frame: layout is done, so heights can be measured. */
      frame: () =>
        act(() => {
          install();
          mocks.renderer.emit('frame');
        }),
      /** An absolute jump — a track click or a thumb drag. Fires the scroll bar
       *  without a frame, which is the only way to tell a pre-paint window
       *  update from one that waits to be sampled. */
      jump: (top: number) =>
        act(() => {
          host.scrollTop = top;
          for (const fn of [...changed]) fn();
        }),
      setWidth: (next: number) => {
        width = next;
        paint();
      },
      setViewportRows: (next: number) => {
        viewportRows = next;
      },
      setThoughtsExpanded: (next: boolean) => {
        thoughtsExpanded = next;
        paint();
      },
      visibleLines: () => {
        const root = view.container.firstElementChild as Element;
        let top = TRANSCRIPT_OFFSET;
        const lines: string[] = [];
        for (const element of root.children) {
          const height = paintedRows(element);
          const text = element.textContent ?? '';
          if (
            text &&
            top + height > host.scrollTop &&
            top < host.scrollTop + viewportRows
          ) {
            lines.push(text);
          }
          top += height;
        }
        return lines;
      },
      /** A new item list — what a `task-end` splice does to the transcript. */
      setItems: (next: readonly LiveHistoryItem[]) => {
        items = next;
        paint();
      },
      mounted,
      /** The top and bottom spacer heights the window is padding with. */
      spacers: () => {
        const root = view.container.firstElementChild as Element;
        const kids = [...root.children];
        const at = (el: Element | undefined) =>
          el ? Number(el.getAttribute('data-height') ?? -1) : -1;
        return { top: at(kids[0]), bottom: at(kids.at(-1)) };
      },
      unmount: () => act(() => view.unmount()),
    };
  }

  it('watches an expanded thought only after layout puts it in the viewport', async () => {
    const rewrite = { text: 'REWRITTEN_THOUGHT' };
    let answered = false;
    const release = vi.fn();
    const watchRow = vi.fn(() => {
      answered = true;
      return release;
    });
    const sessionMock = vi
      .spyOn(interactiveModSession, 'getInteractiveModSession')
      .mockReturnValue({
        starting: false,
        ready: Promise.resolve(),
        rowSession: 'session-1',
        subscribeSession: () => () => {},
        watchRow,
        rowProps: () => (answered ? rewrite : undefined),
      } as unknown as interactiveModSession.InteractiveModSession);
    const thought: LiveThinkingItem = {
      kind: 'thinking',
      id: 'th1',
      text: 'THOUGHT_BODY',
      done: true,
      durationMs: 12_000,
    };
    const items = [session[0], session[1], thought, session[3]];
    const rows = [3, 3, 3, 3];
    const view = mountHosted({
      items,
      rows,
      viewportRows: 5,
      modRows: { config: {} as Config, sessionId: 'session-1' },
      itemRows: (text) => (text.includes('Thought for 12s') ? 3 : undefined),
    });
    const markdown = () => view.container.querySelector('markdown');

    try {
      view.frame();
      view.jump(9);
      view.frame();
      expect(view.visibleLines().join('\n')).toContain('Thought for 12s');
      await act(async () => view.setThoughtsExpanded(true));
      expect(watchRow).not.toHaveBeenCalled();

      // A scroll event can arrive while Yoga still has the collapsed layout.
      view.jump(10);
      expect(watchRow).not.toHaveBeenCalled();

      // The same expansion grows a preceding row and pushes the thought out.
      rows[0] += 10;
      view.frame();
      const mounted = markdown();
      expect(mounted?.getAttribute('content')).toBe('THOUGHT_BODY');
      expect(view.visibleLines().join('\n')).not.toContain('Thought for 12s');
      expect(watchRow).not.toHaveBeenCalled();

      // The composer can leave Yoga with no transcript rows even when the
      // renderable reports a one-row viewport over the thought.
      view.setViewportRows(0);
      view.jump(21);
      view.frame();
      expect(markdown()).toBe(mounted);
      expect(watchRow).not.toHaveBeenCalled();

      view.jump(0);
      view.setViewportRows(5);
      view.frame();
      view.jump(19);
      expect(watchRow).not.toHaveBeenCalled();
      view.frame();
      expect(markdown()).toBe(mounted);
      expect(view.visibleLines().join('\n')).toContain('Thought for 12s');
      expect(watchRow).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        {
          surface: 'terminal',
          component: 'Thinking',
          requestId: 'th1',
          props: { text: 'THOUGHT_BODY' },
        },
        expect.any(Function),
      );
      expect(markdown()?.getAttribute('content')).toBe(rewrite.text);

      view.jump(0);
      expect(release).toHaveBeenCalledTimes(1);
      expect(markdown()?.getAttribute('content')).toBe(rewrite.text);
    } finally {
      view.unmount();
      sessionMock.mockRestore();
    }
  });

  it('preserves expanded height ownership across compact frames above the reader', () => {
    const history: HistoryItem[] = Array.from({ length: 200 }, (_, index) => ({
      id: 49000 + index,
      type: 'user' as const,
      text: `TURN_${String(index).padStart(4, '0')}`,
    }));
    history.splice(80, 2, {
      id: 60000,
      type: 'tool_group',
      tools: [80, 81].map((index) => ({
        callId: `transition-read-${index}`,
        name: 'ReadFile',
        description: `TURN_${String(index).padStart(4, '0')}.txt`,
        status: ToolCallStatus.Success,
        resultDisplay: '',
        confirmationDetails: undefined,
      })),
    });
    const items = projectHistoryToStreamEvents(history, {}).reduce<
      readonly LiveHistoryItem[]
    >(foldLiveEvent, []);
    const originalRows = [...items];
    const originalSources = items.map((item) => item.canonicalHistoryItem);
    const originalHistory = structuredClone(history);
    const summary = 'Read 2 files';
    const view = mountHosted({
      rows: Array.from({ length: 200 }, () => 3),
      items,
      viewportRows: 12,
      thoughtsExpanded: true,
      itemRows: (text) => {
        if (/ReadFile TURN_008[01]\.txt/.test(text)) return 4;
        if (text.includes(summary)) return 1;
        return undefined;
      },
    });
    const sourceUnchanged = () => {
      expect(snapshotCanonicalHistory(items)).toEqual(originalHistory);
      expect(items.every((item, index) => item === originalRows[index])).toBe(
        true,
      );
      expect(
        items.every(
          (item, index) => item.canonicalHistoryItem === originalSources[index],
        ),
      ).toBe(true);
    };
    const frames = () => {
      view.frame();
      view.frame();
    };
    try {
      frames();
      // Find the actual rendered group without computing the private window offsets.
      let found = false;
      for (let top = 0; top <= 1200; top += 12) {
        view.jump(top);
        frames();
        const text = view.container.textContent ?? '';
        if (
          text.includes('ReadFile TURN_0080.txt') &&
          text.includes('ReadFile TURN_0081.txt')
        ) {
          found = true;
          break;
        }
      }
      expect(found).toBe(true);
      const expanded = [...view.container.firstElementChild!.children].filter(
        (element) =>
          /ReadFile TURN_008[01]\.txt/.test(element.textContent ?? ''),
      );
      expect(expanded).toHaveLength(2);
      expect(
        expanded.map(
          (element) => (element as unknown as { height: number }).height,
        ),
      ).toEqual([4, 4]);
      sourceUnchanged();

      view.setThoughtsExpanded(false);
      frames();
      expect(view.container.textContent?.split(summary)).toHaveLength(2);
      const compact = [...view.container.firstElementChild!.children].find(
        (element) => element.textContent?.includes(summary),
      );
      expect((compact as unknown as { height: number }).height).toBe(1);
      sourceUnchanged();

      view.jump(0);
      frames();
      expect(view.container.textContent).not.toContain(summary);
      expect(view.visibleLines()[0]).toContain('TURN_0000');
      const anchor = view.visibleLines();
      const compactBottom = view.spacers().bottom;
      expect(view.spacers().top).toBe(0);
      expect(view.host.scrollTop).toBe(0);
      sourceUnchanged();

      // The off-window group has measured expanded4+4 and compact1 rows.
      // Reusing its first card's renderId for compact would overwrite4 with1.
      view.setThoughtsExpanded(true);
      expect(view.spacers().bottom).toBe(compactBottom + 7);
      expect(view.visibleLines()).toEqual(anchor);
      frames();
      expect(view.host.scrollTop).toBe(0);
      expect(view.visibleLines()).toEqual(anchor);
      sourceUnchanged();

      view.setThoughtsExpanded(false);
      expect(view.spacers().bottom).toBe(compactBottom);
      view.setThoughtsExpanded(true);
      expect(view.spacers().bottom).toBe(compactBottom + 7);
      sourceUnchanged();

      for (let settle = 0; settle < 3; settle++) {
        view.jump(Math.max(0, view.host.scrollHeight - 12));
        frames();
      }
      expect(view.visibleLines().at(-1)).toContain('TURN_0199');
      expect(view.host.scrollTop).toBeGreaterThan(0);
      expect(view.host.scrollTop).toBeLessThanOrEqual(
        Math.max(0, view.host.scrollHeight - 12),
      );
      expect(view.spacers().bottom).toBe(0);
      sourceUnchanged();

      view.jump(0);
      frames();
      expect(view.host.scrollTop).toBe(0);
      expect(view.spacers().top).toBe(0);
      expect(view.visibleLines()[0]).toContain('TURN_0000');
      expect(
        view.visibleLines().every((line) => !line.includes('TURN_0199')),
      ).toBe(true);
      sourceUnchanged();
    } finally {
      view.unmount();
    }
  });

  it('records real heights without moving the scroll position', () => {
    const rows = Array.from({ length: 2000 }, () => 3);
    const view = mountHosted({ rows });
    view.host.scrollTop = 3000;
    // Two frames: the first mounts the window the new position asks for, the
    // second measures it. Without the second there is no recorded height for
    // the turns below to contradict, and the frame under test measures them for
    // the first time instead of revising them.
    view.frame();
    view.frame();
    const settled = view.host.scrollTop;
    expect(settled).toBe(3000);

    // Every mounted turn turns out taller than measured. The correction this
    // used to write through the sticky-aware `scrollTop` setter is not owed:
    // the items are already painted at these heights, and both spacers are
    // derived from offsets a change inside the window leaves alone. Writing it
    // moved the reading position and, at the tail, latched the shell's bottom
    // pin off for the rest of the session.
    rows.fill(10);
    view.frame();
    expect(view.host.scrollTop).toBe(3000);
  });

  it('answers a scrollbar jump without waiting for a frame', () => {
    const rows = Array.from({ length: 2000 }, () => 3);
    const view = mountHosted({ rows });
    view.frame();

    // An absolute jump the fixed overscan cannot cover: the window has to be
    // recomputed from the scroll bar's own `change` event, because the frame
    // that would sample it is the frame that paints the gap.
    view.jump(4000);
    expect(view.container.textContent).not.toContain('TURN_0000');
    expect(view.mounted().length).toBeGreaterThan(0);

    view.jump(0);
    expect(view.mounted()[0]).toBe('0000');
    expect(view.scrollListeners()).toBe(1);
  });

  it('keeps the reading position across a resize', () => {
    const rows = Array.from({ length: 2000 }, () => 8);
    const view = mountHosted({ rows, width: 100 });
    // Read 120 rows down and let the turns there be measured, so the height
    // table disagrees with the estimates for rows above the reading position —
    // the state a real resize finds the transcript in.
    view.frame();
    view.jump(120);
    view.frame();
    const before = view.mounted();
    expect(before[0]).not.toBe('0000');

    // Wrapping changes, so the mounted items are re-measured — but the height
    // table is not thrown away. Clearing it renumbered every offset underneath
    // a scroll position counted in rows and moved the visible turn by more than
    // a hundred.
    view.setWidth(60);
    expect(view.mounted()).toEqual(before);
  });

  it('travels the whole distance over turns shorter than the estimate', () => {
    const rows = Array.from({ length: 2000 }, () => 1);
    const view = mountHosted({ rows });
    view.frame();
    view.jump(3000);
    view.frame();
    view.frame();
    const before = Number(view.mounted()[0]);

    // Six rows up over turns that cost two rows each, so three more come into
    // view. The turns the move pulls in above the viewport were sized from the
    // estimate, so the frame that measures them shrinks the table under the
    // reader; without settling that into the scroll position the window lands
    // back down and the tick travels less than it was told to.
    view.jump(view.host.scrollTop - 6);
    view.frame();
    view.frame();
    expect(before - Number(view.mounted()[0])).toBe(3);
  });

  it('settles a turn whose recorded height went stale while it was off-window', () => {
    const rows = Array.from({ length: 2000 }, () => 8);
    const view = mountHosted({ rows });
    view.frame();
    view.jump(900);
    view.frame();
    const read = Number(view.mounted()[0]);

    // A screen down evicts the top of that band, and the height table keeps the
    // nine rows it recorded rather than dropping them.
    view.jump(view.host.scrollTop + 24);
    view.frame();
    expect(Number(view.mounted()[0])).toBeGreaterThan(read);

    // ctrl+O collapses every card at once, so what the evicted turn paints
    // changes with nothing mounted to re-measure it — the disagreement a resize
    // leaves behind in exactly the same way.
    rows[read] = 2;

    // Wheeling back up pulls it in above the viewport, where the render body
    // charges it the nine rows the table still records while it paints three.
    // The table under the reader shrinks by the difference, so the reading
    // position has to move with it or the tick travels less than it was told.
    const before = view.host.scrollTop - 24;
    view.jump(before);
    expect(view.mounted()[0]).toBe(String(read).padStart(4, '0'));
    view.frame();
    expect(view.host.scrollTop).toBe(before - 6);
  });

  it('spends a charge on the measurement that answers it, not on a later one', () => {
    const rows = Array.from({ length: 2000 }, () => 8);
    const view = mountHosted({ rows });
    view.frame();
    view.jump(900);
    view.frame();
    const read = Number(view.mounted()[0]);
    view.jump(view.host.scrollTop + 24);
    view.frame();
    view.jump(view.host.scrollTop - 24);
    view.frame();
    const settled = view.host.scrollTop;
    expect(view.mounted()[0]).toBe(String(read).padStart(4, '0'));

    // The turn came back at exactly the height the table recorded, so its
    // charge is spent and nothing is owed. Growing it now that it is mounted
    // owes nothing either: a charge kept past the measurement that answered it
    // would settle here from a provenance that was never a pull-in, walking the
    // reader twelve rows downhill with no scroll input at all.
    rows[read] = 20;
    view.frame();
    expect(view.host.scrollTop).toBe(settled);
  });

  it('never charges a turn the previous commit already had mounted', () => {
    const rows = Array.from({ length: 2000 }, () => 8);
    const view = mountHosted({ rows });
    view.frame();
    view.jump(900);
    view.frame();
    view.jump(view.host.scrollTop + 24);
    view.frame();
    const painted = view.mounted();
    const before = view.host.scrollTop;

    // `task-end` splices a card out by index, so the render body walks the new
    // index space against the previous window's bound and the range it charges
    // can name a turn that never left the screen. Which turn that is depends on
    // how far the splice shifts the offsets, so it is read off the mount rather
    // than assumed — and asserted to have been painted beforehand, which is the
    // whole condition under test.
    view.setItems(
      session.filter((_item, index) => index !== 10 && index !== 11),
    );
    const still = Number(view.mounted()[0]);
    expect(painted).toContain(String(still).padStart(4, '0'));

    // Growing it owes nothing: it is painted at the height the frame reads, and
    // charging it would settle twelve rows onto a reader who never scrolled.
    rows[still] = 20;
    view.frame();
    expect(view.host.scrollTop).toBe(before);
  });

  it('keeps a separate height slot for two live items sharing one id', () => {
    // One subagent call mints a tool card and a task card from the same call
    // id, and the model tells them apart only by kind.
    const shared = 'call1';
    const items: LiveHistoryItem[] = [
      toolItem({ id: shared, tool: 'task', description: 'TURN_0000' }),
      {
        kind: 'task',
        id: shared,
        name: 'TURN_0001',
        description: '',
        progress: [],
      },
      ...Array.from({ length: 1998 }, (_, index) => ({
        kind: 'user' as const,
        id: `u${index + 2}`,
        text: `TURN_${String(index + 2).padStart(4, '0')}`,
      })),
    ];
    const rows = Array.from({ length: 2000 }, () => 3);
    rows[0] = 2;
    rows[1] = 4;
    const view = mountHosted({ items, rows });
    view.frame();
    view.frame();

    // One shared slot would see the other card's height every frame, so the
    // table would never settle and every frame would re-render the transcript.
    mocks.resetRenders();
    view.frame();
    expect(mocks.renders()).toBe(0);

    // Scrolled just past both, the spacer above the window is their two heights
    // and nothing else: 2 + 4, not the task card's 4 charged twice.
    view.jump(32);
    view.frame();
    expect(view.mounted()[0]).toBe('0002');
    expect(view.spacers().top).toBe(6);
  });

  it('reaches the tail past turns that paint no rows of their own', () => {
    const rows = Array.from({ length: 2000 }, () => 3);
    // `renderNothing` and a hidden goal card both leave a childless box: Yoga
    // computes 0 rows while `Renderable.height` reports a clamped 1.
    for (let index = 1970; index < 2000; index++) rows[index] = 0;
    const view = mountHosted({ rows });
    view.frame();
    for (let pass = 0; pass < 6; pass++) {
      view.jump(view.host.scrollHeight - 24);
      view.frame();
    }
    expect(view.mounted().at(-1)).toBe('1999');
    expect(view.spacers().bottom).toBe(0);
  });

  it('sizes the window from the host viewport, not the height prop', () => {
    const rows = Array.from({ length: 2000 }, () => 3);
    const view = mountHosted({ rows, viewportRows: 12, propRows: 24 });
    view.frame();
    view.jump(4000);
    view.frame();
    // Twelve rows of viewport plus the overscan on each side, at four rows a
    // turn — not the twenty-four the prop would have bought, which reaches
    // three turns further.
    expect(view.mounted()[0]).toBe('1322');
    expect(view.mounted().at(-1)).toBe('1337');
  });

  it("sizes the top spacer from each turn's own height", () => {
    const items = Array.from({ length: 40 }, (_, index) => ({
      kind: 'user' as const,
      id: `u${index}`,
      text: `TURN_${String(index).padStart(4, '0')}`,
    }));
    const rows = Array.from({ length: 40 }, (_, index) =>
      index === 20 ? 50 : 5,
    );
    const view = mountHosted({ items, rows });
    view.frame();

    // Walk down in steps short enough that every turn is measured on the way,
    // then hold the spacer to the sum of the turns' own heights.
    for (let top = 0; top <= 240; top += 12) {
      view.jump(top);
      view.frame();
    }
    const start = Number(view.mounted()[0]);
    expect(start).toBeGreaterThan(20);
    const expected = rows
      .slice(0, start)
      .reduce((sum, laidOut) => sum + laidOut + 1, 0);
    expect(view.spacers().top).toBe(expected);
  });

  it('paints nothing for a turn that throws and keeps the rest', () => {
    const items: LiveHistoryItem[] = Array.from({ length: 40 }, (_, index) =>
      index === 7
        ? ({
            kind: 'task',
            id: 'boom',
            name: 'TURN_0007',
            description: '',
            progress: undefined,
          } as unknown as LiveHistoryItem)
        : {
            kind: 'user' as const,
            id: `u${index}`,
            text: `TURN_${String(index).padStart(4, '0')}`,
          },
    );
    const rows = Array.from({ length: 40 }, () => 5);
    rows[7] = 0;
    const view = mountHosted({ items, rows });
    view.frame();
    expect(view.mounted()).toContain('0006');
    expect(view.mounted()).toContain('0008');
    expect(view.mounted()).not.toContain('0007');
    // The boundary's own fallback draws two `text` elements, which is two more
    // native buffers in the transcript that ran out of them. `renderNothing`
    // is what keeps a failed turn at zero.
    expect(view.container.textContent).not.toContain(
      'Something went wrong while rendering',
    );
  });

  it('drops the frame and scroll-bar subscriptions on unmount', () => {
    const rows = Array.from({ length: 2000 }, () => 3);
    const view = mountHosted({ rows });
    view.frame();
    expect(view.scrollListeners()).toBe(1);
    expect(mocks.renderer.count('frame')).toBe(1);
    view.unmount();
    expect(mocks.renderer.count('frame')).toBe(0);
    expect(view.scrollListeners()).toBe(0);
  });
});

it('preserves subscription success styles through history projection and folding', () => {
  const event = projectItemToStreamEvent(
    {
      type: 'info',
      presentation: 'subscription-success',
      text: '✓ Signed in successfully · builder@example.com\n✓ Current plan: Qwen Pro. Qwen Code is ready.\n  Model: qwen3.8-max. Run /upgrade to upgrade your plan, /usage to view usage, or /model to switch models.\n  Common commands: /usage   /upgrade   /model   /status   /logout',
    },
    {},
  );
  expect(event).not.toBeNull();
  const { container, getByText } = render(
    <OpenTuiTranscriptView items={foldLiveEvent([], event!)} />,
  );
  expect(container.textContent).not.toContain('●');
  expect(container.querySelectorAll(`[data-fg="${C.green}"]`)).toHaveLength(2);
  expect(
    getByText('Signed in successfully · builder@example.com').getAttribute(
      'data-fg',
    ),
  ).toBe(C.text);
  expect(
    getByText('Current plan: Qwen Pro. Qwen Code is ready.').getAttribute(
      'data-fg',
    ),
  ).toBe(C.text);
  expect(
    getByText(
      'Model: qwen3.8-max. Run /upgrade to upgrade your plan, /usage to view usage, or /model to switch models.',
    ).getAttribute('data-fg'),
  ).toBe(C.dim);
  expect(
    getByText(
      'Common commands: /usage   /upgrade   /model   /status   /logout',
      {
        normalizer: (text) => text.trim(),
      },
    ).getAttribute('data-fg'),
  ).toBe(C.dim);
});

describe('Ink compact read-summary parity', () => {
  const mountReadGroup = (
    status = ToolCallStatus.Success,
    options: {
      fullDetail?: boolean;
      approval?: boolean;
      userInitiated?: boolean;
      secondRead?: boolean;
    } = {},
  ) => {
    const group: HistoryItem = {
      id: 47001,
      type: 'tool_group',
      isUserInitiated: options.userInitiated,
      tools: [
        {
          callId: 'summary-read-a',
          name: 'ReadFile',
          description: 'owned-checkpoint.txt',
          status: options.approval ? ToolCallStatus.Confirming : status,
          resultDisplay: '',
          confirmationDetails: undefined,
        },
        ...(options.secondRead
          ? [
              {
                callId: 'summary-read-b',
                name: 'ReadFile',
                description: 'second.txt',
                status: ToolCallStatus.Success,
                resultDisplay: '',
                confirmationDetails: undefined,
              },
            ]
          : []),
      ],
    };
    let items: readonly LiveHistoryItem[];
    if (options.approval) {
      items = foldLiveEvent([], {
        type: 'tool-start',
        id: 'summary-read-a',
        tool: 'read_file',
        title: 'ReadFile',
      });
      items = foldLiveEvent(items, {
        type: 'tool-description',
        id: 'summary-read-a',
        description: 'owned-checkpoint.txt',
      });
      items = foldLiveEvent(items, {
        type: 'tool-history',
        item: group,
        pending: true,
      });
      items = foldLiveEvent(items, {
        type: 'confirm',
        id: 'summary-read-a',
        tool: 'read_file',
        title: 'Read owned-checkpoint.txt',
      });
      const awaiting = items.find((item) => item.kind === 'tool');
      expect(awaiting?.kind).toBe('tool');
      if (awaiting?.kind !== 'tool') throw new Error('Missing live read');
      expect(awaiting.done).toBe(false);
      expect(awaiting.confirm).toBe('pending');
      expect(awaiting.canonicalPending).toBe(true);
      expect(awaiting.canonicalHistoryItem).toBe(group);
      expect(group.tools[0].status).toBe(ToolCallStatus.Confirming);
    } else {
      items = projectHistoryToStreamEvents([group], {}).reduce<
        readonly LiveHistoryItem[]
      >(foldLiveEvent, []);
    }
    expect(snapshotCanonicalHistory(items)).toEqual([group]);
    const view = render(
      <OpenTuiTranscriptView
        items={items}
        thoughtsExpanded={options.fullDetail}
        awaitingCallId={options.approval ? 'summary-read-a' : undefined}
      />,
    );
    expect(items.every((item) => item.canonicalHistoryItem === group)).toBe(
      true,
    );
    expect(snapshotCanonicalHistory(items)).toEqual([group]);
    return view;
  };

  it('uses exactly the Ink successful single-read summary by default', () => {
    const view = mountReadGroup();
    try {
      expect(view.container.textContent).toContain('Read owned-checkpoint.txt');
      expect(view.container.textContent).not.toContain('ReadFile');
    } finally {
      view.unmount();
    }
  });

  it.each(['expanded', 'error', 'approval', 'user-initiated'] as const)(
    'retains the individual ReadFile label for canonical %s control',
    (mode) => {
      const view = mountReadGroup(
        mode === 'error' ? ToolCallStatus.Error : ToolCallStatus.Success,
        {
          fullDetail: mode === 'expanded',
          approval: mode === 'approval',
          userInitiated: mode === 'user-initiated',
        },
      );
      try {
        expect(view.container.textContent).toContain('ReadFile');
        expect(view.container.textContent).toContain('owned-checkpoint.txt');
      } finally {
        view.unmount();
      }
    },
  );

  it('summarizes two successful reads once in the same canonical group', () => {
    const view = mountReadGroup(ToolCallStatus.Success, { secondRead: true });
    try {
      const summary = 'Read 2 files';
      expect(view.container.textContent?.split(summary)).toHaveLength(2);
      expect(view.container.textContent).not.toContain('ReadFile');
    } finally {
      view.unmount();
    }
  });
});

describe('canonical compact group boundaries', () => {
  const read = (
    callId: string,
    description: string,
    status = ToolCallStatus.Success,
  ) => ({
    callId,
    name: 'ReadFile',
    description,
    args: { file_path: description },
    status,
    resultDisplay: '',
    confirmationDetails: undefined,
  });
  const foldGroups = (history: HistoryItem[]) =>
    projectHistoryToStreamEvents(history, {}).reduce<
      readonly LiveHistoryItem[]
    >(foldLiveEvent, []);

  it('fits read names to the current viewport without changing history', () => {
    const tools = [read('a', 'src/a.ts'), read('b', 'src/b.ts')];
    const history: HistoryItem[] = [{ id: 48000, type: 'tool_group', tools }];
    const before = structuredClone(history);
    const items = foldGroups(history);
    const summary = 'Read 2 files · src/{a.ts, b.ts}';
    const transcript = (width: number) => (
      <OpenTuiTranscriptView items={items} availableWidth={width} />
    );
    const view = render(transcript(summary.length + 2));
    try {
      expect(view.container.textContent).toContain(summary);
      expect(snapshotCanonicalHistory(items)).toEqual(before);
      view.rerender(transcript(summary.length + 1));
      expect(view.container.textContent).toContain('Read 2 files');
      expect(view.container.textContent).not.toContain('a.ts');
      expect(snapshotCanonicalHistory(items)).toEqual(before);
      view.rerender(<OpenTuiTranscriptView items={items} thoughtsExpanded />);
      expect(view.container.textContent).toContain('src/a.ts');
      expect(view.container.textContent).toContain('src/b.ts');
      expect(snapshotCanonicalHistory(items)).toEqual(before);
    } finally {
      view.unmount();
    }
  });

  it('keeps all sibling calls individual when one tool errors', () => {
    const history: HistoryItem[] = [
      {
        id: 48001,
        type: 'tool_group',
        tools: [
          read('ok', 'a.txt'),
          read('failed', 'b.txt', ToolCallStatus.Error),
        ],
      },
    ];
    const items = foldGroups(history);
    const view = render(<OpenTuiTranscriptView items={items} />);
    try {
      expect(view.container.textContent?.match(/ReadFile/g)).toHaveLength(2);
      expect(snapshotCanonicalHistory(items)).toEqual(history);
    } finally {
      view.unmount();
    }
  });

  it('keeps canceled output individual and omits the sibling read preview', () => {
    const items = foldGroups([
      {
        id: 48002,
        type: 'tool_group',
        tools: [
          read('first', 'src/a.ts'),
          read('second', 'src/b.ts'),
          read('cancelled', 'a.txt', ToolCallStatus.Canceled),
        ],
      },
    ]);
    const view = render(<OpenTuiTranscriptView items={items} />);
    try {
      expect(view.container.textContent).toContain('ReadFile');
      expect(view.container.textContent).toContain('Read 2 files');
      expect(view.container.textContent).not.toContain('src/');
      expect(
        view.container.querySelector('[data-attributes="128"]'),
      ).not.toBeNull();
    } finally {
      view.unmount();
    }
  });

  it('retains individual argument rows when real arguments are requested', () => {
    const items = foldGroups([
      {
        id: 48003,
        type: 'tool_group',
        tools: [read('args', 'a.txt')],
      },
    ]);
    const view = render(
      <OpenTuiTranscriptView items={items} showToolCallArgs />,
    );
    try {
      expect(view.container.textContent).toContain('ReadFile');
      expect(view.container.textContent).toContain('file_path');
    } finally {
      view.unmount();
    }
  });

  it('does not join different canonical groups that reuse one wire ID', () => {
    const history: HistoryItem[] = [
      { id: 48004, type: 'tool_group', tools: [read('same-wire', 'a.txt')] },
      { id: 48005, type: 'tool_group', tools: [read('same-wire', 'b.txt')] },
    ];
    const items = foldGroups(history);
    const sourceRows = [...items];
    const view = render(<OpenTuiTranscriptView items={items} />);
    try {
      expect(view.container.textContent).toContain('Read a.txt');
      expect(view.container.textContent).toContain('Read b.txt');
      expect(view.container.textContent).not.toContain('Read a.txt, b.txt');
      expect(snapshotCanonicalHistory(items)).toEqual(history);
      expect(items.every((item, index) => item === sourceRows[index])).toBe(
        true,
      );
    } finally {
      view.unmount();
    }
  });

  it('builds the complete group summary before viewport slicing', () => {
    const history: HistoryItem[] = [
      {
        id: 48006,
        type: 'tool_group',
        tools: Array.from({ length: 200 }, (_, index) =>
          read(`read-${index}`, `file-${index}.txt`),
        ),
      },
    ];
    const items = foldGroups(history);
    const view = render(
      <OpenTuiTranscriptView items={items} availableTerminalHeight={5} />,
    );
    try {
      expect(view.container.textContent).toContain('Read 200 files');
      expect(snapshotCanonicalHistory(items)).toEqual(history);
      expect(items.filter((item) => item.kind === 'tool')).toHaveLength(200);
    } finally {
      view.unmount();
    }
  });

  it.each([
    'completed',
    'failed',
    'cancelled',
    'running',
    'background',
  ] as const)(
    'keeps the read sibling individual for a %s subagent group',
    (status) => {
      const history: HistoryItem[] = [
        {
          id: 48007,
          type: 'tool_group',
          tools: [
            read('read-sibling', 'a.txt'),
            {
              callId: 'agent-sibling',
              name: 'Agent',
              description: 'inspect imports',
              status: ToolCallStatus.Success,
              resultDisplay: {
                type: 'task_execution',
                subagentName: 'reviewer',
                taskDescription: 'inspect imports',
                taskPrompt: 'check imports',
                status,
                terminateReason: 'finished',
              },
              confirmationDetails: undefined,
            },
          ],
        },
      ];
      const items = foldGroups(history);
      const view = render(<OpenTuiTranscriptView items={items} />);
      try {
        expect(view.container.textContent).toContain('ReadFile');
        expect(view.container.textContent).toContain('a.txt');
        expect(snapshotCanonicalHistory(items)).toEqual(history);
      } finally {
        view.unmount();
      }
    },
  );

  it('keeps the read sibling individual for a nested subagent confirmation', () => {
    const history: HistoryItem[] = [
      {
        id: 48008,
        type: 'tool_group',
        tools: [
          read('read-sibling', 'a.txt'),
          {
            callId: 'agent-sibling',
            name: 'Agent',
            description: 'inspect imports',
            status: ToolCallStatus.Success,
            resultDisplay: {
              type: 'task_execution',
              subagentName: 'reviewer',
              taskDescription: 'inspect imports',
              taskPrompt: 'check imports',
              status: 'running',
              pendingConfirmation: {
                type: 'info',
                title: 'Approve?',
                prompt: 'Allow this read?',
                onConfirm: async () => {},
              },
            },
            confirmationDetails: undefined,
          },
        ],
      },
    ];
    const view = render(<OpenTuiTranscriptView items={foldGroups(history)} />);
    try {
      expect(view.container.textContent).toContain('ReadFile');
      expect(view.container.textContent).toContain('a.txt');
    } finally {
      view.unmount();
    }
  });

  it.each([ToolCallStatus.Executing, ToolCallStatus.Success])(
    'keeps the read sibling individual when a PTY-bearing tool is %s',
    (status) => {
      const items = foldGroups([
        {
          id: 48009,
          type: 'tool_group',
          tools: [
            read('read-sibling', 'a.txt'),
            {
              callId: 'pty-sibling',
              name: 'Shell',
              description: 'owned shell',
              status,
              ptyId: 42,
              resultDisplay: '',
              confirmationDetails: undefined,
            },
          ],
        },
      ]);
      const view = render(<OpenTuiTranscriptView items={items} />);
      try {
        expect(view.container.textContent).toContain('ReadFile');
        expect(view.container.textContent).toContain('owned shell');
      } finally {
        view.unmount();
      }
    },
  );

  it('still summarizes when the arguments toggle has no arguments to render', () => {
    const tool = { ...read('empty-args', 'a.txt'), args: {} };
    const items = foldGroups([
      { id: 48010, type: 'tool_group', tools: [tool] },
    ]);
    const view = render(
      <OpenTuiTranscriptView items={items} showToolCallArgs />,
    );
    try {
      expect(view.container.textContent).toContain('Read a.txt');
      expect(view.container.textContent).not.toContain('ReadFile');
    } finally {
      view.unmount();
    }
  });

  it('preserves the individual image-bearing read and canonical image bytes', () => {
    const history: HistoryItem[] = [
      {
        id: 48011,
        type: 'tool_group',
        tools: [
          {
            ...read('image-read', 'image.png'),
            images: [{ mimeType: 'image/png', data: 'owned-image-data' }],
          },
        ],
      },
    ];
    const items = foldGroups(history);
    const view = render(<OpenTuiTranscriptView items={items} />);
    try {
      expect(view.container.textContent).toContain('ReadFile');
      expect(snapshotCanonicalHistory(items)).toEqual(history);
    } finally {
      view.unmount();
    }
  });
});

it('bounds screen-reader native history mounts while retaining the latest item', () => {
  const items: LiveHistoryItem[] = Array.from({ length: 2500 }, (_, index) => ({
    kind: 'user',
    id: `reader-${index}`,
    text: `Readable item ${index}`,
  }));
  const view = render(
    <OpenTuiTranscriptView
      screenReader
      items={items}
      availableTerminalHeight={18}
    />,
  );
  try {
    expect(
      view.container.querySelectorAll('[data-id^="screen-reader-item-"]')
        .length,
    ).toBeLessThanOrEqual(MAX_MOUNTED_ITEMS);
    expect(view.container.textContent).toContain('Readable item 2499');
  } finally {
    view.unmount();
  }
});

it('localizes the screen-reader history range without translating user content', async () => {
  const { setLanguageAsync } = await import('../../i18n/index.js');
  await setLanguageAsync('zh');
  const items: LiveHistoryItem[] = [
    {
      kind: 'user',
      id: 'localized-range',
      text: 'Untranslated user body',
    },
  ];
  const view = render(
    <OpenTuiTranscriptView
      screenReader
      items={items}
      availableTerminalHeight={18}
    />,
  );
  try {
    expect(view.container.textContent).toContain('历史记录 1-1，共 1 条。');
    expect(view.container.textContent).toContain('Untranslated user body');
    expect(view.container.textContent).toContain(
      '按 Shift+上/下或 PageUp/PageDown 阅读历史；按 Ctrl+Home/End 跳到最早/最新。',
    );
  } finally {
    view.unmount();
    await setLanguageAsync('en');
  }
});

it('keeps the invariant navigation help out of the changing range node', () => {
  const items: LiveHistoryItem[] = [
    { kind: 'user', id: 'range-help', text: 'Untranslated user body' },
  ];
  const view = render(
    <OpenTuiTranscriptView
      screenReader
      items={items}
      availableTerminalHeight={18}
    />,
  );
  try {
    const range = view.container.querySelector(
      '[data-id="screen-reader-history-window"]',
    );
    const help = view.container.querySelector(
      '[data-id="screen-reader-history-help"]',
    );
    expect(range?.textContent).toBe('History items 1-1 of 1');
    expect(help?.textContent).toContain('Shift+Up/Down');
  } finally {
    view.unmount();
  }
});

it('publishes actual Mod markdown and distinct replay tool producers through presentation', () => {
  // Read the actual host output, including IDs and Markdown content, rather
  // than constructing the producer/consumer key convention again in the test.
  const publicNode = (element: Element): Renderable => {
    const prototype =
      element.tagName === 'MARKDOWN'
        ? MarkdownRenderable.prototype
        : element.tagName === 'SPAN'
          ? TextBufferRenderable.prototype
          : Renderable.prototype;
    return Object.assign(Object.create(prototype), {
      id: element.getAttribute('data-id') ?? '',
      visible: true,
      isDestroyed: false,
      content: element.getAttribute('content') ?? '',
      plainText: element.textContent ?? '',
      children:
        element.tagName === 'MARKDOWN' || element.tagName === 'SPAN'
          ? []
          : [...element.children].map(publicNode),
    }) as Renderable;
  };
  const group = (id: number, result: string): HistoryItem => ({
    id,
    type: 'tool_group',
    batchId: `batch-${id}`,
    tools: [
      {
        callId: 'same-wire',
        name: 'run_shell_command',
        description: 'owned command',
        status: ToolCallStatus.Success,
        resultDisplay: result,
        confirmationDetails: undefined,
      },
    ],
  });
  const tools = projectHistoryToStreamEvents(
    [
      group(9101, 'FIRST_DISTINCT_TOOL_RESULT'),
      group(9102, 'SECOND_DISTINCT_TOOL_RESULT'),
    ],
    {},
  ).reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []);
  const items: readonly LiveHistoryItem[] = [
    {
      kind: 'assistant',
      id: 'actual-mod-reply',
      text: 'ORIGINAL_BODY',
      streaming: false,
    },
    ...tools,
  ];
  const mod = vi
    .spyOn(modRowHooks, 'useModRow')
    .mockImplementation((_config, _sessionId, input) =>
      input
        ? {
            ...(input.props as ModAssistantMessageProps),
            text: '**MOD_OWNED_BODY**',
          }
        : undefined,
    );
  const view = render(
    <OpenTuiTranscriptView
      screenReader
      items={items}
      availableTerminalHeight={60}
      modRows={{ config: {} as Config, sessionId: 'owned-session' }}
    />,
  );
  const events = new EventEmitter();
  let output = '';
  const presentation = new ScreenReaderPresentation(
    new ScreenReaderOutputWriter((chunk) => {
      output += chunk;
    }),
  );
  const history = Object.assign(Object.create(Renderable.prototype), {
    id: 'screen-reader-history',
    visible: true,
    isDestroyed: false,
    children: [] as Renderable[],
  }) as Renderable & { children: Renderable[] };
  // Entry's container is outside this transcript producer.
  const root = Object.assign(Object.create(Renderable.prototype), {
    id: '',
    visible: true,
    isDestroyed: false,
    children: [history],
  }) as Renderable;
  const stop = presentation.observeFrames(events, () => root);
  try {
    presentation.setHistory({}, items);
    history.children = [...view.container.children].map(publicNode);
    events.emit('frame');
    expect(output).toContain('MOD_OWNED_BODY');
    expect(output).not.toContain('**MOD_OWNED_BODY**');
    expect(output).not.toContain('ORIGINAL_BODY');
    expect(output.split('FIRST_DISTINCT_TOOL_RESULT')).toHaveLength(2);
    expect(output.split('SECOND_DISTINCT_TOOL_RESULT')).toHaveLength(2);
    const first = output;
    events.emit('frame');
    expect(output).toBe(first);
  } finally {
    stop();
    view.unmount();
    mod.mockRestore();
  }
});

it('announces the navigation help once across item arrivals and window slides', () => {
  // The renderable a row is spoken from lives as long as its host node, so the
  // bridge caches by element: a re-mounted row would arrive as a new instance
  // and append again. The keyed item array is a nested array child, which owns
  // its own fragment slot, so the trailing rows keep their position.
  const cache = new WeakMap<Element, Renderable>();
  const publicNode = (element: Element): Renderable => {
    const leaf = element.tagName === 'MARKDOWN' || element.tagName === 'SPAN';
    const prototype =
      element.tagName === 'MARKDOWN'
        ? MarkdownRenderable.prototype
        : element.tagName === 'SPAN'
          ? TextBufferRenderable.prototype
          : Renderable.prototype;
    let node = cache.get(element);
    if (!node) {
      node = Object.assign(Object.create(prototype), {
        id: element.getAttribute('data-id') ?? '',
        visible: true,
        isDestroyed: false,
        children: [] as Renderable[],
      }) as Renderable & { children: Renderable[] };
      cache.set(element, node);
    }
    Object.assign(node, {
      content: element.getAttribute('content') ?? '',
      plainText: element.textContent ?? '',
      children: leaf ? [] : [...element.children].map(publicNode),
    });
    return node;
  };
  const events = new EventEmitter();
  let output = '';
  const presentation = new ScreenReaderPresentation(
    new ScreenReaderOutputWriter((chunk) => {
      output += chunk;
    }),
  );
  const history = Object.assign(Object.create(Renderable.prototype), {
    id: 'screen-reader-history',
    visible: true,
    isDestroyed: false,
    children: [] as Renderable[],
  }) as Renderable & { children: Renderable[] };
  const root = Object.assign(Object.create(Renderable.prototype), {
    id: '',
    visible: true,
    isDestroyed: false,
    children: [history],
  }) as Renderable;
  const owner = {};
  const stop = presentation.observeFrames(events, () => root);
  const helpCount = () =>
    (output.match(/Shift\+Up\/Down or PageUp\/Down to read history/g) ?? [])
      .length;
  const user = (id: string): LiveHistoryItem => ({
    kind: 'user',
    id,
    text: `Body ${id}`,
  });
  let items: LiveHistoryItem[] = [user('h1')];
  const view = render(
    <OpenTuiTranscriptView
      screenReader
      items={items}
      availableTerminalHeight={40}
    />,
  );
  const frame = (height: number) => {
    view.rerender(
      <OpenTuiTranscriptView
        screenReader
        items={items}
        availableTerminalHeight={height}
      />,
    );
    history.children = [...view.container.children].map(publicNode);
    presentation.setHistory(owner, items);
    events.emit('frame');
  };
  try {
    frame(40);
    expect(helpCount()).toBe(1);
    for (const id of ['h2', 'h3', 'h4']) {
      items = [...items, user(id)];
      frame(40);
    }
    expect(helpCount()).toBe(1);
    // A long transcript whose bottom-anchored window slides on every arrival.
    items = Array.from({ length: 40 }, (_, i) => user(`long-${i}`));
    frame(12);
    expect(helpCount()).toBe(1);
    for (let i = 40; i < 46; i++) {
      items = [...items, user(`long-${i}`)];
      frame(12);
    }
    expect(helpCount()).toBe(1);
  } finally {
    stop();
    view.unmount();
  }
});
