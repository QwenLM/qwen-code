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
import { I18nProvider } from '../../i18n';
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
let root: Root;
const host = document.createElement('div');
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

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
    root.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider
          value={mode === 'custom' ? { renderToolHeaderExtra: () => null } : {}}
        >
          <WorkspaceRuntimeContext.Provider value={workspace}>
            <ToolGroup
              tools={tools}
              workspaceCwd="/work"
              onTurnOutputOpen={onOpen}
            />
          </WorkspaceRuntimeContext.Provider>
        </WebShellCustomizationProvider>
      </I18nProvider>,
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

it('reveals the selected original diff, never summing cancelling changes', () => {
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
  act(() => buttons[1].click());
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
  const group = expand([
    edit('1'),
    edit('2', {
      args: undefined,
      content: [{ type: 'diff', path: 'src/a.ts' }],
    }),
  ])!;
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
  { status: 'failed' },
  { wasCancelled: true },
  { backgroundResultPending: true },
])('skips unfinished groups: %j', (overrides) => {
  expect(expand([edit('1'), edit('2'), edit('3', overrides)])).toBeNull();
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
