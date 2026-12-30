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
import { I18nProvider } from '../../i18n';
import { ToolRevealFollowPauseProvider } from '../../toolRevealContext';
import { ToolGroup } from './ToolGroup';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const div = document.createElement('div');
const pause = vi.fn();
let root: ReturnType<typeof createRoot>;
function mount(...calls: Array<Partial<ACPToolCall>>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(div);
  root = createRoot(div);
  const tools = calls.map(
    (call, i): ACPToolCall => ({
      toolName: 'ReadFile',
      callId: `id:${i}`,
      status: 'failed',
      ...call,
    }),
  );
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ToolRevealFollowPauseProvider pause={pause}>
          <ToolGroup tools={tools} compactSummary />
        </ToolRevealFollowPauseProvider>
      </I18nProvider>,
    ),
  );
  expect(div.querySelector('button button')).toBeNull();
  return Array.from(div.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Go to first issue'),
  );
}
afterEach(() => {
  act(() => root.unmount());
  div.remove();
  pause.mockClear();
  vi.unstubAllGlobals();
});

it.each([
  [{}, '1 failed'],
  [{ rawOutput: { outcome: 'timed_out' } }, '1 timed out'],
  [{ rawOutput: { outcome: 'timed_out' }, wasCancelled: true }, '1 cancelled'],
  [{ args: { timeout: 1 }, rawOutput: 'timed out' }, '1 failed'],
] as const)('labels a single issue from terminal evidence %j', (call, text) => {
  expect(mount(call)?.textContent).toBe(`${text} · Go to first issue`);
});

it('preserves live text and reveals the first issue only on demand', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
    frames.push(cb),
  );
  const input = document.createElement('input');
  document.body.append(input);
  input.focus();
  const action = mount(
    { status: 'completed' },
    { status: 'completed', wasCancelled: true },
    {},
    { status: 'completed' },
    { toolName: 'Shell', status: 'in_progress', args: { command: 'npm test' } },
  )!;
  expect(document.activeElement).toBe(input);
  input.remove();
  expect(pause).not.toHaveBeenCalled();
  expect(div.querySelector('button')?.textContent).toContain('npm test');
  expect(action.textContent).toBe('1 failed · 1 cancelled · Go to first issue');
  act(() => action.click());
  expect(pause).toHaveBeenCalledTimes(1);
  const row = div.querySelector<HTMLElement>(
    '[data-transcript-tool-call-id="id:1"]',
  )!;
  row.scrollIntoView = vi.fn();
  frames.forEach((cb) => cb(0));
  expect(row.scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
  expect(row.contains(document.activeElement)).toBe(true);
  expect(document.activeElement?.getAttribute('aria-expanded')).toBe('true');
});

it('splits timeout attempts from completed failure counts', () => {
  mount({}, { rawOutput: { outcome: 'timed_out' } }, { status: 'completed' });
  expect(div.querySelector('button')?.textContent).toContain('1 failed');
  expect(div.textContent?.match(/1 timed out/g)).toHaveLength(1);
});

it('leaves single MCP failures to their own summary', () => {
  expect(mount({ toolName: 'mcp__browser__click' })).toBeUndefined();
});

it('keeps completed counts and command links separate after a retry', () => {
  const action = mount(
    { toolName: 'Shell' },
    { toolName: 'Shell', status: 'completed' },
    { args: { path: 'x' } },
    { args: { path: 'x' }, status: 'completed' },
  );
  expect(action?.textContent).toBe('Go to first issue');
  expect(div.textContent).toContain('success on 1 file');
  expect(div.textContent?.match(/1 failed/g)).toHaveLength(2);
  expect(
    div.querySelectorAll('[aria-label*="first failed command"]'),
  ).toHaveLength(1);
});
