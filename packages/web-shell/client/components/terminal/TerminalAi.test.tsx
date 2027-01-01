/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { I18nProvider } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Markdown } from '../messages/Markdown';
import { UserShellMessage } from '../messages/UserShellMessage';
import {
  TerminalTargets,
  TerminalSelection,
  TerminalPreview,
  useTerminalAi,
} from './TerminalAi';

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
  warnClipboardWriteFailure: vi.fn(),
}));
const editor = {
  insertText: vi.fn(),
  getText: vi.fn(() => 'keep'),
  isShellMode: () => false,
  focus: vi.fn(),
  addTags: vi.fn(),
};
const composer = {
  scope: 'one',
  enabled: true,
  isCurrent: vi.fn(() => true),
  editor: { current: editor },
};
const term = {
  getSelection: vi.fn(() => 'selected\r\nonly'),
  getSelectionPosition: () => ({ end: { y: 120 } }),
  buffer: { active: { viewportY: 100 } },
  rows: 24,
  onSelectionChange: () => ({ dispose: vi.fn() }),
  clearSelection: vi.fn(),
} as unknown as Terminal;
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
function render(node: ReactNode) {
  act(() => root.render(node));
}
function button(label: string) {
  const target = Array.from(host.querySelectorAll('button')).find(
    (b) => b.textContent === label,
  );
  expect(target).toBeDefined();
  return target!;
}

it('copies the selection and appends quoted lines without replacing the draft', async () => {
  render(
    <I18nProvider language="en">
      <TerminalSelection composer={composer} term={term} />
    </I18nProvider>,
  );
  expect(host.textContent).toContain('secrets');
  expect(host.querySelector('section')?.classList.contains('absolute')).toBe(
    true,
  );
  expect(host.querySelector('section')?.classList.contains('top-2')).toBe(true);
  expect(host.querySelector('section')?.style.bottom).toBe('');
  await act(async () => button('Copy').click());
  expect(writeClipboardText).toHaveBeenCalledWith('selected\r\nonly');
  act(() => button('Add to chat').click());
  expect(editor.insertText).toHaveBeenCalledWith('\n> selected\n> only\n', {
    position: 'end',
    suppressSessionSuggestion: true,
  });
});
it('lifts bottom selection actions above the visual viewport inset', () => {
  const belowTerm = {
    ...(term as unknown as Record<string, unknown>),
    getSelectionPosition: () => ({ end: { y: 105 } }),
    buffer: { active: { viewportY: 100 } },
    rows: 24,
  } as unknown as Terminal;
  render(<TerminalSelection composer={composer} term={belowTerm} />);
  const section = host.querySelector('section')!;
  expect(section.classList.contains('bottom-2')).toBe(true);
  expect(section.style.bottom).toBe(
    'calc(0.5rem + var(--web-shell-visual-viewport-inset-bottom, 0px))',
  );
});

