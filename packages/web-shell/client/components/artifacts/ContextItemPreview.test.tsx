// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ContextUsageMessage } from '../messages/ContextUsageMessage';
import { ContextItemPreview, createContextPreview } from './ContextItemPreview';
import type { ContextUsageReading } from './contextUsageView';
import { writeClipboardText } from '../../utils/clipboard';

vi.mock('../../utils/clipboard', () => ({ writeClipboardText: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const container = document.createElement('div');
const root = () => {
  const instance = createRoot(container);
  unmount = () => act(() => instance.unmount());
  return instance;
};
let unmount: () => void;
afterEach(() => unmount());

const status: ContextUsageReading = {
  sessionId: 'other',
  usage: {
    modelName: 'model',
    totalTokens: 90,
    contextWindowSize: 100,
    showDetails: true,
    breakdown: {
      systemPrompt: 10,
      instructionFiles: 10,
      memoryFiles: 10,
      builtinTools: 10,
      mcpTools: 10,
      skills: 10,
      startupContext: 10,
      messages: 20,
    },
    builtinTools: [{ name: 'read', tokens: 10 }],
    mcpTools: [{ name: 'server__lookup', tokens: 10 }],
    instructionFiles: [
      { path: 'file', tokens: 4, key: '0:file', absolutePath: '/file' },
      { path: 'file', tokens: 6, key: '1:file' },
    ],
    memoryFiles: [{ path: 'memory', tokens: 10, key: 'auto-memory' }],
    skills: [
      { name: 'review', tokens: 3, loaded: true, bodyTokens: 4 },
      { name: 'unlisted', tokens: 0, loaded: false },
    ],
    skillToolDefinitionTokens: 3,
    startupContextItems: [
      { key: 'other:0', kind: 'other', label: 'Other', tokens: 10 },
    ],
  },
};

it('keeps grouped names, duplicate file keys and skill parts distinct, with no messages inspection', () => {
  const inspect = vi.fn();
  const disk = vi.fn();
  const view = root();
  act(() =>
    view.render(
      <I18nProvider language="en">
        <ContextUsageMessage
          compact
          status={status}
          onInspectContextItem={inspect}
          onOpenMemoryFile={disk}
        />
      </I18nProvider>,
    ),
  );
  expect(inspect).not.toHaveBeenCalled();
  expect(container.querySelector('button[aria-label="lookup"]')).not.toBeNull();
  act(() =>
    container.querySelectorAll('button').forEach((button) => button.click()),
  );
  expect(disk).not.toHaveBeenCalled();
  expect(
    inspect.mock.calls
      .map(([{ category, itemKey, part }]) =>
        [category, itemKey, part ?? ''].join(':'),
      )
      .sort(),
  ).toEqual(
    [
      'systemPrompt:base:',
      'builtinTools:read:',
      'mcpTools:server__lookup:',
      'instructionFiles:0:file:',
      'instructionFiles:1:file:',
      'memoryFiles:auto-memory:',
      'skills:review:all',
      'skills:review:body',
      'skills:__skill_tool__:',
      'startupContext:other:0:',
    ].sort(),
  );
  const legacyFile = { path: 'legacy', tokens: 10, absolutePath: '/legacy' };
  act(() =>
    view.render(
      <ContextUsageMessage
        compact
        status={{
          ...status,
          usage: { ...status.usage, instructionFiles: [legacyFile] },
        }}
        onInspectContextItem={inspect}
        onOpenMemoryFile={disk}
      />,
    ),
  );
  act(() =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="legacy"]')!
      .click(),
  );
  expect(disk).toHaveBeenCalledExactlyOnceWith(legacyFile);
  act(() => view.render(<ContextUsageMessage compact status={status} />));
  expect(container.querySelector('button')).toBeNull();
  expect(container.textContent).toContain('Skill tool');
});

it('opens the messages inspector only outside static HTML export with distinct accessible names', () => {
  const open = vi.fn();
  const inspect = vi.fn();
  const view = root();
  act(() =>
    view.render(
      <I18nProvider language="en">
        <ContextUsageMessage
          compact
          status={status}
          onInspectContextItem={inspect}
          onOpenContextMessages={open}
        />
      </I18nProvider>,
    ),
  );
  const sysBtn = container.querySelector<HTMLButtonElement>(
    'button[aria-label="System prompt Inspect"]',
  );
  const msgBtn = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Messages Inspect"]',
  );
  expect(sysBtn?.textContent).toBe('Inspect');
  expect(msgBtn?.textContent).toBe('Inspect');
  act(() => msgBtn!.click());
  expect(open).toHaveBeenCalledOnce();
  expect(inspect).not.toHaveBeenCalled();
  vi.stubGlobal('__QWEN_HTML_EXPORT__', true);
  try {
    act(() =>
      view.render(
        <I18nProvider language="en">
          <ContextUsageMessage
            compact
            status={status}
            onOpenContextMessages={open}
          />
        </I18nProvider>,
      ),
    );
    expect(container.querySelector('button')).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps the original detail rows without inspection controls in HTML exports', () => {
  vi.stubGlobal('__QWEN_HTML_EXPORT__', true);
  try {
    const view = root();
    act(() =>
      view.render(
        <I18nProvider language="en">
          <ContextUsageMessage
            compact
            status={status}
            onInspectContextItem={vi.fn()}
            onOpenContextMessages={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toContain('server__lookup');
    expect(container.textContent).toContain('review');
    expect(container.textContent).not.toMatch(/Skill tool|Other/);
  } finally {
    vi.unstubAllGlobals();
  }
});

const request = {
  category: 'systemPrompt',
  itemKey: 'base',
  label: 'System prompt',
} as const;
const content = '<img src="bad">[link](https://example.com)';
const response = {
  v: 1,
  sessionId: 'other',
  workspaceCwd: '/other',
  item: {
    category: 'systemPrompt',
    itemKey: 'base',
    title: 'Prompt',
    format: 'markdown',
    content,
    estimatedTokens: 42,
    byteLength: 41,
    totalBytes: 100,
    truncated: true,
  },
} as const;

it('reads once across remounts, copies only text and hides stale content on refresh failure', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(response)
    .mockRejectedValueOnce(new Error('HTTP 404 private'));
  const preview = createContextPreview(request, 'other', read, true);
  const view = root();
  const element = (
    <StrictMode>
      <I18nProvider language="en">
        <ContextItemPreview preview={preview} />
      </I18nProvider>
    </StrictMode>
  );
  await act(async () => view.render(element));
  act(() => view.render(null));
  await act(async () => view.render(element));
  expect(read).toHaveBeenCalledExactlyOnceWith({
    category: 'systemPrompt',
    itemKey: 'base',
  });
  expect(container.querySelector('pre')?.textContent).toBe(content);
  expect(container.querySelector('img,a,textarea,input,iframe')).toBeNull();
  expect(container.textContent).toContain('41 / 100');
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Copy Prompt"]')!
      .click(),
  );
  expect(writeClipboardText).toHaveBeenCalledWith(content);
  await act(async () => container.querySelector('button')!.click());
  expect(read).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain('Refresh the context panel');
  expect(container.textContent).not.toContain('private');
  expect(container.querySelector('pre')).toBeNull();
});

it('rejects a foreign session and ignores late completion after closing the source tab', async () => {
  const late = Promise.withResolvers<typeof response>();
  const first = createContextPreview(request, 'other', () => late.promise);
  const second = createContextPreview(request, 'primary', async () => response);
  const view = root();
  act(() => view.render(<ContextItemPreview key="other" preview={first} />));
  await act(async () =>
    view.render(<ContextItemPreview key="primary" preview={second} />),
  );
  await act(async () => late.resolve(response));
  expect(container.querySelector('pre')).toBeNull();
  expect(container.textContent).toContain('Refresh the context panel');
});
