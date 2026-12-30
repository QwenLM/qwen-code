// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { getTranslator, I18nProvider } from '../../i18n';
import { ToolRevealFollowPauseProvider } from '../../toolRevealContext';
import type { DaemonWorkspaceContextValue } from '../../daemon/workspace/types.js';
import { WorkspaceRuntimeContext } from '../../utils/workspace-context.js';
import { WebShellCustomizationProvider } from '../../customization';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { ToolGroup } = await import('./ToolGroup');
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const pause = vi.fn();
let root: Root | undefined;
const host = document.createElement('div');
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  pause.mockClear();
  host.remove();
});

it.each(['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const)(
  'localizes both labels in %s',
  (language) => {
    const t = getTranslator(language);
    const en = getTranslator('en');
    const args = { count: 2, index: 1, path: 'src/a.ts' };
    for (const key of ['toolFileRollup.count', 'toolFileRollup.open']) {
      const label = t(key, args);
      expect(label.trim()).not.toBe('');
      expect(label).not.toBe(en(key, args));
    }
    expect(t('toolFileRollup.count', args)).toContain('2');
    expect(t('toolFileRollup.open', args)).toContain('1');
    expect(t('toolFileRollup.open', args)).toContain(args.path);
  },
);

function edit(
  callId: string,
  overrides: Partial<ACPToolCall> = {},
): ACPToolCall {
  return {
    callId,
    toolName: 'edit',
    status: 'completed',
    args: { file_path: 'src/a.ts' },
    ...overrides,
  };
}

function expand(
  tools: ACPToolCall[],
  mode: 'custom' | 'standalone' | 'daemon' | 'connected' = 'daemon',
  onOpen = vi.fn(),
) {
  const workspace =
    mode === 'standalone'
      ? undefined
      : ({
          status: mode === 'connected' ? 'connected' : 'idle',
          capabilities: { workspaceCwd: '/work' },
          client: {},
          actions: { stat: async () => ({ type: 'file' }) },
        } as unknown as DaemonWorkspaceContextValue);
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <ToolRevealFollowPauseProvider pause={pause}>
        <I18nProvider language="en">
          <WebShellCustomizationProvider
            value={
              mode === 'custom' ? { renderToolHeaderExtra: () => null } : {}
            }
          >
            <WorkspaceRuntimeContext.Provider value={workspace}>
              <ToolGroup
                tools={tools}
                workspaceCwd="/work"
                onTurnOutputOpen={onOpen}
              />
            </WorkspaceRuntimeContext.Provider>
          </WebShellCustomizationProvider>
        </I18nProvider>
      </ToolRevealFollowPauseProvider>,
    ),
  );
  expect(host.querySelector('[role="group"]')).toBeNull();
  const button = host.querySelector<HTMLButtonElement>(
    'button[aria-expanded]',
  )!;
  act(() => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('true');
  return host.querySelector('[role="group"]');
}

it('reveals the selected original diff, never summing cancelling changes', async () => {
  const group = expand([
    edit('first', {
      toolName: 'write_file',
      content: [{ type: 'diff', oldText: 'a', newText: 'b' }],
    }),
    edit('other', { args: { file_path: 'lib/a.ts' } }),
    edit('read', { toolName: 'read_file' }),
    edit('last', {
      args: undefined,
      locations: [{ file: 'src/a.ts' }],
      content: [{ type: 'diff', oldText: 'b', newText: 'a' }],
    }),
  ])!;
  expect(group.textContent).toContain('Edits: 2');
  expect(group.textContent).not.toMatch(/[+-]\d/);
  const buttons = group.querySelectorAll('button');
  expect(buttons).toHaveLength(2);
  const target = host.querySelector<HTMLElement>(
    '[data-transcript-tool-call-id="last"]',
  )!;
  const scroll = vi.fn();
  target.scrollIntoView = scroll;
  pause.mockClear();
  act(() => buttons[1].click());
  expect(pause).toHaveBeenCalledOnce();
  await new Promise(requestAnimationFrame);
  expect(scroll).toHaveBeenCalledWith({ block: 'center' });
  const rows = Array.from(
    host.querySelectorAll<HTMLElement>('[data-transcript-tool-call-id]'),
  );
  expect(rows.map((row) => row.dataset.transcriptToolCallId)).toEqual([
    'first',
    'other',
    'read',
    'last',
  ]);
  expect(rows[3].contains(document.activeElement)).toBe(true);
  expect(rows[3].textContent).toContain('-b');
  expect(
    rows[0].querySelector('[aria-expanded]')?.getAttribute('aria-expanded'),
  ).toBe('false');
});

