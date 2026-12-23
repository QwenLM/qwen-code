// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  ToolDetailsContext,
  type LoadedToolDetails,
  type ToolDetailsLoader,
} from '../messages/tools/ToolDetailsContext';
import type { TrajectoryToolRow, TrajectoryTurn } from '../../trajectory/types';
import type { TrajectoryExecutionRow } from '../../trajectory/project-trajectory-executions';
import { TrajectoryDetail } from './TrajectoryDetail';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function toolRow(
  overrides: Partial<TrajectoryToolRow['block']> = {},
): TrajectoryToolRow {
  return {
    kind: 'tool',
    key: 'tool:call-1',
    turnIndex: 1,
    depth: 0,
    block: {
      id: 'b-tool-1',
      kind: 'tool',
      toolCallId: 'call-1',
      toolName: 'read_file',
      title: 'Read README.md',
      status: 'completed',
      segmentId: 'item_tool_1',
      sourceRecordIds: ['item_tool_1'],
      ...overrides,
    } as TrajectoryToolRow['block'],
  };
}

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

interface DetailProps {
  row?: TrajectoryToolRow;
  loader?: ToolDetailsLoader;
  turn?: TrajectoryTurn;
  execution?: TrajectoryExecutionRow;
}

function mountDetail(props: DetailProps = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const render = (next: DetailProps) => {
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ToolDetailsContext.Provider value={next.loader}>
            <TrajectoryDetail
              presentation="side"
              title="Read README.md"
              row={next.row}
              turn={next.turn}
              execution={next.execution}
              onClose={vi.fn()}
            />
          </ToolDetailsContext.Provider>
        </I18nProvider>,
      );
    });
  };
  render(props);
  return { container, rerender: render };
}