it('limits analysis and avoids splitting a surrogate pair', () => {
  vi.mocked(term.getSelection).mockReturnValueOnce(
    'a'.repeat(4095) + '🧪secret',
  );
  render(<TerminalSelection composer={composer} term={term} />);
  expect(host.textContent).toContain('4096');
  act(() => button('Ask AI').click());
  expect(editor.insertText).toHaveBeenCalledWith(
    '\nAnalyze this terminal output:\n> ' + 'a'.repeat(4095) + '\n',
    { position: 'end', suppressSessionSuggestion: true },
  );
});
it('does not mutate command drafts or a replaced owner', () => {
  render(<TerminalSelection composer={composer} term={term} />);
  editor.getText.mockReturnValueOnce('！ls');
  act(() => button('Ask AI').click());
  composer.isCurrent.mockReturnValueOnce(false);
  act(() => button('Add to chat').click());
  expect(editor.insertText).not.toHaveBeenCalled();
});
it.each([
  'a\nb',
  'a\rb',
  '\x1b[31m',
  'a\tb',
  '\x00',
  '\x7f',
  '\u0085',
  '\u2028',
  '\u2029',
  '\u202e',
  ' ',
])('blocks unsafe input %j', (command) => {
  const fill = vi.fn();
  render(
    <TerminalPreview
      bridge={{ composer, cwd: '/a', command, dismiss: vi.fn() }}
      term={term}
      fill={fill}
    />,
  );
  expect(button('Fill without Enter').disabled).toBe(true);
  button('Fill without Enter').click();
  expect(fill).not.toHaveBeenCalled();
});
it('requires explicit fill on a live, current target even after reconnect', () => {
  const fill = vi.fn(() => true);
  const bridge = {
    composer,
    cwd: '/a',
    command: 'echo test',
    dismiss: vi.fn(),
  };
  render(<TerminalPreview bridge={bridge} term={null} fill={fill} />);
  button('Fill without Enter').click();
  render(<TerminalPreview bridge={bridge} term={term} fill={fill} />);
  expect(fill).not.toHaveBeenCalled();
  composer.isCurrent.mockReturnValueOnce(false);
  button('Fill without Enter').click();
  expect(fill).not.toHaveBeenCalled();
  button('Fill without Enter').click();
  expect(fill).toHaveBeenCalledWith('echo test');
  expect(bridge.dismiss).toHaveBeenCalledOnce();
});
it('offers shell fences and bang cards only with a bridge', () => {
  const messages = (
    <>
      <Markdown content={'```sh\necho test\n```\n\n```js\n1\n```'} />
      <Markdown content={'```bash\nls\n```'} isStreaming />
      <UserShellMessage
        command="pwd"
        output="."
        actions={{ onOpenTerminal: vi.fn() }}
      />
    </>
  );
  render(messages);
  expect(host.textContent).not.toContain('To terminal');
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      {messages}
    </TerminalTargets.Provider>,
  );
  expect(host.textContent?.match(/To terminal/g)).toHaveLength(2);
});
it('shows only Copy and the link action without a composer', () => {
  const openFile = vi.fn();
  vi.mocked(term.getSelection)
    .mockReturnValueOnce('src/a.ts:4:2')
    .mockReturnValueOnce('src/a.ts:4:2');
  render(
    <I18nProvider language="en">
      <TerminalSelection
        term={term}
        links={{
          baseUrl: 'http://localhost:4171',
          cwd: '/work',
          remote: false,
          openFile,
        }}
      />
    </I18nProvider>,
  );
  expect(host.textContent).not.toContain('Check for secrets');
  expect(host.textContent).not.toContain('Add to chat');
  expect(host.textContent).not.toContain('Ask AI');
  expect(button('Copy')).toBeDefined();
  const preview = Array.from(host.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('/work/src/a.ts:4:2'),
  );
  expect(preview).toBeDefined();
  act(() => preview!.click());
  expect(openFile).toHaveBeenCalledExactlyOnceWith('src/a.ts', {
    line: 4,
    column: 2,
  });
});
it('hides chat-only clip copy in link-only mode', () => {
  vi.mocked(term.getSelection).mockReturnValueOnce('x'.repeat(4097));
  render(
    <I18nProvider language="en">
      <TerminalSelection
        term={term}
        links={{
          baseUrl: 'http://localhost:4171',
          cwd: '/work',
          remote: false,
          openFile: vi.fn(),
        }}
      />
    </I18nProvider>,
  );
  expect(host.textContent).not.toContain('4096');
  expect(host.textContent).not.toContain('Check for secrets');
  render(
    <I18nProvider language="en">
      <TerminalSelection
        composer={composer}
        term={term}
        links={{
          baseUrl: 'http://localhost:4171',
          cwd: '/work',
          remote: false,
          openFile: vi.fn(),
        }}
      />
    </I18nProvider>,
  );
  expect(host.textContent).toContain('4096');
});
it('routes within the workspace, clearing on owner change and creating a fresh target', () => {
  const create = vi.fn(() => 'new');
  const select = vi.fn();
  let bridge: ReturnType<typeof useTerminalAi>;
  function Harness({ scope, current }: { scope: string; current: string }) {
    bridge = useTerminalAi(
      { ...composer, scope },
      '/a',
      ['one', 'two', 'new', 'other', 'exited'].map((id) => ({
        id,
        unavailable: id === 'exited',
        title: id,
        kind: 'terminal',
        workspaceCwd: id === 'other' ? '/b' : '/a',
      })),
      current,
      create,
      select,
    );
    return null;
  }
  render(<Harness scope="one" current="one" />);
  act(() => bridge.menu!.stage('ls', 'other'));
  act(() => bridge.menu!.stage('ls', 'exited'));
  expect(select).not.toHaveBeenCalled();
  act(() => {
    bridge.menu!.stage('ls', 'two');
    root.render(<Harness scope="one" current="two" />);
  });
  expect(select).toHaveBeenCalledWith('two');
  expect(bridge!.panel?.command).toBe('ls');
  render(<Harness scope="two" current="two" />);
  expect(bridge!.panel?.command).toBeUndefined();
  act(() => {
    bridge.menu!.stage('pwd');
    root.render(<Harness scope="two" current="new" />);
  });
  expect(create).toHaveBeenCalledOnce();
  expect(bridge!.panel?.command).toBe('pwd');
});