it('opens the current workspace file when connected', async () => {
  const open = vi.fn();
  const group = expand([edit('1'), edit('2')], 'connected', open)!;
  await act(async () => {});
  const preview = group.querySelector<HTMLButtonElement>(
    'button[title="View the current file"]',
  )!;
  await act(async () => preview.click());
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      workspaceCwd: '/work',
      workspacePath: 'src/a.ts',
    }),
  );
});

it('counts calls without inventing patches or a file action when offline', async () => {
  const group = expand([edit('1'), edit('2')])!;
  await act(async () => {});
  expect(group.textContent).toContain('not a net diff');
  expect(group.querySelectorAll('button')).toHaveLength(2);
  expect(host.textContent).not.toMatch(/[+-]\d/);
});

it.each<Partial<ACPToolCall>>([
  { args: { path: 'src/A.ts' } },
  { args: { file_path: 'a.ts' } },
  { locations: [{ file: 'lib/a.ts' }] },
  { content: [{ type: 'diff', path: 'lib/a.ts' }] },
  { rawOutput: { filePath: 'lib/a.ts' } },
  { args: undefined, title: 'src/a.ts' },
  { parentToolCallId: 'agent' },
  { agentPath: '/root/sub' },
  { toolName: 'mcp__server__edit' },
  { callId: '' },
])('does not merge uncertain targets: %j', (overrides) => {
  expect(expand([edit('1'), edit('2', overrides)])).toBeNull();
});

it.each<Partial<ACPToolCall>>([
  { status: 'pending' },
  { status: 'in_progress' },
  { backgroundResultPending: true },
  { toolName: 'execute', status: 'in_progress' },
])('skips unfinished groups: %j', (overrides) => {
  expect(expand([edit('1'), edit('2'), edit('3', overrides)])).toBeNull();
});

it.each<Partial<ACPToolCall>>([
  { status: 'failed', toolName: 'execute' },
  { status: 'failed' },
  { wasCancelled: true },
])('keeps only successful edits around %j', (overrides) => {
  const group = expand([edit('1'), edit('2', overrides), edit('3')])!;
  expect(group.textContent).toContain('Edits: 2');
  expect(group.querySelectorAll('button')).toHaveLength(2);
});

it.each<Partial<ACPToolCall>>([
  { args: { filePath: 'src/a.ts' } },
  { args: { path: 'src/a.ts' } },
  { args: undefined, locations: [{ file: 'src/a.ts' }] },
  {
    args: undefined,
    content: [{ type: 'diff', path: 'src/a.ts', newText: 'a' }],
  },
])('accepts matching path evidence: %j', (overrides) => {
  expect(expand([edit('1'), edit('2', overrides)])?.textContent).toContain(
    'Edits: 2',
  );
});

it('escapes controls in labels but groups by the original path', () => {
  const args = { file_path: 'src/a\u202etxt.exe' };
  const literal = 'src/a\\u202etxt.exe';
  const group = expand([
    edit('1', { args }),
    edit('2', { args }),
    edit('3', { args: { file_path: literal } }),
    edit('4', { args: { file_path: literal } }),
    edit('5', { args: { file_path: 'src/a\tb' } }),
    edit('6', { args: { file_path: 'src/a\tb' } }),
  ])!;
  const groups = host.querySelectorAll('[role="group"]');
  expect(Array.from(groups, (row) => row.getAttribute('aria-label'))).toEqual([
    literal,
    'src/a\\\\u202etxt.exe',
    'src/a\\tb',
  ]);
  expect(group.querySelector('bdi')?.textContent).toBe(literal);
  expect(group.getAttribute('aria-label')).toBe(literal);
  expect(group.textContent).toContain('Edits: 2');
  const buttons = group.querySelectorAll('button');
  expect(buttons).toHaveLength(2);
  buttons.forEach((button, index) => {
    expect(button.textContent).toBe(`#${index + 1}`);
    const name = button.getAttribute('aria-label');
    expect(name).toContain(button.textContent);
    expect(name).toContain(literal);
    expect(name).not.toContain('\u202e');
  });
});

it('does not merge basename-only diff fallbacks', () => {
  const fallback: Partial<ACPToolCall> = {
    args: undefined,
    content: [{ type: 'diff', path: 'a.ts' }],
  };
  expect(expand([edit('1', fallback), edit('2', fallback)])).toBeNull();
});

it.each(['custom', 'standalone'] as const)('leaves %s groups alone', (mode) => {
  expect(expand([edit('1'), edit('2')], mode)).toBeNull();
});