describe('TrajectoryDetail on-demand tool details', () => {
  it('shows loading status while fetching and then renders Path fact, Input, Output, and Raw JSON', async () => {
    const pending = deferred<LoadedToolDetails>();
    const loader = vi.fn(() => pending.promise);
    const { container: el } = mountDetail({ row: toolRow(), loader });
    await flush();

    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith('item_tool_1', expect.any(AbortSignal));
    const outputBefore = el.querySelector('[data-section="output"]');
    expect(outputBefore?.textContent).toContain('Loading…');
    expect(outputBefore?.textContent).not.toContain('Not recorded');

    pending.resolve({
      args: { file_path: 'README.md', offset: 1 },
      rawOutput: '# Project Readme\nWelcome',
      notes: [],
    });
    await flush();

    expect(el.textContent).toContain('README.md');
    expect(el.querySelector('[data-section="input"]')?.textContent).toContain(
      '"file_path": "README.md"',
    );
    expect(el.querySelector('[data-section="output"]')?.textContent).toContain(
      '# Project Readme',
    );
    const rawSection = el.querySelector('[data-section="raw"]');
    expect(rawSection?.textContent).toContain('rawInput');
    expect(rawSection?.textContent).toContain('# Project Readme');
  });

  it('renders a Unified Diff for edit tools and attaches result_unavailable and media_omitted notes', async () => {
    const loader = vi.fn(async () => ({
      args: {
        file_path: 'src/app.ts',
        old_string: 'const mode = "old";',
        new_string: 'const mode = "new";',
      },
      rawOutput: undefined,
      notes: ['result_unavailable', 'media_omitted'] as const,
    }));
    const { container: el } = mountDetail({
      row: toolRow({
        toolName: 'edit',
        title: 'Edit src/app.ts',
      }),
      loader,
    });
    await flush();

    const output = el.querySelector('[data-section="output"]');
    expect(output?.textContent).toContain('const mode = "old";');
    expect(output?.textContent).toContain('const mode = "new";');
    expect(output?.textContent).toContain('Output is unavailable');
    expect(output?.textContent).toContain(
      'Images and files in the result are not shown.',
    );
    // Input collapses automatically when a diff is shown as the primary output.
    const input = el.querySelector('details[data-section="input"]');
    expect(input).not.toBeNull();
  });

  it('renders Command, Output, and Other metadata for structured shell results', async () => {
    const loader = vi.fn(async () => ({
      args: { command: 'npm test' },
      rawOutput: {
        type: 'shell_result',
        version: 1,
        text: 'all 12 tests passed',
        output: 'all 12 tests passed',
        outcome: 'completed',
        exitCode: 0,
        signal: null,
        pid: 4242,
        directory: '/workspace',
        truncated: false,
        error: null,
        notices: [],
        outputFiles: [],
      },
      notes: [],
    }));
    const { container: el } = mountDetail({
      row: toolRow({
        toolName: 'run_shell_command',
        title: 'Run npm test',
      }),
      loader,
    });
    await flush();

    const input = el.querySelector('[data-section="input"]');
    expect(input?.textContent).toContain('Command');
    expect(input?.textContent).toContain('npm test');
    expect(el.querySelector('[data-section="output"]')?.textContent).toContain(
      'all 12 tests passed',
    );
    const other = el.querySelector('[data-section="other"]');
    expect(other?.textContent).toContain('/workspace');
  });

  it('displays input_too_large, result_unavailable, and media_omitted notes without copy buttons on empty sections', async () => {
    const loader = vi.fn(async () => ({
      args: undefined,
      rawOutput: undefined,
      notes: [
        'input_too_large',
        'result_unavailable',
        'media_omitted',
      ] as const,
    }));
    const { container: el } = mountDetail({ row: toolRow(), loader });
    await flush();

    const input = el.querySelector('[data-section="input"]');
    expect(input?.textContent).toContain('Arguments are too large to show.');
    expect(input?.querySelector('button[aria-label^="Copy"]')).toBeNull();

    const output = el.querySelector('[data-section="output"]');
    expect(output?.textContent).toContain('Output is unavailable');
    expect(output?.textContent).toContain(
      'Images and files in the result are not shown.',
    );
    expect(output?.textContent).not.toContain('Not recorded');
    expect(output?.querySelector('button[aria-label^="Copy"]')).toBeNull();
  });

  it('loads details for failed and cancelled tools and falls back to sourceRecordIds when segmentId is absent', async () => {
    const loader = vi.fn(async (id: string) => ({
      args: { file_path: `${id}.ts` },
      rawOutput: `failed:${id}`,
      notes: [],
    }));
    const { container: el, rerender } = mountDetail({
      row: toolRow({
        status: 'failed',
        segmentId: undefined,
        sourceRecordIds: ['  rec_failed_1  '],
      }),
      loader,
    });
    await flush();

    expect(loader).toHaveBeenCalledWith(
      'rec_failed_1',
      expect.any(AbortSignal),
    );
    expect(el.querySelector('[data-section="output"]')?.textContent).toContain(
      'failed:rec_failed_1',
    );

    rerender({
      row: toolRow({
        status: 'cancelled',
        segmentId: 'item_cancelled_2',
        sourceRecordIds: ['item_cancelled_2'],
      }),
      loader,
    });
    await flush();

    expect(loader).toHaveBeenCalledWith(
      'item_cancelled_2',
      expect.any(AbortSignal),
    );
    expect(el.querySelector('[data-section="output"]')?.textContent).toContain(
      'failed:item_cancelled_2',
    );
  });

  it('prefers a trimmed segmentId over sourceRecordIds when both are present', async () => {
    const loader = vi.fn(async (id: string) => ({
      args: { file_path: `${id}.ts` },
      rawOutput: `loaded:${id}`,
      notes: [],
    }));
    const { container: el } = mountDetail({
      row: toolRow({
        segmentId: '  item_segment_1  ',
        sourceRecordIds: ['record_fallback'],
      }),
      loader,
    });
    await flush();

    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith(
      'item_segment_1',
      expect.any(AbortSignal),
    );
    expect(el.querySelector('[data-section="output"]')?.textContent).toContain(
      'loaded:item_segment_1',
    );
  });

  it('skips loading when a turn or execution is selected even if a tool row is passed', async () => {
    const loader = vi.fn(async () => ({
      args: { file_path: 'README.md' },
      rawOutput: 'loaded',
      notes: [],
    }));
    const turn = {
      index: 1,
      rowKeys: ['tool:call-1'],
      requestCount: 1,
      toolCount: 1,
      requestMs: 10,
      partial: false,
    };
    const { rerender } = mountDetail({
      row: toolRow(),
      loader,
      turn,
    });
    await flush();
    expect(loader).not.toHaveBeenCalled();

    const execution = {
      key: 'execution',
      name: 'shell',
      status: 'success',
      startedAt: 100,
      endedAt: 500,
      durationMs: 123,
      entry: {
        status: 'success',
        conflicted: false,
        event: {
          v: 1,
          kind: 'tool',
          phase: 'ended',
          executionId: 'execution',
          sessionId: 's',
          callId: 'call',
          toolName: 'shell',
          executionStatus: 'success',
          outcome: 'cancelled',
          startedAt: 100,
          endedAt: 500,
          executionDurationMs: 123,
        },
      } as TrajectoryExecutionRow['entry'],
    };
    rerender({ row: toolRow(), loader, execution });
    await flush();
    expect(loader).not.toHaveBeenCalled();
  });

  it('keeps recorded payloads while filling only the missing one from the loader', async () => {
    const loader = vi.fn(async () => ({
      args: { loaded: true },
      rawOutput: 'loaded output',
      notes: [],
    }));
    const { container: el } = mountDetail({
      row: toolRow({ rawInput: { existing: true } }),
      loader,
    });
    await flush();

    expect(loader).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-section="input"]')?.textContent).toContain(
      '"existing": true',
    );
    expect(
      el.querySelector('[data-section="input"]')?.textContent,
    ).not.toContain('"loaded": true');
    expect(el.querySelector('[data-section="output"]')?.textContent).toContain(
      'loaded output',
    );
  });

  it('skips loading for running tools, tools without persisted item ids, and blocks that already recorded payloads', async () => {
    const loader = vi.fn(async () => ({
      args: { a: 1 },
      rawOutput: 'loaded',
      notes: [],
    }));
    const { container: el, rerender } = mountDetail({
      row: toolRow({ status: 'in_progress' }),
      loader,
    });
    await flush();
    expect(loader).not.toHaveBeenCalled();

    rerender({
      row: toolRow({ segmentId: undefined, sourceRecordIds: undefined }),
      loader,
    });
    await flush();
    expect(loader).not.toHaveBeenCalled();

    rerender({
      row: toolRow({
        rawInput: { existing: true },
        rawOutput: 'existing output',
      }),
      loader,
    });
    await flush();
    expect(loader).not.toHaveBeenCalled();
    expect(el.querySelector('[data-section="output"]')?.textContent).toContain(
      'existing output',
    );
  });

  it('falls back cleanly to Not recorded when the tool details loader rejects', async () => {
    const loader = vi.fn(async () => {
      throw new Error('500 unavailable');
    });
    const { container: el } = mountDetail({ row: toolRow(), loader });
    await flush();

    expect(loader).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-section="output"]')?.textContent).toContain(
      'Not recorded',
    );
  });
});
