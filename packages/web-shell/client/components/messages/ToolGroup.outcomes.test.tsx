// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider, loadLanguage } from '../../i18n';
import { fileAction } from './tool-outcome-summary';
import {
  ToolDetailsContext,
  type ToolDetailsLoader,
} from './tools/ToolDetailsContext';
import { ToolGroup } from './ToolGroup';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const container = document.createElement('div');
let root: ReturnType<typeof createRoot> | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function renderGroup(
  calls: Array<Partial<ACPToolCall>>,
  language: 'en' | 'zh-CN' | 'ja' = 'en',
  loader?: ToolDetailsLoader,
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const tools = calls.map(
    (call, index): ACPToolCall => ({
      callId: String(index),
      toolName: 'ReadFile',
      status: 'completed',
      ...call,
    }),
  );
  root = createRoot(container);
  act(() =>
    root?.render(
      <I18nProvider language={language}>
        <ToolDetailsContext.Provider value={loader}>
          <ToolGroup tools={tools} compactSummary />
        </ToolDetailsContext.Provider>
      </I18nProvider>,
    ),
  );
  return container.querySelector('button')!;
}

it('classifies raw wire names', () => {
  expect(fileAction('WriteFile')).toBe('editedFiles');
  expect(fileAction('ReadFile')).toBe('readFiles');
});

const read = { args: { path: 'a' } };

it('counts projected agent cancellations before failures, not MCP data', () => {
  const agent = { toolName: 'Agent', rawOutput: { status: 'cancelled' } };
  const header = renderGroup([
    read,
    agent,
    { ...agent, status: 'failed' },
    { ...agent, toolName: 'mcp__jobs__lookup' },
  ]);
  expect(header.textContent).toContain('success on 1 file');
  expect(header.textContent).toContain('2 cancelled');
  expect(header.textContent).not.toContain('failed');
});

it('uses Japanese punctuation around file outcomes', async () => {
  await loadLanguage('ja');
  expect(renderGroup([read, read], 'ja').textContent).toBe(
    '2 ファイル読み取り（1 ファイルで成功）',
  );
});

it('keeps the managed summary with a detail loader', () => {
  expect(renderGroup([read, read], 'en', vi.fn()).textContent).toBe(
    'Read files 2 times',
  );
});

it('keeps a single shell cancellation visible when expanded', () => {
  const header = renderGroup([{ toolName: 'Shell', wasCancelled: true }, read]);
  act(() => header.click());
  expect(header.getAttribute('aria-expanded')).toBe('true');
  expect(header.textContent).toContain('1 cancelled');
});

it('keeps the fallback for unclassified calls', () => {
  const other = { toolName: 'unknown' };
  expect(renderGroup([other, other]).textContent).toBe('Called 2 other tools');
});

it('marks a lower bound only for actions with missing paths', () => {
  const header = renderGroup([
    { args: { path: 'a' } },
    {},
    { toolName: 'write', args: { path: 'a' } },
  ]);
  expect(header.textContent).toBe(
    '1 file edit (success on 1 file) · 2 file reads (success on ≥1 file)',
  );
});

it('counts distinct successful paths separately for reads and edits', () => {
  const args = { file_path: 'a/index.ts' };
  const header = renderGroup(
    [
      { args },
      { toolName: 'read_file', args: { path: 'a/index.ts' } },
      { toolName: 'Read', args: { path: 'b/index.ts' } },
      { toolName: 'write_file', args },
      { toolName: 'EditFile', args },
      { toolName: 'edit', status: 'failed', args: { path: 'c.ts' } },
      { status: 'failed', wasCancelled: true, args: { path: 'd.ts' } },
      { wasCancelled: true, args: { path: 'e.ts' } },
      { toolName: 'grep' },
    ],
    'zh-CN',
  );
  expect(header.getAttribute('aria-expanded')).toBe('false');
  expect(header.textContent).toContain('编辑文件 3 次（成功 1 个文件）');
  expect(header.textContent).toContain('读取文件 5 次（成功 2 个文件）');
  expect(header.textContent).toContain('搜索 1 次');
  expect(header.textContent).toContain('失败 1 · 取消 2');
});

it('does not infer paths from titles, output, blank arguments or MCP calls', () => {
  const header = renderGroup([
    { title: 'ReadFile: a.ts', rawOutput: 'a.ts' },
    { args: { path: '  ' } },
    { args: { file_path: 42 } },
    { toolName: 'mcp__local-files__read_file', args: { path: 'a.ts' } },
    { toolName: 'mcp__browser__click', status: 'failed' },
  ]);
  expect(header.textContent).toContain('3 file reads');
  expect(header.textContent).not.toContain('success on');
  expect(header.textContent?.match(/1 failed/g)).toHaveLength(1);
});

it('retains known file results alongside compact agents and a single failed shell', () => {
  const header = renderGroup([
    { toolName: 'Agent' },
    { args: { path: 'a' } },
    { args: { path: 'a' } },
    { toolName: 'Shell', status: 'failed' },
  ]);
  expect(header.textContent).toContain('1 agent');
  expect(header.textContent).toContain('2 file reads (success on 1 file)');
  expect(header.textContent).toContain('1 failed');
});

it('leaves shell failures to history and hands cancellations back on expand', () => {
  const header = renderGroup([
    { toolName: 'Shell', status: 'failed' },
    { toolName: 'Shell', status: 'failed', wasCancelled: true },
    { toolName: 'edit', status: 'failed', args: { path: 'a' } },
    { toolName: 'mcp__server__lookup', status: 'failed' },
  ]);
  expect(header.textContent).toContain('Non-shell: 2 failed · 1 cancelled');
  expect(header.textContent).not.toContain('success on');
  expect(header.nextElementSibling?.textContent).toBe('1 failed');
  act(() => header.click());
  expect(header.textContent).not.toContain('cancelled');
  expect(header.nextElementSibling?.textContent).toContain('1 cancelled');
  expect(
    container.querySelectorAll('[data-transcript-tool-call-id]'),
  ).toHaveLength(4);
});
